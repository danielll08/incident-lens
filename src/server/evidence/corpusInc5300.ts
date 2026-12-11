import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EvidenceFileSummary } from '../../shared/contract.js';
import type { CorpusFile } from './corpus.js';

export const INCIDENT_5300_ID = 'INC-5300';
export const INCIDENT_5300_EXPECTED_ROOT_CAUSE =
  'Redis maxmemory evictions removed live checkout-session keys after the recommendations prefetch filled the shared cache; checkout-service failed closed because session state was unavailable.';
export const INCIDENT_5300_EXPECTED_FIRST_ACTION =
  'Pause the recommendations prefetch and protect or scale the Redis checkout-session namespace before reopening traffic.';

const BASE_TIME_MS = Date.UTC(2026, 11, 10, 15, 20, 0);
const DEPLOY_SECOND = 7 * 60 + 42;
const PREFETCH_SECOND = 11 * 60 + 15;
const FIRST_SESSION_EVICTION_SECOND = 13 * 60 + 5;
const USER_VISIBLE_SECOND = 17 * 60;
const MITIGATION_SECOND = 24 * 60;
const RECOVERY_SECOND = 27 * 60;
const END_SECOND = 36 * 60;

interface CheckoutSample {
  readonly second: number;
  readonly traceId: string;
  readonly lane: 'stable' | 'canary';
  readonly status: 200 | 502 | 503;
  readonly redisMs: number;
  readonly checkoutMs: number;
  readonly gatewayMs: number;
  readonly paymentsMs?: number;
}

function at(offsetSeconds: number): string {
  return new Date(BASE_TIME_MS + offsetSeconds * 1000).toISOString().replace('.000Z', 'Z');
}

function csv(rows: readonly (readonly (string | number)[])[]): string {
  return rows.map((row) => row.join(',')).join('\n') + '\n';
}

function sortLogLines(lines: readonly string[]): string {
  return [...lines].sort().join('\n') + '\n';
}

function incidentActive(second: number): boolean {
  return second >= FIRST_SESSION_EVICTION_SECOND && second < MITIGATION_SECOND;
}

function userVisible(second: number): boolean {
  return second >= USER_VISIBLE_SECOND && second < RECOVERY_SECOND;
}

function generateCheckoutSamples(): readonly CheckoutSample[] {
  const samples: CheckoutSample[] = [];
  for (let second = 0; second <= END_SECOND; second += 20) {
    const sampleIndex = second / 20;
    const isCacheFailure = userVisible(second) && second % 60 === 0;
    const isRecoveryBackpressure = second >= RECOVERY_SECOND && second < END_SECOND && second % 180 === 0;
    const status = isCacheFailure ? 502 : isRecoveryBackpressure ? 503 : 200;
    const lane = second >= DEPLOY_SECOND && sampleIndex % 5 === 1 ? 'canary' : 'stable';
    const incidentMinute = (second - USER_VISIBLE_SECOND) / 60 + 1;
    const traceId = status === 200
      ? `tr5300-checkout-${7100 + sampleIndex}`
      : `tr5300-inc-${String(incidentMinute).padStart(3, '0')}`;
    const redisMs = incidentActive(second) ? 34 + (sampleIndex * 7) % 42 : 3 + (sampleIndex % 3);
    const checkoutMs = status === 502
      ? 1240 + (sampleIndex * 53) % 260
      : status === 503
        ? 610 + (sampleIndex * 17) % 90
        : 86 + (sampleIndex * 13) % 58;
    const gatewayMs = checkoutMs + 11 + (sampleIndex % 4);
    const base: CheckoutSample = { second, traceId, lane, status, redisMs, checkoutMs, gatewayMs };
    samples.push(
      status === 200
        ? { ...base, paymentsMs: 46 + (sampleIndex * 11) % 43 + (lane === 'canary' ? 5 : 0) }
        : base,
    );
  }
  return samples;
}

