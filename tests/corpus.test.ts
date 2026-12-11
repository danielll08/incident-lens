import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateIncidentCorpus, incidentEvidenceFile, writeIncidentCorpus } from '../src/server/evidence/corpus.js';

const files = generateIncidentCorpus();
const byPath = new Map(files.map(({ path, content }) => [path, content]));

function contents(path: string): string {
  const content = byPath.get(path);
  assert.ok(content, `Missing evidence file: ${path}`);
  return content;
}

test('synthetic corpus preserves the canonical causal timeline', () => {
  assert.match(contents('deploy/deploy-notes.md'), /13:58:11Z payments-service v2\.18\.0.*SETTLEMENT_V2=true/);
  const paymentsLines = contents('logs/payments-service.log').trimEnd().split('\n');
  assert.match(paymentsLines.find((line) => line.includes('deploy activation')) ?? '', /^2026-12-10T13:58:11Z .*SETTLEMENT_V2=true/);
  assert.match(paymentsLines.find((line) => line.includes('connection_release=skipped')) ?? '', /^2026-12-10T14:02:00Z /);
  assert.match(paymentsLines.find((line) => line.includes('connection checkout timeout')) ?? '', /^2026-12-10T14:04:00Z /);
  assert.match(paymentsLines.find((line) => line.includes('pg_pool_exhausted')) ?? '', /^2026-12-10T14:05:00Z .*active_connections=198 max_connections=200 waiting_clients=37/);

  const postgresMetrics = contents('metrics/postgres-connections.csv');
  assert.match(postgresMetrics, /^2026-12-10T14:05:00Z,198,200,37$/m);
  assert.match(postgresMetrics, /^2026-12-10T14:07:00Z,199,200,\d+$/m);

  const gatewayLog = contents('logs/api-gateway.log');
  const firstGatewayFailure = gatewayLog.split('\n').find((line) => /status=5\d\d/.test(line));
  assert.match(firstGatewayFailure ?? '', /^2026-12-10T14:07:00Z .*status=502 .*payments_timeout .*trace_id=tr-inc-001$/);
  const firstErrorMetric = contents('metrics/checkout-errors.csv').trimEnd().split('\n').slice(1)
    .find((row) => Number(row.split(',')[1]) > 0);
  assert.match(firstErrorMetric ?? '', /^2026-12-10T14:07:00Z,/);
});

test('synthetic corpus includes healthy traffic and isolated distractions', () => {
  const gatewayLog = contents('logs/api-gateway.log');
  assert.match(gatewayLog, /^2026-12-10T14:07:\d{2}Z .*route=\/api\/checkout status=200 /m);
  for (const route of ['/api/catalog/search', '/api/cart', '/api/shipping/quote']) {
    assert.ok(gatewayLog.split('\n').some((line) =>
      line >= '2026-12-10T14:07:00Z' && line < '2026-12-10T14:14:00Z' && line.includes(`route=${route} status=200`),
    ), `Expected healthy ${route} traffic during user-visible checkout failures`);
  }
  assert.match(contents('logs/checkout-service.log'), /inventory reservation confirmed warehouse=demo-east/);

  const providerEvents = contents('logs/payments-service.log').trimEnd().split('\n')
    .filter((line) => line.includes('downstream provider'));
  assert.equal(providerEvents.filter((line) => line.includes('timeout')).length, 1);
  assert.match(providerEvents.find((line) => line.includes('timeout')) ?? '', /^2026-12-10T14:06:00Z .*downstream provider timeout isolated=true .*recovered=true/);
  assert.ok(providerEvents.some((line) =>
    line > '2026-12-10T14:06:00Z' && line < '2026-12-10T14:14:00Z' && line.includes('authorization succeeded'),
  ));

  const redisLog = contents('logs/redis.log');
  assert.match(redisLog, /^2026-12-10T14:05:00Z .*eviction burst namespace=session-preview/m);
  assert.match(redisLog, /^2026-12-10T14:06:00Z .*latency recovered namespace=session-preview/m);
  const redisMetrics = contents('metrics/redis-latency.csv');
  assert.deepEqual(redisMetrics.trimEnd().split('\n').slice(1).filter((row) => !row.endsWith(',0')), [
    '2026-12-10T14:05:00Z,38,1842',
  ]);
});

interface CheckoutTrace {
  readonly trace_id: string;
  readonly at: string;
  readonly status: number;
  readonly spans: readonly { service: string; duration_ms: number; error?: string }[];
}

