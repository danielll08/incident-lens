import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InvestigationRun } from '../src/shared/contract.js';
import { GeminiReconciler } from '../src/server/ai/gemini.js';
import { validateModelReport } from '../src/server/investigation/reconciler.js';

const validReport = {
  rootCause: 'A bad deploy enabled a settlement path that leaked Postgres connections and saturated the pool.',
  confidence: 91,
  summary: 'The evidence supports deploy to feature flag to connection leak to pool exhaustion to checkout failure.',
  timeline: [
    {
      at: '2026-12-10T13:58:11Z',
      title: 'Deploy activates the settlement path',
      detail: 'The canary enables the new settlement path.',
      citationIds: ['ev-1'],
    },
    {
      at: '2026-12-10T14:05:00Z',
      title: 'Pool exhausts',
      detail: 'Connection saturation follows the leak.',
      citationIds: ['ev-2'],
    },
  ],
  remediation: [
    { order: 2, title: 'Drain workers', detail: 'Release borrowed connections.' },
    { order: 1, title: 'Disable the flag', detail: 'Stop new leaked borrows.' },
  ],
  caveats: ['Synthetic fixture only.'],
  causalVerdict: {
    chainConfirmed: true,
    initiatingCause: 'payments_settlement_deploy',
    postgresPoolIsDownstreamMechanism: true,
    checkoutImpactConfirmed: true,
    firstAction: 'disable_or_rollback_settlement',
    redHerringsExcluded: ['cache_failure', 'provider_failure'],
  },
};

test('model report validation accepts grounded output and normalizes percent confidence/order', () => {
  const report = validateModelReport(validReport, new Set(['ev-1', 'ev-2']));
  assert.ok(report !== null);
  assert.equal(report.confidence, 0.91);
  assert.deepEqual(report.remediation.map((step) => step.order), [1, 2]);
});

test('model report validation rejects citation IDs outside the supplied evidence', () => {
  const invalid = structuredClone(validReport) as typeof validReport;
  invalid.timeline[0]!.citationIds = ['invented-citation'];
  assert.equal(validateModelReport(invalid, new Set(['ev-1', 'ev-2'])), null);
});

test('model report validation rejects underspecified causal claims', () => {
  assert.equal(validateModelReport({ ...validReport, rootCause: 'bad deploy' }, new Set(['ev-1', 'ev-2'])), null);
});


test('model report validation rejects missing structured causal verdicts and preserves valid enum values', () => {
  const validIds = new Set(['ev-1', 'ev-2']);
  const missing = structuredClone(validReport) as Record<string, unknown>;
  delete missing.causalVerdict;
  assert.equal(validateModelReport(missing, validIds), null);
  const contradictory = structuredClone(validReport) as typeof validReport;
  contradictory.causalVerdict.initiatingCause = 'database_saturation';
  const parsed = validateModelReport(contradictory, validIds);
  assert.ok(parsed !== null);
  assert.equal(parsed.causalVerdict?.initiatingCause, 'database_saturation');
});

test('Gemini reconciler sends structured-output request without putting the key in the URL', async () => {
  const run = {
    hypotheses: [
      {
        citations: [
          { id: 'ev-1', filePath: 'logs/a.log', line: 1, excerpt: 'deploy evidence', weight: 'decisive' },
          { id: 'ev-2', filePath: 'logs/b.log', line: 2, excerpt: 'pool evidence', weight: 'strong' },
        ],
      },
    ],
  } as unknown as InvestigationRun;
  const validIds = new Set(['ev-1', 'ev-2']);
  const direct = validateModelReport(validReport, validIds);
  assert.ok(direct !== null);
  let capturedUrl = '';
  let capturedInit: { headers?: Record<string, string>; body?: string } | undefined;
  const reconciler = new GeminiReconciler('test-only-not-real', 'gemini-test-model', async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(validReport) }],
              },
            },
          ],
        };
      },
    };
  });
  const report = await reconciler.reconcile(run);
  assert.ok(report !== null);
  assert.equal(report.confidence, 0.91);
  assert.equal(capturedUrl.includes('test-only-not-real'), false);
  assert.equal(capturedUrl.includes('gemini-test-model'), true);
  assert.equal(capturedInit?.headers?.['x-goog-api-key'], 'test-only-not-real');
  assert.equal(capturedInit?.body?.includes('"responseMimeType":"application/json"'), true);
  assert.equal(capturedInit?.body?.includes('ev-1'), true);
});