function generatePaymentsLog(samples: readonly CheckoutSample[]): string {
  const lines: string[] = [];
  for (const { second, traceId, lane, paymentsMs } of samples) {
    if (paymentsMs === undefined) continue;
    const version = lane === 'canary' ? 'v2.18.0' : 'v2.17.4';
    lines.push(
      `${at(second)} INFO settlement intent committed version=${version} lane=${lane} duration_ms=${paymentsMs} trace_id=${traceId}`,
    );
  }
  const add = (second: number, message: string): void => {
    lines.push(`${at(second)} ${message}`);
  };
  for (let second = 10; second <= END_SECOND; second += 30) {
    const interval = Math.floor(second / 30);
    const queueDepth = 3 + (interval % 5) + (incidentActive(second) ? 2 : 0);
    add(second, `INFO settlement worker heartbeat queue_depth=${queueDepth} oldest_job_age_ms=${queueDepth * 82} consumer_group=settlement-primary`);
    if (interval % 3 === 0) {
      add(second + 2, `INFO downstream provider authorization succeeded duration_ms=${41 + (interval * 7) % 29} attempt=1 lane=stable trace_id=tr5300-provider-ok-${interval}`);
    }
  }
  add(
    DEPLOY_SECOND,
    'INFO deploy activation received version=v2.18.0 feature_flag=SETTLEMENT_V2=false rollout=canary-10pct change=log-cardinality-only trace_id=tr5300-deploy-001',
  );
  add(
    19 * 60 + 20,
    'WARN downstream provider timeout isolated=true duration_ms=260 recovered=true trace_id=tr5300-provider-001',
  );
  add(
    20 * 60 + 5,
    'INFO downstream provider authorization succeeded duration_ms=48 attempt=1 lane=stable trace_id=tr5300-provider-002',
  );
  add(
    30 * 60,
    'INFO canary health review outcome=keep-running settlement_success_rate=1.00 postgres_pool=stable note=no rollback requested',
  );
  return sortLogLines(lines);
}

function generateApiGatewayLog(samples: readonly CheckoutSample[]): string {
  const lines = samples.map(({ second, traceId, status, gatewayMs }) => {
    const details = `duration_ms=${gatewayMs} trace_id=${traceId}`;
    if (status === 502) {
      return `${at(second)} ERROR route=/api/checkout status=502 upstream=checkout-service upstream_error=cache_state_unavailable ${details}`;
    }
    if (status === 503) {
      return `${at(second)} WARN route=/api/checkout status=503 upstream=checkout-service upstream_error=session_rebuild_backpressure ${details}`;
    }
    return `${at(second)} INFO route=/api/checkout status=200 upstream=checkout-service ${details}`;
  });
  const routes = [
    { route: '/api/catalog/search', upstream: 'catalog-service', baseMs: 34 },
    { route: '/api/cart', upstream: 'cart-service', baseMs: 18 },
    { route: '/api/shipping/quote', upstream: 'shipping-service', baseMs: 49 },
  ] as const;
  for (let second = 7; second <= END_SECOND; second += 30) {
    const index = Math.floor(second / 30);
    const { route, upstream, baseMs } = routes[index % routes.length]!;
    lines.push(
      `${at(second)} INFO route=${route} status=200 upstream=${upstream} duration_ms=${baseMs + (index * 11) % 29} trace_id=tr5300-edge-${index}`,
    );
  }
  return sortLogLines(lines);
}