test('sampled checkout traces link successful requests and failures across service logs', () => {
  const traces = contents('traces/checkout-traces.jsonl').trimEnd().split('\n')
    .map((row) => JSON.parse(row) as CheckoutTrace);
  assert.equal(new Set(traces.map(({ trace_id }) => trace_id)).size, traces.length);
  const firstFailure = traces.find(({ status }) => status >= 500);
  assert.equal(firstFailure?.trace_id, 'tr-inc-001');
  assert.equal(firstFailure?.at, '2026-12-10T14:07:00Z');
  assert.equal(firstFailure?.status, 502);
  assert.ok(traces.some(({ status, at }) => status === 200 && at < '2026-12-10T14:07:00Z'));
  assert.ok(traces.some(({ status, at }) => status === 200 && at >= '2026-12-10T14:14:00Z'));
  assert.ok(traces.some(({ status, at }) => status === 503 && at >= '2026-12-10T14:14:00Z'));

  for (const trace of traces) {
    assert.deepEqual(trace.spans.map(({ service }) => service), ['api-gateway', 'checkout-service', 'payments-service']);
    for (const span of trace.spans) {
      const logs = contents(`logs/${span.service}.log`).split('\n');
      const matchingLines = logs.filter((line) => line.endsWith(` trace_id=${trace.trace_id}`));
      assert.equal(matchingLines.length, 1, `${trace.trace_id} in ${span.service}`);
      const [line] = matchingLines;
      assert.ok(line);
      assert.ok(line.startsWith(`${trace.at} `));
      assert.ok(line.includes(` duration_ms=${span.duration_ms} `));
      if (span.service === 'api-gateway') assert.ok(line.includes(` status=${trace.status} `));
      if (span.service === 'payments-service') {
        const expectedError = trace.status === 502 ? 'connection checkout timeout'
          : trace.status === 503 ? 'settlement queue backpressure' : undefined;
        assert.equal(span.error, expectedError);
        if (trace.at >= '2026-12-10T14:14:00Z') assert.ok(line.includes(' lane=stable '));
      }
    }
  }
});

test('mitigation starts at 14:14 and pool pressure and checkout failures subside', () => {
  assert.match(contents('deploy/deploy-notes.md'), /14:14:00Z canary flag disabled/);
  assert.match(contents('runbooks/payments-rollback.md'), /active_connections falls below 120 and waiting_clients returns to zero/);
  const paymentsLog = contents('logs/payments-service.log');
  assert.match(paymentsLog, /^2026-12-10T14:14:00Z .*canary settlement flag disabled/m);
  assert.match(paymentsLog, /^2026-12-10T14:14:\d{2}Z .*worker drain started/m);
  const postgresMetrics = contents('metrics/postgres-connections.csv');
  assert.match(postgresMetrics, /^2026-12-10T14:14:00Z,172,200,9$/m);
  assert.match(postgresMetrics, /^2026-12-10T14:20:00Z,1[01]\d,200,0$/m);

  const errorRates = contents('metrics/checkout-errors.csv').trimEnd().split('\n')
    .filter((row) => row >= '2026-12-10T14:13:00Z' && row < '2026-12-10T14:21:00Z')
    .map((row) => Number(row.split(',')[1]));
  assert.equal(errorRates.length, 8);
  assert.ok(errorRates.every((rate, index) => index === 0 || rate < errorRates[index - 1]!));
});

test('writeIncidentCorpus writes deterministic publishable fixture files', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-corpus-'));
  try {
    const first = writeIncidentCorpus(root);
    assert.equal(first.length, 10);
    const totalBytes = first.reduce((total, file) => total + file.bytes, 0);
    assert.ok(totalBytes >= 35 * 1024 && totalBytes <= 90 * 1024);
    const paths = first.map(({ path }) => path);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')), paths);
    assert.equal(new Set(paths).size, paths.length);
    const writtenPaths = [...paths, 'manifest.json'];
    const bytesOnDisk = writtenPaths.map((path) => readFileSync(join(root, path)));
    for (const [index, { path, bytes }] of first.entries()) {
      const expected = Buffer.from(contents(path), 'utf8');
      assert.equal(bytes, expected.length);
      assert.deepEqual(bytesOnDisk[index], expected);
    }
    const second = writeIncidentCorpus(root);
    assert.deepEqual(second, first);
    assert.deepEqual(writtenPaths.map((path) => readFileSync(join(root, path))), bytesOnDisk);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('incidentEvidenceFile only returns exact synthetic fixture paths', () => {
  const file = incidentEvidenceFile('logs/payments-service.log');
  assert.ok(file !== undefined);
  assert.ok(file.content.includes('pg_pool_exhausted'));
  assert.equal(incidentEvidenceFile('../secrets.env'), undefined);
  assert.equal(incidentEvidenceFile('/etc/passwd'), undefined);
  assert.equal(incidentEvidenceFile('logs'), undefined);
  assert.equal(incidentEvidenceFile('logs/../logs/payments-service.log'), undefined);
  assert.equal(incidentEvidenceFile('manifest.json'), undefined);
});
