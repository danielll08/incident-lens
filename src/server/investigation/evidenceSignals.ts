import type { EvidenceCitation, HypothesisId } from '../../shared/contract.js';
import type { GrepMatch } from '../evidence/store.js';

export type EvidencePolarity = 'supporting' | 'exculpatory' | 'context';

export type SignalKind =
  | 'deploy-enabled'
  | 'deploy-disabled'
  | 'deploy-healthy'
  | 'connection-leak'
  | 'rollback-action'
  | 'rollback-contraindicated'
  | 'postgres-exhaustion'
  | 'postgres-timeout'
  | 'postgres-impact'
  | 'postgres-metric'
  | 'cache-pressure'
  | 'cache-eviction-checkout'
  | 'cache-eviction-other'
  | 'cache-metric-eviction'
  | 'cache-hitrate-collapse'
  | 'cache-impact'
  | 'cache-mitigation'
  | 'cache-recovery'
  | 'provider-timeout'
  | 'provider-success'
  | 'provider-outage'
  | 'provider-no-outage';

export interface EvidenceSignal {
  readonly kind: SignalKind;
  readonly hypothesisId: HypothesisId;
  readonly filePath: string;
  readonly line: number;
  readonly excerpt: string;
  readonly weight: EvidenceCitation['weight'];
  readonly polarity: EvidencePolarity;
  readonly detail: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly observedAt?: string;
  readonly timeMs?: number;
  citationId?: string;
}

export interface SearchEvidenceBatch {
  readonly hypothesisId: HypothesisId;
  readonly matches: readonly GrepMatch[];
}

export interface HypothesisAssessment {
  readonly id: HypothesisId;
  readonly score: number;
  readonly summary: string;
  readonly rejectedReason?: string;
  readonly signals: readonly EvidenceSignal[];
  readonly citationSignals: readonly EvidenceSignal[];
}

export function excerpt(text: string): string {
  return text.length <= 240 ? text : `${text.slice(0, 237)}…`;
}

export function isoTimestamp(text: string): string | undefined {
  const match = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.exec(text);
  return match?.[0];
}

export function timestampMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function keyValue(text: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\s)${escaped}=([^\\s,]+)`).exec(text);
  return match?.[1];
}

function numericKeyValue(text: string, key: string): number | undefined {
  const raw = keyValue(text, key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function serviceAndVersion(text: string): { readonly service?: string; readonly version?: string } {
  const match = /\b([a-z][a-z0-9-]*-service)\s+v(\d+\.\d+\.\d+)\b/i.exec(text);
  if (match === null) return {};
  return {
    ...(match[1] === undefined ? {} : { service: match[1] }),
    ...(match[2] === undefined ? {} : { version: match[2] }),
  };
}

function rolloutPercent(text: string): number | undefined {
  const direct = numericKeyValue(text, 'rollout_percent');
  if (direct !== undefined) return direct;
  const canary = /canary(?:\s+rollout)?(?:\s+started)?\s+at\s+(\d+)%/i.exec(text);
  if (canary?.[1] !== undefined) return Number(canary[1]);
  const compact = /rollout=canary-(\d+)(?:pct|%)/i.exec(text);
  return compact?.[1] === undefined ? undefined : Number(compact[1]);
}

function minuteKey(timeMs: number | undefined): string | undefined {
  return timeMs === undefined ? undefined : new Date(Math.floor(timeMs / 60_000) * 60_000).toISOString();
}

function distinctMinutes(signals: readonly EvidenceSignal[]): number {
  return new Set(signals.map((signal) => minuteKey(signal.timeMs)).filter((value): value is string => value !== undefined)).size;
}

function sortedSignals(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  return [...signals].sort((left, right) => {
    const leftTime = left.timeMs ?? Number.MAX_SAFE_INTEGER;
    const rightTime = right.timeMs ?? Number.MAX_SAFE_INTEGER;
    if (leftTime !== rightTime) return leftTime - rightTime;
    if (left.filePath !== right.filePath) return left.filePath.localeCompare(right.filePath);
    return left.line - right.line;
  });
}

function dedupeSignals(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  const seen = new Set<string>();
  return sortedSignals(signals).filter((signal) => {
    const key = `${signal.kind}:${signal.polarity}:${signal.filePath}:${String(signal.line)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function makeSignal(
  hypothesisId: HypothesisId,
  match: GrepMatch,
  kind: SignalKind,
  weight: EvidenceCitation['weight'],
  polarity: EvidencePolarity,
  detail: string,
  attributes: Readonly<Record<string, string | number | boolean>> = {},
): EvidenceSignal {
  const at = isoTimestamp(match.text);
  const time = at === undefined ? null : timestampMs(at);
  return {
    kind,
    hypothesisId,
    filePath: match.filePath,
    line: match.line,
    excerpt: excerpt(match.text),
    weight,
    polarity,
    detail,
    attributes,
    ...(at === undefined ? {} : { observedAt: at }),
    ...(time === null ? {} : { timeMs: time }),
  };
}

function priorityRank(signal: EvidenceSignal): number {
  const polarityRank = signal.polarity === 'supporting' ? 0 : signal.polarity === 'exculpatory' ? 1 : 2;
  const weightRank = signal.weight === 'strong' ? 0 : signal.weight === 'moderate' ? 1 : 2;
  return polarityRank * 10 + weightRank;
}

function prioritizedSignals(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  return [...signals].sort((left, right) => {
    const rank = priorityRank(left) - priorityRank(right);
    if (rank !== 0) return rank;
    const leftTime = left.timeMs ?? Number.MAX_SAFE_INTEGER;
    const rightTime = right.timeMs ?? Number.MAX_SAFE_INTEGER;
    if (leftTime !== rightTime) return leftTime - rightTime;
    if (left.filePath !== right.filePath) return left.filePath.localeCompare(right.filePath);
    return left.line - right.line;
  });
}

function selectSignals(
  signals: readonly EvidenceSignal[],
  order: readonly SignalKind[],
  perKind: Partial<Record<SignalKind, number>>,
  limit: number,
): readonly EvidenceSignal[] {
  const selected: EvidenceSignal[] = [];
  const included = new Set<string>();
  for (const kind of order) {
    const candidates = prioritizedSignals(signals.filter((signal) => signal.kind === kind));
    const count = perKind[kind] ?? 1;
    for (const candidate of candidates.slice(0, count)) {
      const key = `${candidate.kind}:${candidate.filePath}:${String(candidate.line)}`;
      if (included.has(key)) continue;
      included.add(key);
      selected.push(candidate);
    }
  }
  return selected.slice(0, limit);
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(0.96, Number(value.toFixed(3))));
}