function generateCheckoutLog(samples: readonly CheckoutSample[]): string {
  const lines: string[] = [];
  for (const { second, traceId, status, redisMs, checkoutMs } of samples) {
    const details = `duration_ms=${checkoutMs} trace_id=${traceId}`;
    if (status === 502) {
      lines.push(`${at(second)} ERROR checkout orchestration failed dependency=redis operation=checkout-session/get error=session_state_unavailable fail_closed=true cache_duration_ms=${redisMs} ${details}`);
    } else if (status === 503) {
      lines.push(`${at(second)} WARN checkout deferred dependency=redis error=session_rebuild_backpressure retryable=true cache_duration_ms=${redisMs} ${details}`);
    } else {
      lines.push(`${at(second)} INFO checkout orchestration completed payment_intent=created cache_state=present cache_duration_ms=${redisMs} ${details}`);
    }
  }
  for (let second = 12; second <= END_SECOND; second += 45) {
    const index = Math.floor(second / 45);
    const source = incidentActive(second) ? 'postgres-fallback' : 'redis';
    lines.push(
      `${at(second)} INFO inventory reservation confirmed warehouse=demo-east source=${source} item_count=${1 + (index % 4)} duration_ms=${14 + (index * 7) % 24} trace_id=tr5300-stock-${index}`,
    );
  }
  lines.push(`${at(FIRST_SESSION_EVICTION_SECOND + 8)} WARN checkout session cache miss key=checkout:session:9f31 cause=evicted_or_missing action=verify-before-rebuild`);
  lines.push(`${at(MITIGATION_SECOND)} INFO cache recovery started action=pause-recommendations-prefetch namespace=checkout-session`);
  lines.push(`${at(RECOVERY_SECOND)} INFO checkout session cache hit rate recovered hit_rate_percent=93 fail_closed=false`);
  return sortLogLines(lines);
}

function redisMetricAtMinute(minute: number): readonly [number, number, number, number] {
  if (minute < 11) return [512 + (minute % 4), 0, 98, 3 + (minute % 2)];
  if (minute === 11) return [548, 0, 98, 4];
  if (minute === 12) return [596, 36, 96, 5];
  if (minute === 13) return [638, 412, 91, 7];
  if (minute < 17) return [640, 1240 + (minute - 14) * 310, 82 - (minute - 14) * 8, 11 + (minute - 14) * 3];
  if (minute < MITIGATION_SECOND / 60) return [640, 2380 + (minute % 3) * 130, Math.max(41, 73 - (minute - 17) * 5), 18 + (minute % 4)];
  if (minute === MITIGATION_SECOND / 60) return [642, 260, 66, 14];
  if (minute < RECOVERY_SECOND / 60) return [643, 30 - (minute - MITIGATION_SECOND / 60) * 10, 72 + (minute - MITIGATION_SECOND / 60) * 6, 8];
  return [644, 0, Math.min(98, 93 + (minute - RECOVERY_SECOND / 60)), 4];
}

function generateRedisLog(): string {
  const lines: string[] = [];
  for (let second = 0; second <= END_SECOND; second += 30) {
    const minute = Math.floor(second / 60);
    const [memory, evictions, hitRate, latency] = redisMetricAtMinute(minute);
    lines.push(
      `${at(second)} INFO redis heartbeat latency_p95_ms=${latency} memory_used_mb=${memory} evicted_keys=${Math.floor(evictions / 2)} hit_rate_percent=${hitRate}`,
    );
  }
  const add = (second: number, message: string): void => {
    lines.push(`${at(second)} ${message}`);
  };
  add(PREFETCH_SECOND, 'INFO recommendations prefetch started job=recs-precompute-20261210 namespace=recommendations estimated_keys=180000 avg_key_kb=3');
  add(FIRST_SESSION_EVICTION_SECOND, 'WARN cache eviction burst namespace=checkout-session evicted_keys=412 key_pattern=checkout:session:* reason=maxmemory_policy memory_used_mb=638');
  for (let minute = 14; minute <= 23; minute += 1) {
    const [memory, evictions, hitRate, latency] = redisMetricAtMinute(minute);
    add(
      minute * 60 + 10,
      `WARN cache eviction burst namespace=checkout-session evicted_keys=${evictions} key_pattern=checkout:session:* hit_rate_percent=${hitRate} latency_p95_ms=${latency} memory_used_mb=${memory}`,
    );
  }
  add(MITIGATION_SECOND, 'INFO recommendations prefetch paused operator=oncall reason=checkout_session_evictions');
  add(MITIGATION_SECOND + 18, 'INFO redis memory resize completed memory_limit_mb=1024 protected_namespace=checkout-session');
  add(RECOVERY_SECOND, 'INFO cache latency recovered namespace=checkout-session latency_p95_ms=4 evicted_keys=0 hit_rate_percent=93');
  return sortLogLines(lines);
}

