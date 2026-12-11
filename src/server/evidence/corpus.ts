import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EvidenceFileKind, EvidenceFileSummary } from '../../shared/contract.js';

export interface CorpusFile {
  readonly path: string;
  readonly kind: EvidenceFileKind;
  readonly content: string;
}

const BASE_TIME_MS = Date.UTC(2026, 11, 10, 13, 50, 0);
const DEPLOY_SECOND = 8 * 60 + 11;
const FIRST_LEAK_SECOND = 12 * 60;
const USER_VISIBLE_SECOND = 17 * 60;
const RECOVERY_SECOND = 24 * 60;
const END_SECOND = 30 * 60;

interface CheckoutSample {
  readonly second: number;
  readonly traceId: string;
  readonly lane: 'stable' | 'canary';
  readonly status: 200 | 502 | 503;
  readonly paymentsMs: number;
  readonly checkoutMs: number;
  readonly gatewayMs: number;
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

function generateCheckoutSamples(): readonly CheckoutSample[] {
  const samples: CheckoutSample[] = [];
  for (let second = 0; second <= END_SECOND; second += 20) {
    const sampleIndex = second / 20;
    const isTimeout = second >= USER_VISIBLE_SECOND && second < RECOVERY_SECOND && second % 60 === 0;
    const isBackpressure = second >= RECOVERY_SECOND && second < END_SECOND && second % 120 === 0;
    const status = isTimeout ? 502 : isBackpressure ? 503 : 200;
    const isCanary = isTimeout
      ? second % 120 !== 0
      : second >= DEPLOY_SECOND && second < RECOVERY_SECOND && sampleIndex % 4 === 1;
    const lane = isCanary ? 'canary' : 'stable';
    const incidentMinute = (second - USER_VISIBLE_SECOND) / 60 + 1;
    const traceId = status === 200
      ? `tr-checkout-${9100 + sampleIndex}`
      : `tr-inc-${String(incidentMinute).padStart(3, '0')}`;
    const paymentsMs = status === 502 ? 5000 : status === 503 ? 2075 : 64 + (sampleIndex * 13) % 57;
    const checkoutMs = paymentsMs + (status === 502 ? 4 : 15);
    const gatewayMs = checkoutMs + (status === 503 ? 10 : 6);
    samples.push({ second, traceId, lane, status, paymentsMs, checkoutMs, gatewayMs });
  }
  return samples;
}

function generatePaymentsLog(samples: readonly CheckoutSample[]): string {
  const lines = samples.map(({ second, traceId, lane, status, paymentsMs }) => {
    const version = lane === 'canary' ? 'v2.18.0' : 'v2.17.4';
    const details = `version=${version} lane=${lane} duration_ms=${paymentsMs} trace_id=${traceId}`;
    if (status === 502) {
      return `${at(second)} ERROR settlement intent failed reason=connection_checkout_timeout ${details}`;
    }
    if (status === 503) {
      return `${at(second)} WARN settlement intent deferred reason=queue_backpressure ${details}`;
    }
    return `${at(second)} INFO settlement intent committed ${details}`;
  });
  const add = (second: number, message: string): void => {
    lines.push(`${at(second)} ${message}`);
  };

  for (let second = 10; second <= END_SECOND; second += 30) {
    const interval = Math.floor(second / 30);
    const queueDepth = second >= RECOVERY_SECOND
      ? 168 - 12 * Math.floor((second - RECOVERY_SECOND) / 30)
      : 4 + (interval % 5) + 7 * Math.max(0, Math.floor((second - FIRST_LEAK_SECOND) / 30));
    add(second, `INFO settlement worker heartbeat queue_depth=${queueDepth} oldest_job_age_ms=${queueDepth * 95} consumer_group=settlement-primary`);
    if (interval % 3 === 0) {
      add(second + 3, `INFO downstream provider authorization succeeded duration_ms=${44 + (interval * 7) % 32} attempt=1 lane=stable trace_id=tr-provider-ok-${interval}`);
    }
  }

  add(
    DEPLOY_SECOND,
    'INFO deploy activation received version=v2.18.0 feature_flag=SETTLEMENT_V2=true rollout=canary-25pct trace_id=tr-deploy-001',
  );
  add(
    FIRST_LEAK_SECOND,
    'WARN settlement-v2 idempotency-hit path=reuse-session connection_release=skipped correlation=settle-8841 trace_id=tr-leak-001',
  );
  add(
    FIRST_LEAK_SECOND + 47,
    'WARN settlement-v2 idempotency-hit path=reuse-session connection_release=skipped correlation=settle-8896 trace_id=tr-leak-004',
  );
  add(
    14 * 60,
    'ERROR connection checkout timeout after 5000ms query=insert_settlement_intent pool=primary trace_id=tr-leak-002',
  );
  add(
    15 * 60,
    'ERROR pg_pool_exhausted active_connections=198 max_connections=200 waiting_clients=37 service=payments-service trace_id=tr-leak-003',
  );
  add(
    16 * 60,
    'WARN downstream provider timeout isolated=true duration_ms=220 recovered=true trace_id=tr-provider-001',
  );
  add(RECOVERY_SECOND, 'INFO canary settlement flag disabled; routing new intents to the stable worker group');
  add(RECOVERY_SECOND + 12, 'INFO settlement worker drain started lane=canary intake=paused in_flight=24');
  return sortLogLines(lines);
}

function generateApiGatewayLog(samples: readonly CheckoutSample[]): string {
  const lines = samples.map(({ second, traceId, status, gatewayMs }) => {
    const details = `duration_ms=${gatewayMs} trace_id=${traceId}`;
    if (status === 502) {
      return `${at(second)} ERROR route=/api/checkout status=502 upstream=checkout-service upstream_error=payments_timeout ${details}`;
    }
    if (status === 503) {
      return `${at(second)} WARN route=/api/checkout status=503 upstream=checkout-service upstream_error=backpressure ${details}`;
    }
    return `${at(second)} INFO route=/api/checkout status=200 upstream=checkout-service ${details}`;
  });
  const routes = [
    { route: '/api/catalog/search', upstream: 'catalog-service', baseMs: 35 },
    { route: '/api/cart', upstream: 'cart-service', baseMs: 19 },
    { route: '/api/shipping/quote', upstream: 'shipping-service', baseMs: 52 },
  ] as const;
  for (let second = 7; second <= END_SECOND; second += 30) {
    const index = Math.floor(second / 30);
    const { route, upstream, baseMs } = routes[index % routes.length]!;
    lines.push(
      `${at(second)} INFO route=${route} status=200 upstream=${upstream} duration_ms=${baseMs + (index * 11) % 31} trace_id=tr-edge-${index}`,
    );
  }
  return sortLogLines(lines);
}

function generateCheckoutLog(samples: readonly CheckoutSample[]): string {
  const lines = samples.map(({ second, traceId, status, checkoutMs }) => {
    const details = `duration_ms=${checkoutMs} trace_id=${traceId}`;
    if (status === 502) {
      return `${at(second)} ERROR checkout orchestration failed dependency=payments-service operation=/settlement/intents error=upstream_timeout ${details}`;
    }
    if (status === 503) {
      return `${at(second)} WARN checkout deferred dependency=payments-service error=backpressure retryable=true ${details}`;
    }
    return `${at(second)} INFO checkout orchestration completed payment_intent=created ${details}`;
  });
  for (let second = 12; second <= END_SECOND; second += 45) {
    const index = Math.floor(second / 45);
    lines.push(
      `${at(second)} INFO inventory reservation confirmed warehouse=demo-east item_count=${1 + (index % 4)} duration_ms=${13 + (index * 7) % 22} trace_id=tr-stock-${index}`,
    );
  }
  return sortLogLines(lines);
}

function generateRedisLog(): string {
  const lines: string[] = [];
  for (let second = 0; second <= END_SECOND; second += 30) {
    if (second === 15 * 60) {
      lines.push(
        `${at(second)} WARN cache eviction burst namespace=session-preview evicted_keys=1842 latency_p95_ms=38 recovered=true`,
      );
    } else if (second === 16 * 60) {
      lines.push(
        `${at(second)} INFO cache latency recovered namespace=session-preview latency_p95_ms=4 evicted_keys=0`,
      );
    } else {
      const interval = second / 30;
      lines.push(
        `${at(second)} INFO redis heartbeat latency_p95_ms=${2 + (interval % 3)} memory_used_mb=${406 + (interval * 3) % 13} evicted_keys=0`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

const POOL_PRESSURE = [
  [92, 0], [128, 8], [164, 21], [198, 37], // 14:02–14:05
  [199, 42], [199, 44], [199, 48], [199, 46], [199, 47], [199, 45], [199, 43], [199, 44],
  [172, 9], [161, 7], [147, 6], [134, 3], [122, 1], [114, 0], [106, 0], // 14:14 onwards
] as const;

function generatePostgresMetrics(): string {
  const rows: (readonly (string | number)[])[] = [
    ['time', 'active_connections', 'max_connections', 'waiting_clients'],
  ];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    const [active, waiting] = POOL_PRESSURE[minute - FIRST_LEAK_SECOND / 60] ?? [42 + (minute % 4), 0];
    rows.push([at(minute * 60), active, 200, waiting]);
  }
  return csv(rows);
}

const CHECKOUT_IMPACT = [
  [0.34, 5060], [0.38, 5100], [0.39, 5140], [0.37, 5090], [0.38, 5120], [0.36, 5075], [0.35, 5080],
  [0.19, 2150], [0.13, 2120], [0.09, 2105], [0.06, 2080], [0.03, 890], [0.02, 490], [0.01, 315],
] as const;

export const CHECKOUT_5XX_PEAK_RATE = Math.max(...CHECKOUT_IMPACT.map(([errorRate]) => errorRate));

function generateCheckoutMetrics(): string {
  const rows: (readonly (string | number)[])[] = [['time', 'checkout_5xx_rate', 'checkout_p95_ms']];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    const [errorRate, p95] = CHECKOUT_IMPACT[minute - USER_VISIBLE_SECOND / 60] ?? [0, 218 + (minute * 7) % 36];
    rows.push([at(minute * 60), errorRate, p95]);
  }
  return csv(rows);
}

function generateRedisMetrics(): string {
  const rows: (readonly (string | number)[])[] = [['time', 'redis_p95_ms', 'evicted_keys_per_minute']];
  for (let minute = 0; minute <= END_SECOND / 60; minute += 1) {
    const second = minute * 60;
    const latency = minute === 15 ? 38 : 3 + (minute % 2);
    const evictions = minute === 15 ? 1842 : 0;
    rows.push([at(second), latency, evictions]);
  }
  return csv(rows);
}

function generateTraces(samples: readonly CheckoutSample[]): string {
  const rows = samples
    .filter(({ second, status }) => status !== 200 || second % 120 === 0)
    .map(({ second, traceId, status, gatewayMs, checkoutMs, paymentsMs }) => ({
      trace_id: traceId,
      at: at(second),
      route: '/api/checkout',
      status,
      spans: [
        { service: 'api-gateway', duration_ms: gatewayMs },
        { service: 'checkout-service', duration_ms: checkoutMs },
        {
          service: 'payments-service',
          operation: '/settlement/intents',
          duration_ms: paymentsMs,
          ...(status === 502 ? { error: 'connection checkout timeout' } : {}),
          ...(status === 503 ? { error: 'settlement queue backpressure' } : {}),
        },
      ],
    }));
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

export function generateIncidentCorpus(): readonly CorpusFile[] {
  const deployNotes = `# Deploy notes — 2026-12-10 (synthetic incident fixture)

All times UTC. This fixture is synthetic and contains no production or customer data.

- 13:51:04Z frontend-web v2026.12.10-rc2 rollout completed. Static assets only; no API behavior change.
- 13:58:11Z payments-service v2.18.0 canary rollout started at 25%. Operator note: enables SETTLEMENT_V2=true for the new batch settlement path.
- 14:01:30Z checkout-service unchanged at v4.7.2. No database migration in this window.
- 14:08:02Z paging alert opened for checkout 5xx rate above 30%.
- 14:09:10Z provider status page checked manually: no broad Stripe outage posted.
- 14:14:00Z canary flag disabled and new settlement intents routed to the stable workers. Existing canary work was drained separately.

Rollback note: payments-service can be rolled back to v2.17.4 without a schema migration. SETTLEMENT_V2 can also be disabled independently.

## Bundle context

- The release exposed 25% of eligible settlement traffic to the new path. The Postgres primary is shared, so that rollout weight does not cap checkout failures once the pool is saturated.
- Gateway responses and service logs are samples. Minute-level checkout metrics cover the full synthetic traffic stream. The JSONL trace export samples successful requests alongside errors.
- The session-preview cache uses a separate namespace from checkout. Catalog search, cart reads and shipping quotes continued to return 200 during the checkout incident.
`;

  const rollbackRunbook = `# Payments rollback runbook (synthetic)

1. Disable feature flag SETTLEMENT_V2 or roll back payments-service to v2.17.4.
2. Drain settlement workers so borrowed Postgres connections are released.
3. Verify active_connections falls below 120 and waiting_clients returns to zero.
4. Watch /api/checkout 5xx rate for ten minutes before closing the incident.
5. Add a regression test for idempotency-hit paths releasing pooled connections.

## During mitigation

- Pause new canary work before draining. Leave stable workers serving fresh requests and keep retry volume bounded while waiting clients clear.
- Compare the checkout gateway response with the payments span for the same trace. Backpressure can persist briefly during a drain, even after new work moves off the canary.
- Track active connections and waiting clients together. A drop in active connections alone does not establish that normal admission has resumed.

## Before closing

- Check that checkout p95 and 5xx rate return to their normal range alongside the pool metrics. If latency remains high, compare stable-lane provider authorizations with checkout traces.
- Confirm queued settlements drain without duplicate intents. Exercise the idempotent replay path in a small canary and verify that the connection is returned on its early exit before reopening the rollout.
`;

  const checkoutSamples = generateCheckoutSamples();
  return [
    { path: 'deploy/deploy-notes.md', kind: 'deploy', content: deployNotes },
    { path: 'runbooks/payments-rollback.md', kind: 'runbook', content: rollbackRunbook },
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

export function incidentCorpusRevision(files: readonly CorpusFile[] = generateIncidentCorpus()): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(file.path, 'utf8');
    hash.update('\0');
    hash.update(file.content, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

export function incidentEvidenceFile(path: string): CorpusFile | undefined {
  return generateIncidentCorpus().find((file) => file.path === path);
}

export function writeIncidentCorpus(rootDir: string): readonly EvidenceFileSummary[] {
  const files = generateIncidentCorpus();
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
