import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EvidenceCitation, HypothesisId, IncidentReport, InvestigationRun } from '../src/shared/contract.js';
import { writeIncidentCorpus } from '../src/server/evidence/corpus.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';
import { InvestigationService } from '../src/server/investigation/engine.js';

test('mock investigation converges on deploy-caused connection exhaustion with citations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-investigation-'));
  try {
    writeIncidentCorpus(root);
    const store = new MockEvidenceStore(root);
    const service = new InvestigationService(store, 0);
    const run = await service.startAndWait('INC-4711');

    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('SETTLEMENT_V2'));
    assert.ok(run.report.confidence >= 0.9);
    assert.equal(run.adapterMode, 'mock');

    const byId = new Map(run.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis]));
    const badDeploy = byId.get('bad-deploy' as HypothesisId);
    const database = byId.get('database-saturation' as HypothesisId);
    const cache = byId.get('cache-failure' as HypothesisId);
    const provider = byId.get('provider-failure' as HypothesisId);
    assert.ok(badDeploy !== undefined && database !== undefined && cache !== undefined && provider !== undefined);

    assert.equal(badDeploy.status, 'concluded');
    assert.equal(badDeploy.score > database.score, true);
    assert.equal(database.score > cache.score, true);
    assert.equal(provider.score < 0.3, true);
    assert.equal(badDeploy.citations.length >= 4, true);
    assert.equal(badDeploy.searchesTotal, 3);
    assert.equal(badDeploy.searchesCompleted, 3);
    assert.equal(database.searchesTotal, 5);
    assert.equal(database.searchesCompleted, 5);
    assert.equal(database.citations.length >= 3, true);
    assert.equal(cache.citations.length >= 2, true);

    const simulatedKinds = new Set(
      run.operations.filter((operation) => operation.status === 'simulated').map((operation) => operation.kind),
    );
    assert.equal(simulatedKinds.has('checkpoint'), true);
    assert.equal(simulatedKinds.has('branch'), true);
    assert.equal(simulatedKinds.has('diff'), true);
    assert.equal(run.operations.filter((operation) => operation.kind === 'grep').length >= 8, true);

    const citationIndex = new Map<string, EvidenceCitation>();
    for (const hypothesis of run.hypotheses) {
      for (const citation of hypothesis.citations) {
        citationIndex.set(citation.id, citation);
        assert.equal(citation.filePath.length > 0, true);
        assert.equal(citation.line > 0, true);
        assert.equal(citation.excerpt.length > 10, true);
      }
    }

    const leakEvent = run.report.timeline.find((event) => event.title.includes('skips connection release'));
    assert.ok(leakEvent !== undefined);
    assert.equal(
      leakEvent.citationIds.some((id) => citationIndex.get(id)?.excerpt.includes('connection_release=skipped')),
      true,
    );
    const checkoutEvent = run.report.timeline.find((event) => event.title.includes('Checkout 5xx'));
    assert.ok(checkoutEvent !== undefined);
    assert.equal(
      checkoutEvent.citationIds.some((id) => {
        const path = citationIndex.get(id)?.filePath ?? '';
        return path === 'logs/api-gateway.log' || path === 'logs/checkout-service.log';
      }),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


class FixtureBackedModelReconciler {
  async reconcile(run: InvestigationRun): Promise<IncidentReport> {
    const citations = run.hypotheses.flatMap((hypothesis) => hypothesis.citations);
    const citationFor = (term: string): string => citations.find((citation) => citation.excerpt.toLowerCase().includes(term.toLowerCase()))?.id ?? 'missing';
    return {
      rootCause: 'Model-selected root cause: a connection leak in the canary SETTLEMENT_V2 path introduced in payments-service v2.18.0 exhausted the Postgres pool.',
      confidence: 0.89,
      summary: 'The model reconciled the cited deploy, connection release, database pool and checkout timeout evidence into one causal chain.',
      timeline: [
        {
          at: '2026-12-10T13:58:11Z',
          title: 'Payments canary deploy activates settlement',
          detail: 'The deploy enables the triggering settlement path.',
          citationIds: [citationFor('deploy activation')],
        },
        {
          at: '2026-12-10T14:02:00Z',
          title: 'Settlement connection release is skipped',
          detail: 'The connection leak appears on the idempotent settlement path.',
          citationIds: [citationFor('connection_release=skipped')],
        },
        {
          at: '2026-12-10T14:05:00Z',
          title: 'Postgres pool exhaustion begins',
          detail: 'The database pool saturates after borrowed connections accumulate.',
          citationIds: [citationFor('pg_pool_exhausted')],
        },
        {
          at: '2026-12-10T14:07:00Z',
          title: 'Checkout 5xx impact becomes visible',
          detail: 'Gateway timeouts become checkout 5xx responses.',
          citationIds: [citationFor('status=502')],
        },
      ],
      remediation: [
        { order: 1, title: 'Rollback the canary', detail: 'Stop the triggering settlement path.' },
        { order: 2, title: 'Verify the pool', detail: 'Confirm connections recover before reopening traffic.' },
      ],
      caveats: ['Model caveat retained for reviewer visibility.'],
      causalVerdict: {
        chainConfirmed: true,
        initiatingCause: 'payments_settlement_deploy',
        postgresPoolIsDownstreamMechanism: true,
        checkoutImpactConfirmed: true,
        firstAction: 'disable_or_rollback_settlement',
        redHerringsExcluded: ['cache_failure', 'provider_failure'],
      },
    };
  }
}

test('structured causal verdict disagreement falls back even when citations are valid', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-verdict-mismatch-'));
  try {
    writeIncidentCorpus(root);
    const seedService = new InvestigationService(new MockEvidenceStore(root), 0);
    const seeded = await seedService.startAndWait('INC-4711');
    const valid = await new FixtureBackedModelReconciler().reconcile(seeded);
    const mismatched: IncidentReport = {
      ...structuredClone(valid),
      causalVerdict: {
        chainConfirmed: true,
        initiatingCause: 'database_saturation',
        postgresPoolIsDownstreamMechanism: true,
        checkoutImpactConfirmed: true,
        firstAction: 'disable_or_rollback_settlement',
        redHerringsExcluded: ['cache_failure', 'provider_failure'],
      },
    };
    const mismatchedReconciler = {
      async reconcile(): Promise<IncidentReport | null> {
        return mismatched;
      },
    };
    writeIncidentCorpus(root);
    const service = new InvestigationService(new MockEvidenceStore(root), 0, mismatchedReconciler);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('Gemini structured causal verdict')), false);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
    assert.match(run.operations.find((operation) => operation.kind === 'synthesize')?.details ?? '', /deterministic fallback/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('grounded Gemini output enables the validation badge while deterministic rules render the report', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-reconciliation-'));
  try {
    writeIncidentCorpus(root);
    const service = new InvestigationService(new MockEvidenceStore(root), 0, new FixtureBackedModelReconciler());
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('payments-service v2.18.0 enabled SETTLEMENT_V2'));
    assert.notEqual(run.report.confidence, 0.89);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('Gemini structured causal verdict')), true);
    assert.equal(run.report.caveats.includes('Model caveat retained for reviewer visibility.'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('model output with an unsupported or non-chronological event time falls back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-time-mismatch-'));
  try {
    writeIncidentCorpus(root);
    const unsupportedTimeReconciler = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
        const report = await new FixtureBackedModelReconciler().reconcile(run);
        return {
          ...report,
          timeline: report.timeline.map((event, index) => index === 1 ? { ...event, at: '2026-12-10T14:03:00Z' } : event),
        };
      },
    };
    const service = new InvestigationService(new MockEvidenceStore(root), 0, unsupportedTimeReconciler);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('payments-service v2.18.0 enabled SETTLEMENT_V2'));
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('invalid or failed model reconciliation falls back to deterministic evidence rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-fallback-'));
  try {
    writeIncidentCorpus(root);
    const failingReconciler = {
      async reconcile(): Promise<IncidentReport | null> {
        throw new Error('model unavailable');
      },
    };
    const service = new InvestigationService(new MockEvidenceStore(root), 0, failingReconciler);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('SETTLEMENT_V2'));
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('adversarial causal attribution and negated remediation fall back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-adversarial-model-'));
  try {
    writeIncidentCorpus(root);
    const mutations: Array<(report: IncidentReport) => IncidentReport> = [
      (report) => ({
        ...report,
        rootCause: 'Redis cache eviction was the true initiating cause, even though the payments-service canary SETTLEMENT_V2 connection leak exhausted the Postgres pool and caused checkout 5xx.',
      }),
      (report) => ({
        ...report,
        remediation: [
          { order: 1, title: 'Do not rollback the canary', detail: 'Keep the payments-service settlement flag running while observing.' },
          { order: 2, title: 'Verify the pool', detail: 'Confirm connections recover before reopening traffic.' },
        ],
      }),
    ];
    for (const mutate of mutations) {
      const adversarialReconciler = {
        async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
          return mutate(await new FixtureBackedModelReconciler().reconcile(run));
        },
      };
      const service = new InvestigationService(new MockEvidenceStore(root), 0, adversarialReconciler);
      const run = await service.startAndWait('INC-4711');
      assert.equal(run.status, 'complete');
      assert.ok(run.report !== undefined);
      assert.ok(run.report.rootCause.includes('payments-service v2.18.0 enabled SETTLEMENT_V2'));
      assert.equal(run.report.remediation[0]?.title, 'Disable SETTLEMENT_V2 or roll back payments-service');
      assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true, 'adversarial output must not earn the Gemini validation badge');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('semantically mismatched model output falls back instead of overriding the evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-mismatch-'));
  try {
    writeIncidentCorpus(root);
    const mismatchedReconciler = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
        const citationIds = run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => citation.id));
        return {
          rootCause: 'A Redis cache eviction burst independently caused the checkout failure through cache misses alone.',
          confidence: 0.82,
          summary: 'The model incorrectly chooses cache failure as the whole causal story.',
          timeline: [
            {
              at: '2026-12-10T14:04:00Z',
              title: 'Cache anomaly',
              detail: 'A cache anomaly is visible but does not explain the causal chain.',
              citationIds: [citationIds[0] ?? 'missing'],
            },
            {
              at: '2026-12-10T14:07:00Z',
              title: 'Checkout impact',
              detail: 'Checkout impact follows.',
              citationIds: [citationIds[1] ?? citationIds[0] ?? 'missing'],
            },
          ],
          remediation: [
            { order: 1, title: 'Flush cache', detail: 'Incorrect remediation for test purposes.' },
            { order: 2, title: 'Verify cache', detail: 'Incorrect follow-up for test purposes.' },
          ],
          caveats: ['Mismatch fixture.'],
        };
      },
    };
    const service = new InvestigationService(new MockEvidenceStore(root), 0, mismatchedReconciler);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('SETTLEMENT_V2'));
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('model output with causal language but unrelated citations falls back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-model-unrelated-citations-'));
  try {
    writeIncidentCorpus(root);
    const unrelatedCitationReconciler = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
        const redisCitation = run.hypotheses
          .find((hypothesis) => hypothesis.id === 'cache-failure')
          ?.citations[0]?.id ?? 'missing';
        return {
          rootCause: 'The payments canary settlement path leaked database connections and saturated Postgres.',
          confidence: 0.88,
          summary: 'The language is causal, but the cited lines do not support the claimed chain.',
          timeline: [
            {
              at: '2026-12-10T13:58:11Z',
              title: 'Deploy activates settlement',
              detail: 'The deploy enables the settlement path.',
              citationIds: [redisCitation],
            },
            {
              at: '2026-12-10T14:02:00Z',
              title: 'Connection leak begins',
              detail: 'The settlement path leaks a connection.',
              citationIds: [redisCitation],
            },
            {
              at: '2026-12-10T14:05:00Z',
              title: 'Postgres pool exhausts',
              detail: 'The pool reaches saturation.',
              citationIds: [redisCitation],
            },
            {
              at: '2026-12-10T14:07:00Z',
              title: 'Checkout 5xx begins',
              detail: 'Checkout impact follows.',
              citationIds: [redisCitation],
            },
          ],
          remediation: [
            { order: 1, title: 'Rollback the canary', detail: 'Stop the settlement path.' },
            { order: 2, title: 'Verify recovery', detail: 'Confirm connections recover.' },
          ],
          caveats: ['Unrelated citation fixture.'],
        };
      },
    };
    const service = new InvestigationService(new MockEvidenceStore(root), 0, unrelatedCitationReconciler);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('SETTLEMENT_V2'));
    assert.ok(!run.report.rootCause.startsWith('The payments canary settlement path leaked database connections and saturated Postgres.'));
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('a failed hypothesis degrades independently while the remaining agents still converge', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-degraded-hypothesis-'));
  try {
    writeIncidentCorpus(root);
    class RedisFailingStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        if (options.directory === 'logs/redis.log' && options.pattern.includes('cache eviction burst')) throw new Error('fixture grep backend unavailable');
        return super.grep(options);
      }
    }
    const service = new InvestigationService(new RedisFailingStore(root), 0);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    const cache = run.hypotheses.find((hypothesis) => hypothesis.id === 'cache-failure');
    const badDeploy = run.hypotheses.find((hypothesis) => hypothesis.id === 'bad-deploy');
    assert.ok(cache !== undefined && badDeploy !== undefined);
    assert.equal(cache.status, 'failed');
    assert.ok(cache.summary.includes('degraded'));
    assert.equal(badDeploy.status, 'concluded');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('SETTLEMENT_V2'));
    assert.ok(run.report.summary.includes('Alternative-hypothesis exclusions are limited'));
    assert.equal(run.report.summary.includes('Redis and provider anomalies are isolated red herrings'), false);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('degraded during search')), true);
    assert.equal(run.operations.some((operation) => operation.status === 'failed' && operation.kind === 'grep'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('investigation fails before reconciliation when every hypothesis search fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-all-search-failures-'));
  try {
    writeIncidentCorpus(root);
    class AllFailingStore extends MockEvidenceStore {
      override async grep(): Promise<never> {
        throw new Error('fixture backend unavailable');
      }
    }
    const service = new InvestigationService(new AllFailingStore(root), 0);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'failed');
    assert.ok(run.error?.includes('insufficient-evidence'));
    assert.equal(run.report, undefined);
    assert.equal(run.hypotheses.every((hypothesis) => hypothesis.status === 'failed'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('budget failures propagate instead of being downgraded to partial evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-budget-failure-'));
  try {
    writeIncidentCorpus(root);
    class BudgetFailingStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        if (options.directory === 'deploy') throw new Error('archil-tool-call-budget-exceeded');
        return super.grep(options);
      }
    }
    const service = new InvestigationService(new BudgetFailingStore(root), 0);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'failed');
    assert.ok(run.error?.includes('budget-exceeded'));
    assert.equal(run.report, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing checkout-impact evidence stops the report from claiming user-visible causation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-missing-impact-'));
  try {
    writeIncidentCorpus(root);
    class NoCheckoutImpactStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        if (
          (options.directory === 'logs/api-gateway.log' && options.pattern.includes('status=502')) ||
          (options.directory === 'logs/checkout-service.log' && options.pattern.includes('dependency=payments-service'))
        ) return [];
        return super.grep(options);
      }
    }
    const service = new InvestigationService(new NoCheckoutImpactStore(root), 0);
    const run = await service.startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.rootCause.includes('causing checkout 5xx responses'), false);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.confidence <= 0.74, true);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