function generatePostgresMetrics(): string {
  const rows: (readonly (string | number)[])[] = [
    ['time', 'active_connections', 'max_connections', 'waiting_clients'],
  ];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    const active = minute < USER_VISIBLE_SECOND / 60
      ? 44 + (minute % 5)
      : minute < MITIGATION_SECOND / 60
        ? 72 + (minute - USER_VISIBLE_SECOND / 60) * 7
        : minute < RECOVERY_SECOND / 60
          ? 118 - (minute - MITIGATION_SECOND / 60) * 8
          : 58 + (minute % 4);
    const waiting = minute >= 20 && minute < 24 ? 2 : 0;
    rows.push([at(minute * 60), active, 200, waiting]);
  }
  return csv(rows);
}

const CHECKOUT_IMPACT_5300 = [
  [0.31, 1840], [0.39, 2140], [0.42, 2380], [0.4, 2460], [0.37, 2290], [0.32, 2075], [0.24, 1740], [0.15, 1220],
  [0.08, 830], [0.04, 520], [0.02, 390], [0.01, 310],
] as const;

export const CHECKOUT_5300_5XX_PEAK_RATE = Math.max(...CHECKOUT_IMPACT_5300.map(([errorRate]) => errorRate));

function generateCheckoutMetrics(): string {
  const rows: (readonly (string | number)[])[] = [['time', 'checkout_5xx_rate', 'checkout_p95_ms']];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    const [errorRate, p95] = CHECKOUT_IMPACT_5300[minute - USER_VISIBLE_SECOND / 60] ?? [0, 204 + (minute * 7) % 35];
    rows.push([at(minute * 60), errorRate, p95]);
  }
  return csv(rows);
}

function generateRedisMetrics(): string {
  const rows: (readonly (string | number)[])[] = [['time', 'memory_used_mb', 'evicted_keys_per_minute', 'hit_rate_percent', 'redis_p95_ms']];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    rows.push([at(minute * 60), ...redisMetricAtMinute(minute)]);
  }
  return csv(rows);
}

