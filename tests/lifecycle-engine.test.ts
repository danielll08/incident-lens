import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HypothesisId } from '../src/shared/contract.js';
import { writeIncidentCorpus } from '../src/server/evidence/corpus.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';
import type {
  EvidenceBundleSummary,
  EvidenceLifecycleStore,
  EvidenceUsageEvent,
  GrepMatch,
  GrepOptions,
  InvestigationArtifact,
  InvestigationDiffSummary,
  InvestigationLifecycleStart,
  LifecycleMetering,
} from '../src/server/evidence/store.js';
import { InvestigationService } from '../src/server/investigation/engine.js';

class FakeLifecycleStore implements EvidenceLifecycleStore {
  readonly mode = 'archil' as const;
  readonly artifacts: InvestigationArtifact[] = [];
  private readonly events: EvidenceUsageEvent[] = [];

  constructor(private readonly inner: MockEvidenceStore) {}

  private recordCheckpoint(metering: LifecycleMetering | undefined): void {
    if (metering?.checkpointOperationId === undefined) return;
    this.events.push({
      operation: 'checkpoint',
      meteringId: metering.checkpointOperationId,
      costUsd: 0.00005,
      at: new Date().toISOString(),
    });
  }

  prepareBundle(): Promise<EvidenceBundleSummary> {
    return this.inner.prepareBundle();
  }

  grep(options: GrepOptions): Promise<readonly GrepMatch[]> {
    return this.inner.grep(options);
  }

  beginInvestigation(runId: string, hypothesisIds: readonly HypothesisId[], metering?: LifecycleMetering): Promise<InvestigationLifecycleStart> {
    this.recordCheckpoint(metering);
    return Promise.resolve({
      checkpointName: `cp-base-${runId}`,
      branchNames: Object.fromEntries(hypothesisIds.map((id) => [id, `hyp-${id}-${runId}`])) as Record<HypothesisId, string>,
    });
  }

  finishInvestigation(runId: string, artifacts: readonly InvestigationArtifact[], metering?: LifecycleMetering): Promise<InvestigationDiffSummary> {
    this.recordCheckpoint(metering);
    this.artifacts.push(...artifacts);
    return Promise.resolve({
      checkpointName: `cp-final-${runId}`,
      entryCount: 1,
      paths: [`investigations/${runId}/final-report.json`],
      branchMirrorsWritten: 4,
    });
  }

  usageEvents(): readonly EvidenceUsageEvent[] {
    return [...this.events];
  }
}

test('lifecycle-capable stores turn checkpoint, branch, diff and cost rows into real operation rows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-lifecycle-'));
  try {
    writeIncidentCorpus(root);
    const store = new FakeLifecycleStore(new MockEvidenceStore(root));
    const service = new InvestigationService(store, 0);
    const run = await service.startAndWait('INC-4711');

    assert.equal(run.status, 'complete');
    assert.equal(store.artifacts.length, 5);
    assert.equal(store.artifacts.some((artifact) => artifact.hypothesisId === undefined), true);
    assert.equal(store.artifacts.filter((artifact) => artifact.hypothesisId !== undefined).length, 4);

    const checkpoints = run.operations.filter((operation) => operation.kind === 'checkpoint');
    const checkpoint = checkpoints[0];
    const finalCheckpoint = checkpoints[1];
    const branches = run.operations.filter((operation) => operation.kind === 'branch');
    const diff = run.operations.find((operation) => operation.kind === 'diff');
    assert.equal(checkpoints.length, 2);
    assert.equal(checkpoint?.status, 'complete');
    assert.equal(checkpoint?.estimatedCostUsd, 0.00005);
    assert.equal(finalCheckpoint?.status, 'complete');
    assert.equal(finalCheckpoint?.estimatedCostUsd, 0.00005);
    assert.ok(finalCheckpoint?.details?.includes('committed after artifact writes'));
    assert.equal(branches.length, 4);
    assert.equal(branches.every((operation) => operation.status === 'complete'), true);
    assert.equal(diff?.status, 'complete');
    assert.equal(diff?.estimatedCostUsd, 0);
    assert.ok(diff?.details?.includes('1 changed path'));
    assert.ok(diff?.details?.includes('Branch artifact mirrors written: 4/4'));
    assert.equal(run.operations.some((operation) => operation.status === 'simulated'), false);
    const estimatedCost = run.operations.reduce((total, operation) => total + operation.estimatedCostUsd, 0);
    assert.equal(estimatedCost > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class FailingLifecycleStore extends FakeLifecycleStore {
  override beginInvestigation(): Promise<InvestigationLifecycleStart> {
    return Promise.reject(new Error('checkpoint command unavailable in smoke environment'));
  }
}

test('non-billing lifecycle failure degrades to real search instead of failing the investigation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-lifecycle-failure-'));
  try {
    writeIncidentCorpus(root);
    const store = new FailingLifecycleStore(new MockEvidenceStore(root));
    const service = new InvestigationService(store, 0);
    const run = await service.startAndWait('INC-4711');

    assert.equal(run.status, 'complete');
    assert.equal(run.report?.rootCause.includes('SETTLEMENT_V2'), true);
    assert.equal(run.operations.filter((operation) => operation.kind === 'checkpoint').every((operation) => operation.status === 'failed'), true);
    assert.equal(run.operations.find((operation) => operation.kind === 'diff')?.status, 'failed');
    assert.equal(run.operations.filter((operation) => operation.kind === 'grep').every((operation) => operation.status === 'complete'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
