import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IncidentReport, InvestigationRun } from '../src/shared/contract.js';
import { writeIncidentCorpus } from '../src/server/evidence/corpus.js';
import { writeIncident5300Corpus } from '../src/server/evidence/corpusInc5300.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';
import { InvestigationService } from '../src/server/investigation/engine.js';

function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function rewriteLines(root: string, path: string, rewrite: (line: string) => string): void {
  const absolute = join(root, path);
  writeFileSync(absolute, `${readFileSync(absolute, 'utf8').split('\n').map(rewrite).join('\n')}`);
}

function citationIndex(run: InvestigationRun): Map<string, string> {
  return new Map(run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => [citation.id, citation.excerpt] as const)));
}

test('one generalized engine distinguishes the inverted INC-4711 and INC-5300 causal chains', async () => {
  const root4711 = tempRoot('incident-lens-general-4711-');
  const root5300 = tempRoot('incident-lens-general-5300-');
  try {
    writeIncidentCorpus(root4711);
    writeIncident5300Corpus(root5300);
    const run4711 = await new InvestigationService(new MockEvidenceStore(root4711), 0).startAndWait('INC-4711');
    const run5300 = await new InvestigationService(new MockEvidenceStore(root5300), 0).startAndWait('INC-5300');

    assert.equal(run4711.status, 'complete');
    assert.equal(run5300.status, 'complete');
    assert.ok(run4711.report !== undefined && run5300.report !== undefined);

    assert.ok(run4711.report.rootCause.includes('payments-service v2.18.0 enabled SETTLEMENT_V2'));
    assert.ok(run4711.report.rootCause.includes('causing checkout 5xx responses'));
    assert.equal(run4711.report.remediation[0]?.title, 'Disable SETTLEMENT_V2 or roll back payments-service');
    assert.ok(run4711.report.confidence >= 0.9);

    assert.ok(run5300.report.rootCause.includes('recommendations prefetch'));
    assert.ok(run5300.report.rootCause.includes('Redis'));
    assert.ok(run5300.report.rootCause.includes('checkout-session'));
    assert.ok(run5300.report.rootCause.includes('failed closed'));
    assert.equal(run5300.report.rootCause.includes('SETTLEMENT_V2'), false);
    assert.ok((run5300.report.remediation[0]?.title ?? '').includes('Pause the recommendations prefetch'));
    assert.ok((run5300.report.remediation[0]?.title ?? '').includes('Redis'));
    assert.ok(run5300.report.confidence >= 0.85);

    const scores4711 = Object.fromEntries(run4711.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis.score]));
    const scores5300 = Object.fromEntries(run5300.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis.score]));
    assert.ok(scores4711['bad-deploy']! > scores4711['database-saturation']!);
    assert.ok(scores4711['cache-failure']! < 0.2);
    assert.ok(scores5300['cache-failure']! > 0.75);
    assert.ok(scores5300['bad-deploy']! <= 0.05);
    assert.ok(scores5300['provider-failure']! < 0.2);

    const badDeploy5300 = run5300.hypotheses.find((hypothesis) => hypothesis.id === 'bad-deploy');
    assert.ok(badDeploy5300 !== undefined);
    assert.ok(badDeploy5300.summary.includes('exculpatory'));
    assert.ok(badDeploy5300.citations.some((citation) => citation.excerpt.includes('SETTLEMENT_V2=false')));

    const citations5300 = citationIndex(run5300);
    const evictionEvent = run5300.report.timeline.find((event) => event.title.includes('Redis evicts'));
    const impactEvent = run5300.report.timeline.find((event) => event.title.includes('Checkout 5xx'));
    assert.ok(evictionEvent !== undefined && impactEvent !== undefined);
    assert.ok(evictionEvent.citationIds.some((id) => citations5300.get(id)?.includes('namespace=checkout-session')));
    assert.ok(impactEvent.citationIds.some((id) => {
      const excerpt = citations5300.get(id) ?? '';
      return excerpt.includes('cache_state_unavailable') || excerpt.includes('session_state_unavailable');
    }));
    const times = run5300.report.timeline.map((event) => Date.parse(event.at));
    assert.deepEqual(times, [...times].sort((left, right) => left - right));
  } finally {
    rmSync(root4711, { recursive: true, force: true });
    rmSync(root5300, { recursive: true, force: true });
  }
});