function generateTraces(samples: readonly CheckoutSample[]): string {
  const rows = samples
    .filter(({ second, status }) => status !== 200 || second % 120 === 0)
    .map(({ second, traceId, status, gatewayMs, checkoutMs, redisMs, paymentsMs }) => {
      const spans: readonly Record<string, unknown>[] = status === 200
        ? [
            { service: 'api-gateway', duration_ms: gatewayMs },
            { service: 'checkout-service', duration_ms: checkoutMs },
            { service: 'redis', operation: 'checkout-session/get', duration_ms: redisMs },
            { service: 'payments-service', operation: '/settlement/intents', duration_ms: paymentsMs ?? 0 },
          ]
        : [
            { service: 'api-gateway', duration_ms: gatewayMs },
            { service: 'checkout-service', duration_ms: checkoutMs },
            {
              service: 'redis',
              operation: 'checkout-session/get',
              duration_ms: redisMs,
              error: status === 502 ? 'session state unavailable' : 'session rebuild backpressure',
            },
          ];
      return {
        trace_id: traceId,
        at: at(second),
        route: '/api/checkout',
        status,
        spans,
      };
    });
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

export function generateIncident5300Corpus(): readonly CorpusFile[] {
  const deployNotes = `# Deploy and operations notes — 2026-12-10 (synthetic incident fixture)

All times UTC. This fixture is synthetic and contains no production or customer data.

- 15:27:42Z payments-service v2.18.0 canary rollout started at 10%. Operator note: SETTLEMENT_V2=false; the release only reduces log cardinality and does not change settlement behavior.
- 15:31:15Z recommendations prefetch job recs-precompute-20261210 started. This batch job writes large recommendation blobs into the shared Redis instance.
- 15:33:05Z first eviction of checkout:session:* keys observed after Redis reached its maxmemory threshold.
- 15:37:00Z paging alert opened for checkout 5xx rate above 30%.
- 15:39:00Z provider status page checked manually: no broad Stripe outage posted. The isolated provider timeout recovered on retry.
- 15:44:00Z recommendations prefetch paused and the Redis memory limit raised. The checkout-session namespace was protected from further eviction.
- 15:47:00Z checkout-session hit rate recovered above 90% and new checkout attempts stopped failing closed.
- 15:50:00Z payments-service v2.18.0 canary left running: settlement success stayed at 100%, Postgres remained below 65% pool utilization, and no rollback was indicated.

Rollback note: payments-service can be rolled back to v2.17.4, but that rollback was not used because the deploy evidence is exculpatory in this bundle.

## Bundle context

- checkout-service stores short-lived checkout session state in Redis keys shaped like checkout:session:*. Those keys connect inventory reservations with payment-intent references while a checkout is in progress.
- When a session key disappears mid-flow, checkout-service fails closed instead of risking a duplicate charge. That makes Redis eviction a direct user-visible failure mode even when Redis latency is not the primary symptom.
- The recommendations prefetch shares the same logical Redis instance in this fixture. It is not a code deploy, but it is an operational change with a clear start time.
- Gateway responses and service logs are samples. Minute-level checkout metrics cover the full synthetic traffic stream. The JSONL trace export samples successful requests alongside errors.
`;

  const redisRecoveryRunbook = `# Redis checkout-session recovery runbook (synthetic)

1. Pause the recommendations prefetch job that is filling the shared Redis instance.
2. Protect the checkout-session namespace from eviction or scale the Redis memory limit high enough to stop checkout:session:* evictions.
3. Verify evicted_keys_per_minute returns to zero for checkout-session keys and hit_rate_percent recovers above 90%.
4. Watch /api/checkout 5xx rate for ten minutes before closing the incident.
5. Move checkout-session state to a dedicated Redis logical database or enforce separate memory quotas before restarting the recommendations prefetch.

## During mitigation

- Do not roll back payments-service merely because its canary started nearby. Check SETTLEMENT_V2 state, settlement success, and Postgres pool utilization first.
- Fail-closed checkout responses are expected while session keys are missing. Do not disable the duplicate-charge guard as a shortcut.
- Redis latency can look only moderately elevated during an eviction incident; hit rate and per-namespace evictions are the causal metrics.

## Before closing

- Compare checkout traces with Redis operations. Failed traces should stop at the checkout-session lookup rather than reaching payments-service.
- Confirm stable and canary payments lanes both continue to commit settlement intents while checkout recovers; that separates the deploy red herring from the cache root cause.
`;

  const checkoutSamples = generateCheckoutSamples();
  return [
    { path: 'deploy/deploy-notes.md', kind: 'deploy', content: deployNotes },
    { path: 'runbooks/redis-checkout-recovery.md', kind: 'runbook', content: redisRecoveryRunbook },
    { path: 'logs/api-gateway.log', kind: 'log', content: generateApiGatewayLog(checkoutSamples) },
    { path: 'logs/checkout-service.log', kind: 'log', content: generateCheckoutLog(checkoutSamples) },
    { path: 'logs/payments-service.log', kind: 'log', content: generatePaymentsLog(checkoutSamples) },
    { path: 'logs/redis.log', kind: 'log', content: generateRedisLog() },
    { path: 'metrics/postgres-connections.csv', kind: 'metric', content: generatePostgresMetrics() },
    { path: 'metrics/checkout-errors.csv', kind: 'metric', content: generateCheckoutMetrics() },
    { path: 'metrics/redis-latency.csv', kind: 'metric', content: generateRedisMetrics() },
    { path: 'traces/checkout-traces.jsonl', kind: 'trace', content: generateTraces(checkoutSamples) },
  ];
}

export function incident5300CorpusRevision(files: readonly CorpusFile[] = generateIncident5300Corpus()): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(file.path, 'utf8');
    hash.update('\0');
    hash.update(file.content, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

export function writeIncident5300Corpus(rootDir: string): readonly EvidenceFileSummary[] {
  const files = generateIncident5300Corpus();
  for (const file of files) {
    const target = join(rootDir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, 'utf8');
  }
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(join(rootDir, 'manifest.json'), `${JSON.stringify(files.map((file) => file.path), null, 2)}\n`, 'utf8');
  return files.map((file) => ({
    path: file.path,
    bytes: Buffer.byteLength(file.content, 'utf8'),
    kind: file.kind,
  }));
}
