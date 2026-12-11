import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateIncident5300Corpus, writeIncident5300Corpus } from '../src/server/evidence/corpusInc5300.js';

const files = generateIncident5300Corpus();
const byPath = new Map(files.map(({ path, content }) => [path, content]));

function contents(path: string): string {
  const content = byPath.get(path);
  assert.ok(content, `Missing evidence file: ${path}`);
  return content;
}

test('INC-5300 corpus preserves the cache-eviction causal timeline', () => {
  assert.match(contents('deploy/deploy-notes.md'), /15:27:42Z payments-service v2\.18\.0.*SETTLEMENT_V2=false/);
  assert.match(contents('deploy/deploy-notes.md'), /15:31:15Z recommendations prefetch job/);
  assert.match(contents('logs/redis.log'), /^2026-12-10T15:33:05Z WARN cache eviction burst namespace=checkout-session/m);
  const firstGatewayFailure = contents('logs/api-gateway.log').split('\n').find((line) => /status=5\d\d/.test(line));
  assert.match(firstGatewayFailure ?? '', /^2026-12-10T15:37:00Z .*status=502 .*cache_state_unavailable .*trace_id=tr5300-inc-001$/);
  const firstErrorMetric = contents('metrics/checkout-errors.csv').trimEnd().split('\n').slice(1)
    .find((row) => Number(row.split(',')[1]) > 0);
  assert.match(firstErrorMetric ?? '', /^2026-12-10T15:37:00Z,/);
  assert.match(contents('logs/redis.log'), /^2026-12-10T15:44:00Z INFO recommendations prefetch paused/m);
  assert.match(contents('logs/redis.log'), /^2026-12-10T15:47:00Z INFO cache latency recovered namespace=checkout-session/m);
});

test('INC-5300 corpus makes the payments deploy and provider isolated red herrings', () => {
  const payments = contents('logs/payments-service.log');
  assert.match(payments, /deploy activation received version=v2\.18\.0 feature_flag=SETTLEMENT_V2=false/);
  assert.equal(payments.includes('connection_release=skipped'), false);
  assert.equal(payments.includes('pg_pool_exhausted'), false);
  assert.match(payments, /canary health review outcome=keep-running .*no rollback requested/);
  const providerLines = payments.split('\n').filter((line) => line.includes('downstream provider'));
  assert.equal(providerLines.filter((line) => line.includes('timeout')).length, 1);
  assert.match(providerLines.find((line) => line.includes('timeout')) ?? '', /isolated=true .*recovered=true/);
  assert.ok(providerLines.some((line) => line > '2026-12-10T15:39:20Z' && line.includes('authorization succeeded')));

  const postgresRows = contents('metrics/postgres-connections.csv').trimEnd().split('\n').slice(1);
  const activeConnections = postgresRows.map((row) => Number(row.split(',')[1]));
  assert.ok(Math.max(...activeConnections) < 130);
  assert.ok(postgresRows.every((row) => !row.includes(',199,200,')));
});

test('INC-5300 corpus contains sustained cache evidence rather than a one-line anomaly', () => {
  const redisRows = contents('metrics/redis-latency.csv').trimEnd().split('\n').slice(1);
  const sustained = redisRows.filter((row) => {
    const [time, , evictions, hitRate] = row.split(',');
    return time !== undefined && time >= '2026-12-10T15:34:00Z' && time < '2026-12-10T15:44:00Z'
      && Number(evictions) > 1000 && Number(hitRate) < 80;
  });
  assert.ok(sustained.length >= 8);
  assert.match(contents('runbooks/redis-checkout-recovery.md'), /Pause the recommendations prefetch/);
  assert.match(contents('runbooks/redis-checkout-recovery.md'), /hit_rate_percent recovers above 90%/);
});

interface CacheTrace {
  readonly trace_id: string;
  readonly at: string;
  readonly status: number;
  readonly spans: readonly { service: string; duration_ms: number; error?: string }[];
}

test('INC-5300 traces stop before payments on fail-closed cache errors', () => {
  const traces = contents('traces/checkout-traces.jsonl').trimEnd().split('\n')
    .map((row) => JSON.parse(row) as CacheTrace);
  const firstFailure = traces.find(({ status }) => status >= 500);
  assert.equal(firstFailure?.trace_id, 'tr5300-inc-001');
  assert.equal(firstFailure?.at, '2026-12-10T15:37:00Z');
  assert.equal(firstFailure?.status, 502);
  assert.deepEqual(firstFailure?.spans.map(({ service }) => service), ['api-gateway', 'checkout-service', 'redis']);
  assert.equal(firstFailure?.spans.some((span) => span.service === 'redis' && span.error === 'session state unavailable'), true);
  assert.ok(traces.some(({ status, at, spans }) => status === 200 && at > '2026-12-10T15:37:00Z' && spans.some((span) => span.service === 'payments-service')));
});

test('writeIncident5300Corpus writes deterministic publishable fixture files', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-5300-corpus-'));
  try {
    const first = writeIncident5300Corpus(root);
    assert.equal(first.length, 10);
    const paths = first.map(({ path }) => path);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')), paths);
    assert.equal(new Set(paths).size, paths.length);
    const bytesOnDisk = paths.map((path) => readFileSync(join(root, path)));
    for (const [index, { path, bytes }] of first.entries()) {
      const expected = Buffer.from(contents(path), 'utf8');
      assert.equal(bytes, expected.length);
      assert.deepEqual(bytesOnDisk[index], expected);
    }
    const second = writeIncident5300Corpus(root);
    assert.deepEqual(second, first);
    assert.deepEqual(paths.map((path) => readFileSync(join(root, path))), bytesOnDisk);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