function assessBadDeploy(batches: readonly SearchEvidenceBatch[]): HypothesisAssessment {
  const signals: EvidenceSignal[] = [];
  for (const batch of batches) {
    for (const match of batch.matches) {
      const text = match.text;
      const lower = text.toLowerCase();
      const serviceVersion = serviceAndVersion(text);
      const sharedAttributes = {
        ...serviceVersion,
        ...(rolloutPercent(text) === undefined ? {} : { rolloutPercent: rolloutPercent(text)! }),
      };

      if (/connection_release=skipped/i.test(text)) {
        signals.push(makeSignal('bad-deploy', match, 'connection-leak', 'strong', 'supporting', 'Runtime log shows the settlement path skipping connection release.', sharedAttributes));
        continue;
      }

      const flagAssignment = /\b([A-Z][A-Z0-9_]{2,})=(true|false)\b/.exec(text);
      if (flagAssignment !== null && flagAssignment[1] !== undefined && flagAssignment[2] !== undefined) {
        const enabled = flagAssignment[2].toLowerCase() === 'true';
        const attributes = { ...sharedAttributes, flag: flagAssignment[1], enabled };
        signals.push(makeSignal(
          'bad-deploy',
          match,
          enabled ? 'deploy-enabled' : 'deploy-disabled',
          'strong',
          enabled ? 'supporting' : 'exculpatory',
          enabled
            ? 'Deployment evidence enables a named feature flag.'
            : 'Deployment evidence explicitly leaves the named feature flag disabled.',
          attributes,
        ));
      }

      if (/canary health review/i.test(lower) && (/outcome=keep-running/i.test(text) || /no rollback requested/i.test(text))) {
        const successRate = numericKeyValue(text, 'settlement_success_rate');
        signals.push(makeSignal('bad-deploy', match, 'deploy-healthy', 'strong', 'exculpatory', 'Canary health review keeps the deploy running and reports healthy settlement behavior.', {
          ...sharedAttributes,
          ...(successRate === undefined ? {} : { settlementSuccessRate: successRate }),
        }));
      }

      if (/roll\s*back|rollback|disable/i.test(text)) {
        const negated = /\b(?:do\s+not|don't|no\s+rollback|not\s+used|without\s+rolling\s+back)\b/i.test(text) || /exculpatory/i.test(text);
        signals.push(makeSignal(
          'bad-deploy',
          match,
          negated ? 'rollback-contraindicated' : 'rollback-action',
          'moderate',
          negated ? 'exculpatory' : 'supporting',
          negated
            ? 'Rollback evidence is negated or explicitly says rollback was not used.'
            : 'Runbook or operational evidence provides a safe disable/rollback path.',
          sharedAttributes,
        ));
      }
    }
  }

  const deduped = dedupeSignals(signals);
  const enabled = deduped.filter((signal) => signal.kind === 'deploy-enabled');
  const leaks = deduped.filter((signal) => signal.kind === 'connection-leak');
  const rollbackActions = deduped.filter((signal) => signal.kind === 'rollback-action');
  const deployDisabled = deduped.filter((signal) => signal.kind === 'deploy-disabled');
  const healthy = deduped.filter((signal) => signal.kind === 'deploy-healthy');
  const rollbackContraindicated = deduped.filter((signal) => signal.kind === 'rollback-contraindicated');

  let score = 0;
  if (enabled.length > 0) score += 0.34;
  if (leaks.length > 0) score += 0.34;
  if (enabled.length > 0 && leaks.length > 0) score += 0.08;
  if (rollbackActions.length > 0 && (enabled.length > 0 || leaks.length > 0)) score += 0.14;
  if (deployDisabled.length > 0 && enabled.length === 0) score -= 0.22;
  if (healthy.length > 0 && leaks.length === 0) score -= 0.16;
  if (rollbackContraindicated.length > 0 && rollbackActions.length === 0) score -= 0.08;
  score = clampScore(score);

  const summary = enabled.length > 0 && leaks.length > 0
    ? 'Confirmed as initiating-cause evidence: deployment and feature-flag activation precede runtime connection-release failures.'
    : deployDisabled.length > 0 || healthy.length > 0
      ? 'Deployment evidence is exculpatory: the suspect flag is disabled or the canary remains healthy, with no proven connection-release mechanism.'
      : enabled.length > 0
        ? 'A deployment exists, but the runtime mechanism evidence needed to connect it to the failure is missing.'
        : 'Not supported: no deploy, feature-flag, or connection-release evidence found.';

  const citationSignals = selectSignals(
    deduped,
    ['deploy-enabled', 'deploy-disabled', 'connection-leak', 'rollback-action', 'rollback-contraindicated', 'deploy-healthy'],
    { 'deploy-enabled': 2, 'deploy-disabled': 2, 'connection-leak': 2, 'rollback-action': 1, 'rollback-contraindicated': 1, 'deploy-healthy': 1 },
    8,
  );
  return { id: 'bad-deploy', score, summary, signals: deduped, citationSignals };
}

function parsePostgresMetric(match: GrepMatch): { readonly active: number; readonly max: number; readonly waiting: number } | null {
  const cells = match.text.trim().split(',');
  if (cells.length !== 4) return null;
  const active = Number(cells[1]);
  const max = Number(cells[2]);
  const waiting = Number(cells[3]);
  if (![active, max, waiting].every(Number.isFinite)) return null;
  return { active, max, waiting };
}

function assessDatabase(batches: readonly SearchEvidenceBatch[]): HypothesisAssessment {
  const signals: EvidenceSignal[] = [];
  for (const batch of batches) {
    for (const match of batch.matches) {
      const text = match.text;
      const lower = text.toLowerCase();
      if (/pg_pool_exhausted/i.test(text)) {
        signals.push(makeSignal('database-saturation', match, 'postgres-exhaustion', 'strong', 'supporting', 'Service log reports explicit Postgres pool exhaustion.', {
          ...(numericKeyValue(text, 'active_connections') === undefined ? {} : { activeConnections: numericKeyValue(text, 'active_connections')! }),
          ...(numericKeyValue(text, 'max_connections') === undefined ? {} : { maxConnections: numericKeyValue(text, 'max_connections')! }),
          ...(numericKeyValue(text, 'waiting_clients') === undefined ? {} : { waitingClients: numericKeyValue(text, 'waiting_clients')! }),
        }));
        continue;
      }
      if (/connection[_ ]checkout[_ ]timeout/i.test(text)) {
        const userVisible = match.filePath.startsWith('logs/') && /status=502|upstream_timeout|payments_timeout/.test(lower);
        signals.push(makeSignal('database-saturation', match, userVisible ? 'postgres-impact' : 'postgres-timeout', userVisible ? 'moderate' : 'strong', 'supporting', userVisible ? 'User-visible failure evidence points at the payments/Postgres dependency.' : 'Payments runtime evidence shows connection checkout timeouts.'));
        continue;
      }
      if (/status=502|upstream_timeout|payments_timeout/i.test(text)) {
        const paymentsSpecific = /payments-service|payments_timeout|dependency=payments-service/.test(lower);
        if (paymentsSpecific) {
          signals.push(makeSignal('database-saturation', match, 'postgres-impact', 'moderate', 'supporting', 'Gateway or checkout evidence turns the payments dependency failure into user-visible checkout errors.'));
        }
        continue;
      }
      if (match.filePath === 'metrics/postgres-connections.csv') {
        const parsed = parsePostgresMetric(match);
        if (parsed !== null) {
          signals.push(makeSignal('database-saturation', match, 'postgres-metric', parsed.active / parsed.max >= 0.9 && parsed.waiting > 0 ? 'strong' : 'weak', parsed.active / parsed.max >= 0.9 && parsed.waiting > 0 ? 'supporting' : 'context', 'Postgres connection utilization time-series row.', parsed));
        }
      }
    }
  }

  const deduped = dedupeSignals(signals);
  const exhaustionLogs = deduped.filter((signal) => signal.kind === 'postgres-exhaustion');
  const metricRows = deduped.filter((signal) => signal.kind === 'postgres-metric');
  const highMetricRows = metricRows.filter((signal) => {
    const active = Number(signal.attributes.active);
    const max = Number(signal.attributes.max);
    const waiting = Number(signal.attributes.waiting);
    return Number.isFinite(active) && Number.isFinite(max) && max > 0 && active / max >= 0.9 && waiting > 0;
  });
  const timeouts = deduped.filter((signal) => signal.kind === 'postgres-timeout');
  const impacts = deduped.filter((signal) => signal.kind === 'postgres-impact');
  const sustainedExhaustion = exhaustionLogs.length > 0 || distinctMinutes(highMetricRows) >= 3;

  let score = 0;
  if (sustainedExhaustion) score += 0.38;
  if (timeouts.length > 0) score += 0.18;
  if (impacts.length > 0) score += 0.16;
  if (distinctMinutes(highMetricRows) >= 3) score += 0.08;
  if (!sustainedExhaustion && metricRows.some((signal) => Number(signal.attributes.active) / Number(signal.attributes.max) >= 0.5)) score += 0.05;
  score = clampScore(score);

  const firstHigh = sortedSignals(highMetricRows)[0];
  const summary = sustainedExhaustion
    ? `Confirmed as a failure mechanism: Postgres utilization reaches exhaustion${firstHigh?.observedAt === undefined ? '' : ` around ${firstHigh.observedAt.slice(11, 16)} UTC`} and waiting clients appear.`
    : metricRows.length > 0
      ? 'Postgres utilization is present but stays below the exhaustion threshold; no sustained pool saturation is proven.'
      : 'Not supported: no pool exhaustion or connection timeout evidence found.';
  const rejectedReason = sustainedExhaustion
    ? 'Postgres saturation is corroborated, but saturation alone is a mechanism; it still requires evidence of an upstream trigger before it can be the initiating cause.'
    : 'Rejected as root cause: the metrics do not show sustained Postgres pool exhaustion.';

  const citationSignals = selectSignals(
    deduped,
    ['postgres-exhaustion', 'postgres-metric', 'postgres-timeout', 'postgres-impact'],
    { 'postgres-exhaustion': 2, 'postgres-metric': 3, 'postgres-timeout': 2, 'postgres-impact': 3 },
    9,
  );
  return { id: 'database-saturation', score, summary, rejectedReason, signals: deduped, citationSignals };
}

function parseRedisMetric(match: GrepMatch): { readonly evictions: number; readonly hitRate?: number; readonly latencyMs?: number; readonly memoryMb?: number } | null {
  const cells = match.text.trim().split(',');
  if (cells.length === 3) {
    const latencyMs = Number(cells[1]);
    const evictions = Number(cells[2]);
    if (![latencyMs, evictions].every(Number.isFinite)) return null;
    return { evictions, latencyMs };
  }
  if (cells.length === 5) {
    const memoryMb = Number(cells[1]);
    const evictions = Number(cells[2]);
    const hitRate = Number(cells[3]);
    const latencyMs = Number(cells[4]);
    if (![memoryMb, evictions, hitRate, latencyMs].every(Number.isFinite)) return null;
    return { evictions, hitRate, latencyMs, memoryMb };
  }
  return null;
}

function isCheckoutCacheNamespace(text: string): boolean {
  return /checkout(?::|-)?session|checkout:session|namespace=checkout-session|key_pattern=checkout/i.test(text);
}

function prefetchJobId(text: string): string | undefined {
  const assigned = keyValue(text, 'job');
  if (assigned !== undefined) return assigned;
  const match = /\bjob\s+([a-z0-9][a-z0-9-]*)\s+started\b/i.exec(text);
  return match?.[1];
}

function linkSharedRedisPressure(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  const pressureSignals = signals.filter((signal) => signal.kind === 'cache-pressure' && signal.polarity === 'supporting');
  const sharedJobIds = new Set(
    pressureSignals
      .filter((signal) => signal.attributes.sharedRedis === true)
      .map((signal) => signal.attributes.jobId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0),
  );
  return signals.map((signal) => {
    if (signal.kind !== 'cache-pressure' || signal.polarity !== 'supporting' || signal.attributes.sharedRedis === true) return signal;
    const jobId = signal.attributes.jobId;
    if (typeof jobId !== 'string' || !sharedJobIds.has(jobId)) return signal;
    return {
      ...signal,
      weight: 'strong',
      detail: 'A timed recommendations prefetch start is linked to shared Redis by corroborating deploy evidence for the same job.',
      attributes: { ...signal.attributes, sharedRedis: true, sharedEvidenceLinked: true },
    };
  });
}

function assessCache(batches: readonly SearchEvidenceBatch[]): HypothesisAssessment {
  const signals: EvidenceSignal[] = [];
  for (const batch of batches) {
    for (const match of batch.matches) {
      const text = match.text;
      const lower = text.toLowerCase();
      if (match.filePath === 'metrics/redis-latency.csv' && /^\d{4}-/.test(text.trim())) {
        const parsed = parseRedisMetric(match);
        if (parsed !== null && parsed.evictions > 0) {
          signals.push(makeSignal('cache-failure', match, 'cache-metric-eviction', parsed.evictions >= 500 ? 'moderate' : 'weak', 'context', 'Redis metric row has nonzero evictions; namespace attribution still requires log evidence.', parsed));
        }
        if (parsed?.hitRate !== undefined && parsed.hitRate < 80) {
          signals.push(makeSignal('cache-failure', match, 'cache-hitrate-collapse', 'strong', 'supporting', 'Redis hit rate collapses below normal operating range.', parsed));
        }
        continue;
      }

      if (/cache latency recovered|hit rate recovered/i.test(text)) {
        const recoveredNamespace = isCheckoutCacheNamespace(text);
        const negated = /(?:\bno\b|not|without|did\s+not).{0,60}(?:cache latency recovered|hit rate recovered)|(?:cache latency recovered|hit rate recovered)\s*=\s*(?:false|0|no)\b/i.test(text);
        const isolatedTest = /dry[-_ ]?run|\bdedicated\b|\bstandalone\b|test[-_ ]redis|shadow[-_ ]redis|nonproduction|non-production/i.test(text);
        const invalid = negated || isolatedTest;
        signals.push(makeSignal('cache-failure', match, 'cache-recovery', 'moderate', invalid ? 'exculpatory' : 'supporting', negated ? 'Recovery evidence is explicitly negated, so it cannot corroborate mitigation.' : isolatedTest ? 'Recovery evidence belongs to a dry-run/test operation rather than the production incident episode.' : 'Cache recovery evidence appears explicitly; temporal ordering determines whether it supports mitigation or undermines causation.', {
          checkoutNamespace: recoveredNamespace,
          negated,
          isolatedTest,
        }));
        continue;
      }

      if (/recommendations prefetch(?:\s+job\s+\S+)?\s+started|prefetch started/i.test(text)) {
        const negated = /(?:did\s+not|didn't|\bno\b|not|never|cancelled|canceled|disabled|paused).{0,80}prefetch|prefetch.{0,80}(?:did\s+not\s+start|not\s+started|not\s+running|disabled|cancelled|canceled)|prefetch(?:\s+started)?\s*=\s*(?:false|0|no)\b/i.test(text);
        const isolatedTest = /dry[-_ ]?run|\bdedicated\b|\bstandalone\b|test[-_ ]redis|shadow[-_ ]redis|nonproduction|non-production|(?:shared|production)[-_ ]?redis\s*=\s*(?:false|0|no)\b/i.test(text);
        const sharedMention = /shared\s+(?:redis|cache|instance)|same\s+logical\s+redis/i.test(text);
        const sharedNegated = /(?:not|no|outside|without|does\s+not|doesn't|is\s+not|avoid).{0,60}shared\s+(?:redis|cache|instance)|shared\s+(?:redis|cache|instance).{0,40}(?:not\s+used|disabled|=false|inactive)/i.test(text);
        const sharedRedis = !isolatedTest && sharedMention && !sharedNegated;
        const jobId = prefetchJobId(text);
        const supporting = !negated && !isolatedTest;
        signals.push(makeSignal(
          'cache-failure',
          match,
          'cache-pressure',
          sharedRedis ? 'strong' : 'moderate',
          supporting ? 'supporting' : 'exculpatory',
          supporting
            ? sharedRedis
              ? 'A recommendations prefetch start explicitly targets the shared Redis instance before memory pressure and eviction evidence.'
              : 'A recommendations prefetch starts, but the evidence does not yet prove it targets the shared Redis instance.'
            : 'Prefetch evidence is negated or explicitly isolated to a dry-run/test Redis rather than the shared production cache.',
          { sharedRedis, isolatedTest, negated, ...(jobId === undefined ? {} : { jobId }) },
        ));
        continue;
      }
      if (/cache eviction burst|evicted_keys=/i.test(text)) {
        const evictedKeys = numericKeyValue(text, 'evicted_keys');
        if (evictedKeys !== undefined && evictedKeys <= 0) continue;
        if (evictedKeys !== undefined && evictedKeys < 100 && !/cache eviction burst/i.test(text)) continue;
        const negated = /(?:no|not|without|did\s+not).{0,60}(?:cache\s+)?eviction|(?:eviction|evicted).{0,60}(?:did\s+not\s+occur|not\s+observed)/i.test(text);
        const recovered = /recovered=true/i.test(text);
        const checkoutNamespace = isCheckoutCacheNamespace(text);
        signals.push(makeSignal(
          'cache-failure',
          match,
          checkoutNamespace ? 'cache-eviction-checkout' : 'cache-eviction-other',
          checkoutNamespace && !negated ? 'strong' : 'weak',
          checkoutNamespace && !negated ? 'supporting' : negated ? 'exculpatory' : 'context',
          negated
            ? 'Eviction evidence is explicitly negated or not observed.'
            : checkoutNamespace
              ? recovered ? 'Checkout-session keys are evicted, although this line also reports recovery.' : 'Checkout-session keys are evicted from Redis.'
              : recovered ? 'A cache eviction burst is outside the checkout-session namespace and self-recovers.' : 'A cache eviction burst is outside the checkout-session namespace.',
          {
            ...(evictedKeys === undefined ? {} : { evictedKeys }),
            checkoutNamespace,
            recovered,
            negated,
          },
        ));
        if (!checkoutNamespace && recovered) {
          signals.push(makeSignal('cache-failure', match, 'cache-recovery', 'weak', 'exculpatory', 'The same cache burst reports recovery, weakening a sustained-cache-causation theory.', { recovered: true }));
        }
        continue;
      }
      if (/hit_rate_percent=(?:[0-6]?\d|7[0-9])\b|hit rate collapses|hit-rate collapse/i.test(text)) {
        const hitRate = numericKeyValue(text, 'hit_rate_percent');
        if (hitRate === undefined || hitRate < 80) {
          signals.push(makeSignal('cache-failure', match, 'cache-hitrate-collapse', 'strong', 'supporting', 'Redis hit-rate evidence collapses during the incident window.', {
            ...(hitRate === undefined ? {} : { hitRate }),
          }));
          continue;
        }
      }
      if (/session_state_unavailable|cache_state_unavailable|cache session lookup failed|session state unavailable/i.test(text)) {
        const negated = /(?:no|not|without).{0,60}(?:session_state_unavailable|cache_state_unavailable|cache session lookup failed|session state unavailable)/i.test(text);
        const nonFiveHundredStatus = /\bstatus=[1-4]\d\d\b/.test(lower);
        const errorNone = /\berror=(?:none|null|ok|success)\b/.test(lower);
        const failClosedFalse = /\bfail_closed=false\b/.test(lower);
        const explicitlyFalse = /\b(?:session_state_unavailable|cache_state_unavailable)=false\b/.test(lower);
        const explicitError = /\berror=(?!(?:none|null|ok|success)\b)[a-z0-9_-]+/.test(lower);
        const status5xx = /\bstatus=5\d\d\b/.test(lower);
        const publicCheckoutSurface = /(?:route|path|endpoint|url)=(?:\/api\/checkout|\/checkout)\b|\b(?:get|post|put|patch)\s+\/(?:api\/)?checkout\b/i.test(text);
        const trustedPublicSource = match.filePath === 'logs/api-gateway.log';
        const explicitPublic5xx = status5xx && publicCheckoutSurface && trustedPublicSource;
        const retryScheduled = /\bretry_scheduled=true\b/.test(lower);
        const failClosed = /\bfail_closed=true\b/.test(lower);
        const cacheSpecificFailure = explicitError || /\bfailed\b/.test(lower) || /upstream_error=cache_state_unavailable/.test(lower);
        const internalFailureEvidence = failClosed || (cacheSpecificFailure && !retryScheduled);
        const failureEvidence = explicitPublic5xx || internalFailureEvidence;
        if (!negated && !nonFiveHundredStatus && !errorNone && !failClosedFalse && !explicitlyFalse && failureEvidence) {
          signals.push(makeSignal('cache-failure', match, 'cache-impact', 'strong', 'supporting', explicitPublic5xx ? 'Externally visible checkout 5xx evidence is cache-specific rather than a generic dependency timeout.' : failClosed ? 'Internal checkout evidence explicitly fails closed on missing cache session state, but it is not by itself public 5xx proof.' : 'Internal checkout evidence is cache-specific, but it does not prove fail-closed behavior or a public 5xx by itself.', { publicImpact: explicitPublic5xx, failClosed }));
        }
        continue;
      }
      if (/pause-recommendations-prefetch|prefetch paused|protect(?:ed)?[_ -]namespace|scale.*redis|resize.*redis/i.test(lower)) {
        const negated = /prefetch\s+paused\s*=\s*(?:false|0|no)\b|(?:\bno\b|not|without|did\s+not).{0,60}(?:pause-recommendations-prefetch|prefetch paused|protect(?:ed)?[_ -]namespace)/i.test(text);
        const isolatedTest = /dry[-_ ]?run|\bdedicated\b|\bstandalone\b|test[-_ ]redis|shadow[-_ ]redis|nonproduction|non-production/i.test(text);
        const invalid = negated || isolatedTest;
        signals.push(makeSignal('cache-failure', match, 'cache-mitigation', 'moderate', invalid ? 'exculpatory' : 'supporting', negated ? 'Mitigation evidence is explicitly negated, so it cannot corroborate containment.' : isolatedTest ? 'Mitigation evidence belongs to a dry-run/test operation rather than the production incident episode.' : 'Operational evidence supports pausing prefetch or protecting the checkout-session cache namespace.', { negated, isolatedTest }));
        continue;
      }
    }
  }

  const deduped = dedupeSignals(linkSharedRedisPressure(signals));
  const pressure = deduped.filter((signal) => signal.kind === 'cache-pressure' && signal.polarity === 'supporting');
  const checkoutEvictions = deduped.filter((signal) => signal.kind === 'cache-eviction-checkout' && signal.polarity === 'supporting');
  const otherEvictions = deduped.filter((signal) => signal.kind === 'cache-eviction-other');
  const evictionMetrics = deduped.filter((signal) => signal.kind === 'cache-metric-eviction' && Number(signal.attributes.evictions) >= 500);
  const hitRateCollapse = deduped.filter((signal) => signal.kind === 'cache-hitrate-collapse' && signal.polarity === 'supporting');
  const impacts = deduped.filter((signal) => signal.kind === 'cache-impact' && signal.polarity === 'supporting');
  const mitigation = deduped.filter((signal) => signal.kind === 'cache-mitigation' && signal.polarity === 'supporting');
  const recovery = deduped.filter((signal) => signal.kind === 'cache-recovery' && signal.polarity === 'supporting');
  const sustainedCheckoutEvictions = distinctMinutes(checkoutEvictions) >= 3;
  const sustainedMetricEvictions = distinctMinutes(evictionMetrics) >= 3;

  let score = 0;
  if (sustainedCheckoutEvictions) score += 0.36;
  else if (checkoutEvictions.length > 0) score += 0.12;
  else if (otherEvictions.length > 0) score += 0.08;
  if (sustainedMetricEvictions && sustainedCheckoutEvictions) score += 0.06;
  if (hitRateCollapse.length > 0) score += 0.1;
  if (impacts.length > 0) score += 0.22;
  if (pressure.length > 0 && sustainedCheckoutEvictions) score += 0.06;
  if (mitigation.length > 0) score += 0.1;
  if (recovery.length > 0 && impacts.length > 0) score += 0.06;
  if (!sustainedCheckoutEvictions && impacts.length === 0) score = Math.min(score, 0.15);
  score = clampScore(score);

  const summary = sustainedCheckoutEvictions && impacts.length > 0
    ? 'Confirmed as initiating-cause evidence: sustained checkout-session eviction precedes cache-specific checkout failure.'
    : checkoutEvictions.length > 0
      ? 'Checkout-session cache eviction exists, but the evidence does not yet prove a sustained cache-to-user-impact chain.'
      : otherEvictions.length > 0
        ? 'Cache evidence is isolated or outside the checkout-session namespace; it does not explain the user-visible failure by itself.'
        : 'Not supported: no cache eviction, hit-rate collapse, or cache-specific failure evidence found.';
  const rejectedReason = sustainedCheckoutEvictions && impacts.length > 0
    ? undefined
    : otherEvictions.length > 0
      ? 'Rejected as root cause: cache anomalies are isolated, outside the checkout-session namespace, or recover before sustained user-visible failure.'
      : 'Rejected as root cause: cache evidence is insufficient to prove a sustained failure mechanism.';

  const citationSignals = selectSignals(
    deduped,
    ['cache-pressure', 'cache-eviction-checkout', 'cache-eviction-other', 'cache-metric-eviction', 'cache-hitrate-collapse', 'cache-impact', 'cache-mitigation', 'cache-recovery'],
    {
      'cache-pressure': 2,
      'cache-eviction-checkout': 3,
      'cache-eviction-other': 2,
      'cache-metric-eviction': 2,
      'cache-hitrate-collapse': 2,
      'cache-impact': 3,
      'cache-mitigation': 2,
      'cache-recovery': 2,
    },
    14,
  );
  return {
    id: 'cache-failure',
    score,
    summary,
    ...(rejectedReason === undefined ? {} : { rejectedReason }),
    signals: deduped,
    citationSignals,
  };
}

function assessProvider(batches: readonly SearchEvidenceBatch[]): HypothesisAssessment {
  const signals: EvidenceSignal[] = [];
  for (const batch of batches) {
    for (const match of batch.matches) {
      const text = match.text;
      if (/downstream provider timeout|provider timeout/i.test(text)) {
        const isolated = /isolated=true/i.test(text);
        const recovered = /recovered=true/i.test(text);
        signals.push(makeSignal('provider-failure', match, 'provider-timeout', 'weak', isolated || recovered ? 'context' : 'supporting', isolated || recovered ? 'A provider timeout exists but is explicitly isolated and recovered.' : 'A provider timeout appears without recovery evidence.', {
          isolated,
          recovered,
        }));
        continue;
      }
      if (/provider authorization succeeded/i.test(text)) {
        signals.push(makeSignal('provider-failure', match, 'provider-success', 'weak', 'exculpatory', 'Successful downstream provider authorizations contradict a broad provider outage.'));
        continue;
      }
      if (/no broad .*outage|no broad provider outage/i.test(text)) {
        signals.push(makeSignal('provider-failure', match, 'provider-no-outage', 'moderate', 'exculpatory', 'Status evidence says no broad provider outage was posted.'));
        continue;
      }
      if (/provider status|stripe outage/i.test(text)) {
        signals.push(makeSignal('provider-failure', match, 'provider-outage', 'moderate', 'supporting', 'Provider status evidence may support a broad provider failure.'));
      }
    }
  }

  const rawDeduped = dedupeSignals(signals);
  const supportingTimeouts = rawDeduped.filter((signal) => signal.kind === 'provider-timeout' && signal.polarity === 'supporting' && signal.timeMs !== undefined);
  const clusteredKeys = new Set(
    supportingTimeouts
      .filter((signal) => supportingTimeouts.some((other) => other !== signal && Math.abs((other.timeMs ?? 0) - (signal.timeMs ?? 0)) <= 10 * 60_000))
      .map((signal) => `${signal.filePath}:${String(signal.line)}`),
  );
  const deduped = rawDeduped.map((signal) => {
    if (signal.kind !== 'provider-timeout' || signal.polarity !== 'supporting') return signal;
    const key = `${signal.filePath}:${String(signal.line)}`;
    if (clusteredKeys.has(key)) return signal;
    return {
      ...signal,
      polarity: 'context' as const,
      detail: 'A provider timeout appears without a nearby repeated timeout, so it is an isolated anomaly rather than sustained provider-failure evidence.',
      attributes: { ...signal.attributes, isolated: true },
    };
  });
  const timeouts = deduped.filter((signal) => signal.kind === 'provider-timeout');
  const sustainedTimeouts = timeouts.filter((signal) => signal.polarity === 'supporting');
  const successes = deduped.filter((signal) => signal.kind === 'provider-success');
  const noOutage = deduped.filter((signal) => signal.kind === 'provider-no-outage');
  const outage = deduped.filter((signal) => signal.kind === 'provider-outage');

  let score = 0;
  if (outage.length > 0) score += 0.3;
  if (sustainedTimeouts.length >= 2) score += 0.26;
  else if (timeouts.length > 0) score += 0.1;
  if (successes.length > 0) score -= 0.08;
  if (noOutage.length > 0) score -= 0.08;
  score = clampScore(score);

  const summary = outage.length > 0 || sustainedTimeouts.length >= 2
    ? 'Provider failure evidence is present and repeated.'
    : timeouts.length > 0
      ? 'Only isolated/recovered provider timeout evidence appears; there is no sustained provider failure pattern.'
      : 'Not supported: no downstream provider timeout evidence found.';
  const citationSignals = selectSignals(
    deduped,
    ['provider-timeout', 'provider-outage', 'provider-success', 'provider-no-outage'],
    { 'provider-timeout': 2, 'provider-outage': 2, 'provider-success': 2, 'provider-no-outage': 2 },
    6,
  );
  return {
    id: 'provider-failure',
    score,
    summary,
    rejectedReason: 'Rejected as root cause: provider evidence is absent, exculpatory, isolated, or recovered rather than sustained.',
    signals: deduped,
    citationSignals,
  };
}

export function assessHypothesisEvidence(id: HypothesisId, batches: readonly SearchEvidenceBatch[]): HypothesisAssessment {
  switch (id) {
    case 'bad-deploy':
      return assessBadDeploy(batches);
    case 'database-saturation':
      return assessDatabase(batches);
    case 'cache-failure':
      return assessCache(batches);
    case 'provider-failure':
      return assessProvider(batches);
  }
}

export function firstSignal(
  signals: readonly EvidenceSignal[],
  kinds: readonly SignalKind[],
  afterMs?: number,
): EvidenceSignal | undefined {
  return sortedSignals(signals).find((signal) =>
    kinds.includes(signal.kind) &&
    signal.polarity === 'supporting' &&
    (afterMs === undefined || signal.timeMs === undefined || signal.timeMs >= afterMs),
  );
}

export function allRelevantSignals(assessments: readonly HypothesisAssessment[]): readonly EvidenceSignal[] {
  return assessments.flatMap((assessment) => assessment.signals);
}