test('cache impact before eviction does not satisfy the cache causal chain', async () => {
  const root = tempRoot('incident-lens-temporal-inversion-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/, '2026-12-10T15:32:50Z')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/, '2026-12-10T15:32:50Z')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
    assert.ok(run.report.confidence <= 0.74);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a one- or two-minute checkout-key eviction burst is not treated as sustained cache causation', async () => {
  const root = tempRoot('incident-lens-sustained-eviction-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) => {
      if (!line.includes('cache eviction burst namespace=checkout-session')) return line;
      const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.exec(line)?.[0];
      if (timestamp === undefined || timestamp >= '2026-12-10T15:35:00Z') {
        return line
          .replace('namespace=checkout-session', 'namespace=recommendations-overflow')
          .replace('key_pattern=checkout:session:*', 'key_pattern=recommendations:*');
      }
      return line;
    });
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.rootCause.includes('sustained maxmemory eviction'), false);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
    assert.ok(run.report.confidence < 0.7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing mechanism evidence produces conservative fallback instead of a hardcoded deploy answer', async () => {
  const root = tempRoot('incident-lens-conservative-fallback-');
  try {
    writeIncidentCorpus(root);
    class NoRuntimeMechanismStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        if (options.directory === 'logs/payments-service.log' && options.pattern.includes('connection_release=')) return [];
        return super.grep(options);
      }
    }
    const run = await new InvestigationService(new NoRuntimeMechanismStore(root), 0).startAndWait('INC-4711');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not prove the full causal chain') || run.report.rootCause.includes('Inconclusive'));
    assert.equal(run.report.rootCause.includes('exhausting the pool and causing checkout 5xx responses'), false);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class CacheFixtureBackedModelReconciler {
  async reconcile(run: InvestigationRun): Promise<IncidentReport> {
    const citations = run.hypotheses.flatMap((hypothesis) => hypothesis.citations);
    const citationFor = (term: string): string => citations.find((citation) => citation.excerpt.toLowerCase().includes(term.toLowerCase()))?.id ?? 'missing';
    return {
      rootCause: 'Model-selected root cause: sustained Redis cache eviction removed checkout session state after prefetch pressure filled the shared cache.',
      confidence: 0.87,
      summary: 'The model reconciled cache pressure, sustained checkout-session eviction, hit-rate collapse and fail-closed checkout evidence into one causal chain.',
      timeline: [
        {
          at: '2026-12-10T15:31:15Z',
          title: 'Prefetch pressure begins',
          detail: 'The recommendations prefetch starts before cache pressure.',
          citationIds: [citationFor('recommendations prefetch started')],
        },
        {
          at: '2026-12-10T15:33:05Z',
          title: 'Checkout-session eviction begins',
          detail: 'Redis begins evicting live checkout-session keys.',
          citationIds: [citationFor('namespace=checkout-session')],
        },
        {
          at: '2026-12-10T15:37:00Z',
          title: 'Checkout fails closed',
          detail: 'Cache session state loss becomes user-visible checkout failure.',
          citationIds: [citationFor('cache_state_unavailable'), citationFor('session_state_unavailable')].filter((id) => id !== 'missing'),
        },
      ],
      remediation: [
        { order: 1, title: 'Pause prefetch and protect the cache namespace', detail: 'Stop memory pressure before reopening traffic.' },
        { order: 2, title: 'Verify cache recovery', detail: 'Confirm evictions stop and hit rate recovers.' },
      ],
      caveats: ['Model caveat retained for reviewer visibility.'],
      causalVerdict: {
        chainConfirmed: true,
        initiatingCause: 'cache_failure',
        postgresPoolIsDownstreamMechanism: false,
        checkoutImpactConfirmed: true,
        firstAction: 'pause_or_protect_cache',
        redHerringsExcluded: ['bad_deploy', 'provider_failure'],
      },
    };
  }
}

test('grounded cache-chain model output earns validation without hardcoding the INC-4711 answer', async () => {
  const root = tempRoot('incident-lens-cache-model-valid-');
  try {
    writeIncident5300Corpus(root);
    const service = new InvestigationService(new MockEvidenceStore(root), 0, new CacheFixtureBackedModelReconciler());
    const run = await service.startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('recommendations prefetch'));
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('Gemini structured causal verdict')), true);
    assert.equal(run.report.caveats.includes('Model caveat retained for reviewer visibility.'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a model that wrongly blames the innocent INC-5300 deploy falls back', async () => {
  const root = tempRoot('incident-lens-cache-model-adversarial-');
  try {
    writeIncident5300Corpus(root);
    const adversarial = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
        const report = await new CacheFixtureBackedModelReconciler().reconcile(run);
        return {
          ...report,
          rootCause: 'The payments-service deployment was the true initiating cause even though the cache evidence looked stronger.',
          causalVerdict: {
            chainConfirmed: true,
            initiatingCause: 'payments_settlement_deploy',
            postgresPoolIsDownstreamMechanism: true,
            checkoutImpactConfirmed: true,
            firstAction: 'disable_or_rollback_settlement',
            redHerringsExcluded: ['cache_failure', 'provider_failure'],
          },
        };
      },
    };
    const service = new InvestigationService(new MockEvidenceStore(root), 0, adversarial);
    const run = await service.startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('recommendations prefetch'));
    assert.equal(run.report.remediation[0]?.title.includes('Pause the recommendations prefetch'), true);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('a dry-run prefetch on dedicated test Redis is not attributed to the shared production cache', async () => {
  const root = tempRoot('incident-lens-dry-run-prefetch-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) =>
      line.includes('recommendations prefetch started')
        ? `${line} dry_run=true target=dedicated-test-redis`
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
    assert.equal(run.report.rootCause.includes('sustained maxmemory eviction'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-unavailable wording on successful status=200 responses is not user-impact proof', async () => {
  const root = tempRoot('incident-lens-success-cache-impact-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace('status=502', 'status=204')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line
          .replace('error=session_state_unavailable', 'error=none detail=session_state_unavailable')
          .replace('fail_closed=true', 'fail_closed=false')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('three disjoint eviction minutes are not evidence of a sustained eviction window', async () => {
  const root = tempRoot('incident-lens-disjoint-eviction-');
  try {
    writeIncident5300Corpus(root);
    const keep = new Set(['2026-12-10T15:33:05Z', '2026-12-10T15:36:10Z', '2026-12-10T15:40:10Z']);
    rewriteLines(root, 'logs/redis.log', (line) => {
      if (!line.includes('cache eviction burst namespace=checkout-session')) return line;
      const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.exec(line)?.[0];
      if (timestamp !== undefined && keep.has(timestamp)) return line;
      return line
        .replace('namespace=checkout-session', 'namespace=recommendations-overflow')
        .replace('key_pattern=checkout:session:*', 'key_pattern=recommendations:*');
    });
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
    assert.equal(run.report.rootCause.includes('sustained maxmemory eviction'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('untimed prefetch evidence cannot join a required causal stage', async () => {
  const root = tempRoot('incident-lens-untimed-pressure-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) =>
      line.includes('recommendations prefetch started')
        ? line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/, 'time_unknown')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
    assert.equal(run.report.rootCause.includes('sustained maxmemory eviction'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recovery before mitigation is not rendered as evidence that mitigation worked', async () => {
  const root = tempRoot('incident-lens-inverted-recovery-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) =>
      line.includes('cache latency recovered')
        ? line.replace('2026-12-10T15:47:00Z', '2026-12-10T15:43:50Z')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('hit rate recovered')
        ? line.replace('2026-12-10T15:47:00Z', '2026-12-10T15:43:50Z')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('recommendations prefetch'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Cache hit rate recovers')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the cache summary does not invent deploy exculpation when deploy evidence is absent', async () => {
  const root = tempRoot('incident-lens-no-deploy-evidence-');
  try {
    writeIncident5300Corpus(root);
    class NoDeployEvidenceStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        if (options.directory === 'deploy' && options.pattern.includes('canary rollout')) return [];
        if (options.directory === 'logs/payments-service.log' && options.pattern.includes('deploy activation')) return [];
        if (options.directory === 'runbooks' && options.pattern.includes('rollback')) return [];
        return super.grep(options);
      }
    }
    const run = await new InvestigationService(new NoDeployEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('recommendations prefetch'));
    assert.equal(run.report.summary.includes('settlement flag remained disabled'), false);
    assert.equal(run.report.summary.includes('canary health stayed clean'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('structured verdicts cannot whitewash unrelated actions, self-exclusion, or opposite prose', async () => {
  const root = tempRoot('incident-lens-model-integrity-');
  try {
    writeIncident5300Corpus(root);
    const mutations: readonly (readonly [string, (report: IncidentReport) => IncidentReport])[] = [
      ['unrelated first action', (report) => ({
        ...report,
        remediation: [
          { order: 1, title: 'Pause database backups', detail: 'Pause unrelated backup jobs before touching the cache.' },
          ...report.remediation.slice(1),
        ],
      })],
      ['self-excluding verdict', (report) => ({
        ...report,
        causalVerdict: {
          ...report.causalVerdict!,
          redHerringsExcluded: [...report.causalVerdict!.redHerringsExcluded, 'cache_failure'],
        },
      })],
      ['opposite prose', (report) => ({
        ...report,
        rootCause: 'Cache was not the root cause; the payments deployment was the true initiating cause even though cache evidence looked stronger.',
      })],
    ];
    for (const [name, mutate] of mutations) {
      const reconciler = {
        async reconcile(run: InvestigationRun): Promise<IncidentReport> {
          return mutate(await new CacheFixtureBackedModelReconciler().reconcile(run));
        },
      };
      const run = await new InvestigationService(new MockEvidenceStore(root), 0, reconciler).startAndWait('INC-5300');
      assert.equal(run.status, 'complete', name);
      assert.ok(run.report !== undefined, name);
      assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true, name);
      assert.ok(run.report.rootCause.includes('recommendations prefetch'), name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('a qualifying eviction window later than user impact cannot borrow an earlier isolated eviction', async () => {
  const root = tempRoot('incident-lens-late-sustained-window-');
  try {
    writeIncident5300Corpus(root);
    let firstEviction = true;
    rewriteLines(root, 'logs/redis.log', (line) => {
      if (!line.includes('cache eviction burst namespace=checkout-session')) return line;
      if (firstEviction) {
        firstEviction = false;
        return line;
      }
      return line.replace('2026-12-10T15:', '2026-12-10T16:');
    });
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(
      run.report.rootCause.includes('Inconclusive') || run.report.rootCause.includes('does not independently prove the user-visible checkout impact'),
    );
    assert.equal(run.report.rootCause.includes('sustained maxmemory eviction'), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
    assert.ok(run.report.confidence <= 0.74);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache recovery is not rendered when mitigation evidence is missing', async () => {
  const root = tempRoot('incident-lens-missing-mitigation-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) =>
      line.includes('recommendations prefetch paused')
        ? line.replace('recommendations prefetch paused', 'recommendations prefetch note')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('pause-recommendations-prefetch')
        ? line.replace('pause-recommendations-prefetch', 'observe-recommendations-prefetch')
        : line,
    );
    rewriteLines(root, 'deploy/deploy-notes.md', (line) =>
      line.includes('recommendations prefetch paused')
        ? line.replace('recommendations prefetch paused', 'recommendations prefetch observed')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('recommendations prefetch'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Cache hit rate recovers')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rollback-only evidence does not become disabled-flag or clean-canary proof', async () => {
  const root = tempRoot('incident-lens-rollback-only-');
  try {
    writeIncident5300Corpus(root);
    class RollbackOnlyDeployStore extends MockEvidenceStore {
      override async grep(options: Parameters<MockEvidenceStore['grep']>[0]) {
        const matches = await super.grep(options);
        if (options.directory === 'deploy' || options.directory === 'logs/payments-service.log') {
          return matches.filter((match) => !match.text.includes('SETTLEMENT_V2=false') && !match.text.includes('canary health review'));
        }
        return matches;
      }
    }
    const run = await new InvestigationService(new RollbackOnlyDeployStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.summary.includes('settlement flag remained disabled'), false);
    assert.equal(run.report.summary.includes('canary health stayed clean'), false);
    assert.equal(run.report.summary.toLowerCase().includes('rollback is contraindicated, but that evidence alone does not prove'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an active provider outage is not silently excluded merely because the cache chain is stronger', async () => {
  const root = tempRoot('incident-lens-provider-not-excluded-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'deploy/deploy-notes.md', (line) =>
      line.includes('provider status page checked manually')
        ? `${line}\n- 15:38:30Z provider status page updated: Stripe outage active for authorization traffic.`
        : line,
    );
    const service = new InvestigationService(new MockEvidenceStore(root), 0, new CacheFixtureBackedModelReconciler());
    const run = await service.startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
    assert.equal(run.report.summary.includes('provider evidence is isolated or negative'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('duplicate-padded red-herring lists do not satisfy exact exclusion validation', async () => {
  const root = tempRoot('incident-lens-duplicate-exclusions-');
  try {
    writeIncident5300Corpus(root);
    const reconciler = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport> {
        const report = await new CacheFixtureBackedModelReconciler().reconcile(run);
        return {
          ...report,
          causalVerdict: {
            ...report.causalVerdict!,
            redHerringsExcluded: ['bad_deploy', 'bad_deploy'],
          },
        };
      },
    };
    const run = await new InvestigationService(new MockEvidenceStore(root), 0, reconciler).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('did-not-cause prose is rejected even when the structured verdict agrees', async () => {
  const root = tempRoot('incident-lens-did-not-cause-prose-');
  try {
    writeIncident5300Corpus(root);
    const reconciler = {
      async reconcile(run: InvestigationRun): Promise<IncidentReport> {
        const report = await new CacheFixtureBackedModelReconciler().reconcile(run);
        return {
          ...report,
          rootCause: 'Sustained Redis eviction did not cause checkout failure in this bundle.',
        };
      },
    };
    const run = await new InvestigationService(new MockEvidenceStore(root), 0, reconciler).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('a linked prefetch job explicitly excluded from shared Redis cannot trigger shared-cache causation', async () => {
  const root = tempRoot('incident-lens-shared-negated-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'deploy/deploy-notes.md', (line) =>
      line.includes('writes large recommendation blobs into the shared Redis instance')
        ? line.replace('writes large recommendation blobs into the shared Redis instance', 'does not write large recommendation blobs into the shared Redis instance')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.remediation[0]?.title, 'Preserve the evidence bundle');
    assert.equal(run.report.rootCause.includes('shared Redis instance'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('explicit checkout 404 responses are not counted as checkout 5xx cache impact', async () => {
  const root = tempRoot('incident-lens-explicit-404-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace('status=502', 'status=404')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace('ERROR checkout orchestration failed', 'ERROR checkout orchestration failed status=404')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('negated mitigation and recovery lines are not rendered as affirmative operational facts', async () => {
  const root = tempRoot('incident-lens-negated-ops-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) => {
      if (line.includes('recommendations prefetch paused')) return line.replace('recommendations prefetch paused', 'recommendations prefetch paused=false');
      if (line.includes('cache latency recovered')) return `no ${line}`;
      return line;
    });
    rewriteLines(root, 'logs/checkout-service.log', (line) => {
      if (line.includes('pause-recommendations-prefetch')) return line.replace('action=pause-recommendations-prefetch', 'action=pause-recommendations-prefetch paused=false');
      if (line.includes('hit rate recovered')) return `no ${line}`;
      return line;
    });
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Prefetch pause begins mitigation')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Cache hit rate recovers')), false);
    const mitigationCitations = run.hypotheses
      .find((hypothesis) => hypothesis.id === 'cache-failure')
      ?.citations.filter((citation) => citation.excerpt.includes('paused=false') || citation.excerpt.startsWith('no 2026')) ?? [];
    assert.equal(mitigationCitations.some((citation) => citation.note.includes('supports pausing prefetch')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('internal fail-closed evidence without public gateway 5xx is not promoted to public impact', async () => {
  const root = tempRoot('incident-lens-missing-gateway-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace('upstream_error=cache_state_unavailable', 'upstream_error=none')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout fails closed on session state')), true);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('optional mitigation and recovery five days later are not joined into the incident episode', async () => {
  const root = tempRoot('incident-lens-five-day-ops-');
  try {
    writeIncident5300Corpus(root);
    for (const filePath of ['logs/redis.log', 'logs/checkout-service.log', 'deploy/deploy-notes.md']) {
      rewriteLines(root, filePath, (line) =>
        line.includes('prefetch paused') || line.includes('pause-recommendations-prefetch') || line.includes('hit rate recovered') || line.includes('cache latency recovered') || line.includes('checkout-session namespace protected')
          ? line.replace('2026-12-10', '2026-12-15')
          : line,
      );
    }
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Prefetch pause begins mitigation')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Cache hit rate recovers')), false);
    assert.ok(run.report.confidence < 0.93);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('an internal operation status 502 without a checkout route is not public impact', async () => {
  const root = tempRoot('incident-lens-internal-502-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace('upstream_error=cache_state_unavailable', 'upstream_error=none')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace('ERROR checkout orchestration failed', 'ERROR checkout orchestration internal operation status=502')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout fails closed on session state')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('retry-scheduled cache errors without fail_closed do not justify fail-closed wording', async () => {
  const root = tempRoot('incident-lens-retry-no-failclosed-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace('fail_closed=true', 'fail_closed=false retry_scheduled=true')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.rootCause.includes('checkout-service failed closed'), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout fails closed on session state')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('internal fail-closed evidence five days late is not used as episode corroboration', async () => {
  const root = tempRoot('incident-lens-internal-five-days-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace('2026-12-10', '2026-12-15')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.rootCause.includes('checkout-service failed closed'), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout fails closed on session state')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('an internal session GET status 502 retaining a parent checkout route is not public impact', async () => {
  const root = tempRoot('incident-lens-parent-route-502-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/api-gateway.log', (line) =>
      line.includes('cache_state_unavailable')
        ? line.replace('upstream_error=cache_state_unavailable', 'upstream_error=none')
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('session_state_unavailable')
        ? line.replace('ERROR checkout orchestration failed', 'ERROR internal session GET status=502 route=/api/checkout parent_request=true')
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.ok(run.report.rootCause.includes('does not independently prove the user-visible checkout impact'));
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout 5xx')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Checkout fails closed on session state')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dry-run mitigation and recovery operations are not joined into the production episode', async () => {
  const root = tempRoot('incident-lens-dry-run-ops-');
  try {
    writeIncident5300Corpus(root);
    rewriteLines(root, 'logs/redis.log', (line) =>
      line.includes('recommendations prefetch paused') || line.includes('cache latency recovered')
        ? `${line} dry_run=true`
        : line,
    );
    rewriteLines(root, 'logs/checkout-service.log', (line) =>
      line.includes('pause-recommendations-prefetch') || line.includes('hit rate recovered')
        ? `${line} dry_run=true`
        : line,
    );
    const run = await new InvestigationService(new MockEvidenceStore(root), 0).startAndWait('INC-5300');
    assert.equal(run.status, 'complete');
    assert.ok(run.report !== undefined);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Prefetch pause begins mitigation')), false);
    assert.equal(run.report.timeline.some((event) => event.title.includes('Cache hit rate recovers')), false);
    assert.ok(run.report.confidence < 0.93);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
