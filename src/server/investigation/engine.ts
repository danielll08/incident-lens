import { randomUUID } from 'node:crypto';
import type {
  AdapterMode,
  EvidenceCitation,
  HypothesisId,
  HypothesisResult,
  IncidentReport,
  InvestigationRun,
  OperationKind,
  OperationLogEntry,
  RedHerringHypothesis,
} from '../../shared/contract.js';
import { HYPOTHESES, hypothesisById } from '../../shared/contract.js';
import type { EvidenceStore, GrepMatch, InvestigationArtifact } from '../evidence/store.js';
import { isEvidenceLifecycleStore } from '../evidence/store.js';
import type { Reconciler } from './reconciler.js';
import type { EvidenceSignal, HypothesisAssessment, SearchEvidenceBatch } from './evidenceSignals.js';
import { assessHypothesisEvidence, timestampMs } from './evidenceSignals.js';
import {
  analyzeCausalEvidence,
  buildDeterministicIncidentReport,
  templateFor,
  type CausalAnalysis,
} from './causalChains.js';

interface MutableInvestigationRun {
  id: string;
  incidentId: string;
  adapterMode: AdapterMode;
  status: InvestigationRun['status'];
  startedAt: string;
  completedAt?: string;
  hypotheses: HypothesisResult[];
  operations: OperationLogEntry[];
  report?: IncidentReport;
  error?: string;
}

interface SearchSpec {
  readonly directory?: string;
  readonly pattern: string;
  readonly note: string;
  readonly maxResults?: number;
  readonly ignoreCase?: boolean;
}

interface HypothesisSpec {
  readonly id: HypothesisId;
  readonly searches: readonly SearchSpec[];
}

const HYPOTHESIS_SPECS: readonly HypothesisSpec[] = [
  {
    id: 'bad-deploy',
    searches: [
      {
        directory: 'deploy',
        pattern: 'canary rollout|deploy activation|feature flag|feature_flag=|SETTLEMENT_V2|rollback',
        note: 'Deploy notes establish rollout timing, flag state, rollout percentage and operator context.',
        maxResults: 40,
        ignoreCase: true,
      },
      {
        directory: 'logs/payments-service.log',
        pattern: 'deploy activation|feature_flag=|connection_release=|canary health review',
        note: 'Runtime logs test whether deploy prose became an enabled code path and whether connection release failed.',
        maxResults: 40,
        ignoreCase: true,
      },
      {
        directory: 'runbooks',
        pattern: 'rollback|roll back|disable feature flag|do not roll back|active_connections',
        note: 'Runbooks are evidence for safe mitigation, but negated rollback warnings must not become deploy proof.',
        maxResults: 30,
        ignoreCase: true,
      },
    ],
  },
  {
    id: 'database-saturation',
    searches: [
      {
        directory: 'logs/payments-service.log',
        pattern: 'pg_pool_exhausted|connection_checkout_timeout|connection checkout timeout',
        note: 'Payments logs test for explicit pool exhaustion and connection checkout timeout evidence.',
        maxResults: 40,
        ignoreCase: true,
      },
      {
        directory: 'metrics/postgres-connections.csv',
        pattern: '^\\d{4}-',
        note: 'Postgres metrics provide the full utilization time series so saturation can be assessed by threshold and duration.',
        maxResults: 80,
      },
      {
        directory: 'traces',
        pattern: 'connection checkout timeout',
        note: 'Distributed traces place latency inside the payments settlement span without treating trace status alone as user-visible proof.',
        maxResults: 20,
        ignoreCase: true,
      },
      {
        directory: 'logs/api-gateway.log',
        pattern: 'status=502 .*upstream_error=payments_timeout',
        note: 'Gateway logs show when payments timeouts become user-visible checkout 5xx responses.',
        maxResults: 20,
      },
      {
        directory: 'logs/checkout-service.log',
        pattern: 'dependency=payments-service .*error=upstream_timeout',
        note: 'Checkout logs tie the user-visible failure back to the payments dependency.',
        maxResults: 20,
      },
    ],
  },
  {
    id: 'cache-failure',
    searches: [
      {
        directory: 'logs/redis.log',
        pattern: 'recommendations prefetch|cache eviction burst|prefetch paused|cache latency recovered',
        note: 'Redis logs test cache pressure, namespace-specific eviction, mitigation and recovery without cross-file result crowding.',
        maxResults: 64,
        ignoreCase: true,
      },
      {
        directory: 'logs/api-gateway.log',
        pattern: 'cache_state_unavailable',
        note: 'Gateway logs independently test whether cache-specific state loss became user-visible checkout 5xx responses.',
        maxResults: 32,
        ignoreCase: true,
      },
      {
        directory: 'logs/checkout-service.log',
        pattern: 'session_state_unavailable|cache session lookup failed|pause-recommendations-prefetch|hit rate recovered',
        note: 'Checkout logs independently test fail-closed session-state impact, mitigation and recovery.',
        maxResults: 48,
        ignoreCase: true,
      },
      {
        directory: 'deploy',
        pattern: 'recommendations prefetch|shared Redis|same logical Redis|checkout-session namespace',
        note: 'Deploy notes corroborate whether the timed prefetch job actually writes into the shared Redis instance.',
        maxResults: 24,
        ignoreCase: true,
      },
      {
        directory: 'metrics/redis-latency.csv',
        pattern: '^\\d{4}-',
        note: 'Redis metrics provide the full eviction, hit-rate, memory and latency time series for sustained-vs-isolated analysis.',
        maxResults: 80,
      },
    ],
  },
  {
    id: 'provider-failure',
    searches: [
      {
        directory: 'logs/payments-service.log',
        pattern: 'downstream provider timeout|provider timeout|provider authorization succeeded',
        note: 'Provider timeouts are evaluated alongside successful authorizations and isolated/recovered qualifiers.',
        maxResults: 60,
        ignoreCase: true,
      },
      {
        directory: 'deploy',
        pattern: 'provider status|Stripe outage|broad provider outage',
        note: 'Deploy notes test whether a broad provider outage was actually posted.',
        maxResults: 20,
        ignoreCase: true,
      },
    ],
  },
];

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  if (ms <= 1) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function confidenceLabel(score: number): HypothesisResult['confidenceLabel'] {
  if (score >= 0.7) return 'high';
  if (score >= 0.35) return 'medium';
  return 'low';
}

function specFor(id: HypothesisId): HypothesisSpec {
  const found = HYPOTHESIS_SPECS.find((spec) => spec.id === id);
  if (found === undefined) throw new Error(`missing hypothesis spec: ${id}`);
  return found;
}


function citationsFromSignals(
  hypothesisId: HypothesisId,
  signals: readonly EvidenceSignal[],
  nextId: () => string,
): EvidenceCitation[] {
  const citations: EvidenceCitation[] = [];
  const bySourceLine = new Map<string, EvidenceCitation>();
  for (const signal of signals) {
    const sourceKey = `${signal.filePath}:${String(signal.line)}`;
    const existing = bySourceLine.get(sourceKey);
    if (existing !== undefined) {
      signal.citationId = existing.id;
      continue;
    }
    const citation: EvidenceCitation = {
      id: nextId(),
      hypothesisId,
      filePath: signal.filePath,
      line: signal.line,
      excerpt: signal.excerpt,
      weight: signal.weight,
      note: signal.detail,
      ...(signal.observedAt === undefined ? {} : { observedAt: signal.observedAt }),
    };
    signal.citationId = citation.id;
    bySourceLine.set(sourceKey, citation);
    citations.push(citation);
  }
  return citations;
}

const SERVERLESS_CALL_ESTIMATE_USD = 0.00005;

export class InvestigationService {
  private latestRun: MutableInvestigationRun | null = null;
  private operationCounter = 0;
  private citationCounter = 0;
  private readonly lifecycleOperationIds = new Map<
    string,
    { readonly checkpointOperationId: string; readonly branchOperationIds: Readonly<Record<HypothesisId, string>> }
  >();

  constructor(
    private readonly store: EvidenceStore,
    private readonly timeScale = 1,
    private readonly reconciler: Reconciler | null = null,
  ) {}

  getLatest(): InvestigationRun | null {
    return this.latestRun;
  }

  start(incidentId: string): InvestigationRun {
    if (
      this.latestRun !== null &&
      (this.latestRun.status === 'running' || this.latestRun.status === 'reconciling')
    ) {
      throw new Error('investigation-already-running');
    }
    const run = this.createRun(incidentId);
    this.latestRun = run;
    void this.execute(run);
    return run;
  }

  async startAndWait(incidentId: string): Promise<InvestigationRun> {
    const run = this.createRun(incidentId);
    this.latestRun = run;
    await this.execute(run);
    return run;
  }

  private createRun(incidentId: string): MutableInvestigationRun {
    this.operationCounter = 0;
    this.citationCounter = 0;
    const startedAt = nowIso();
    const hypotheses = HYPOTHESES.map((definition) => ({
      id: definition.id,
      title: definition.title,
      shortTitle: definition.shortTitle,
      question: definition.question,
      status: 'queued' as const,
      score: 0,
      confidenceLabel: 'low' as const,
      summary: 'Waiting to search the evidence bundle.',
      citations: [],
      searchesTotal: specFor(definition.id).searches.length,
      searchesCompleted: 0,
    }));
    const run: MutableInvestigationRun = {
      id: `inv-${randomUUID()}`,
      incidentId,
      adapterMode: this.store.mode,
      status: 'running',
      startedAt,
      hypotheses,
      operations: [],
    };

    this.addOperation(run, 'write_bundle', 'Load evidence bundle', 'complete', 0, {
      completed: true,
      details:
        this.store.mode === 'mock'
          ? 'Local deterministic fixture files loaded. Real adapter mapping: one small Archil disk plus object writes.'
          : 'Evidence bundle written to an Archil disk through object writes.',
    });
    const lifecycleStore = isEvidenceLifecycleStore(this.store);
    const lifecycleStatus = lifecycleStore ? 'running' : 'simulated';
    const checkpointOperationId = this.addOperation(
      run,
      'checkpoint',
      'Checkpoint pristine evidence',
      lifecycleStatus,
      0,
      {
        details: lifecycleStore
          ? 'Creating an Archil disk checkpoint before hypothesis fan-out. The row is metered only after the serverless attempt accounting changes.'
          : 'Simulated in mock mode. Real adapter mapping: Archil disk checkpoint before fan-out.',
      },
    );
    const branchEntries: [HypothesisId, string][] = [];
    for (const hypothesis of HYPOTHESES) {
      const operationId = this.addOperation(
        run,
        'branch',
        `Branch workspace: ${hypothesis.shortTitle}`,
        lifecycleStatus,
        0,
        {
          details: lifecycleStore
            ? 'Creating a copy-on-write Archil branch as an artifact mirror; grep reads the root because the API has no branch selector.'
            : 'Simulated branch in mock mode. Real adapter mapping: copy-on-write Archil branch artifact mirror.',
        },
      );
      branchEntries.push([hypothesis.id, operationId]);
    }
    this.lifecycleOperationIds.set(run.id, {
      checkpointOperationId,
      branchOperationIds: Object.fromEntries(branchEntries) as Record<HypothesisId, string>,
    });
    return run;
  }

  private async execute(run: MutableInvestigationRun): Promise<void> {
    try {
      await sleep(600 * this.timeScale);
      const beginLifecycleStore = isEvidenceLifecycleStore(this.store) ? this.store : null;
      let lifecycleReady = false;
      if (beginLifecycleStore !== null) {
        try {
          const operationIds = this.lifecycleOperationIds.get(run.id);
          const lifecycle = await beginLifecycleStore.beginInvestigation(
            run.id,
            HYPOTHESES.map((definition) => definition.id),
            operationIds?.checkpointOperationId === undefined ? {} : { checkpointOperationId: `${run.id}:${operationIds.checkpointOperationId}` },
          );
          lifecycleReady = true;
          if (operationIds !== undefined) {
            this.applyMeasuredOperationCost(run, operationIds.checkpointOperationId, SERVERLESS_CALL_ESTIMATE_USD);
            this.completeOperation(
              run,
              operationIds.checkpointOperationId,
              `Archil checkpoint ${lifecycle.checkpointName} committed before fan-out.`,
            );
            for (const hypothesis of HYPOTHESES) {
              const operationId = operationIds.branchOperationIds[hypothesis.id];
              const branchName = lifecycle.branchNames[hypothesis.id];
              if (operationId !== undefined && branchName !== undefined) {
                this.completeOperation(run, operationId, `Archil branch ${branchName} created from the pristine checkpoint.`);
              }
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'unknown Archil lifecycle error';
          const operationIds = this.lifecycleOperationIds.get(run.id);
          if (operationIds !== undefined) this.applyMeasuredOperationCost(run, operationIds.checkpointOperationId, null);
          if (message.includes('budget-exceeded') || message.includes('allowance_exhausted')) throw error;
          if (beginLifecycleStore.strictSmoke?.() === true) throw error;
          if (operationIds !== undefined) {
            this.failOperation(run, operationIds.checkpointOperationId, `Archil lifecycle unavailable; continuing with root-disk evidence search: ${message}`);
            for (const operationId of Object.values(operationIds.branchOperationIds)) {
              this.failOperation(run, operationId, 'Branch creation skipped because the pristine checkpoint lifecycle failed.');
            }
          }
        }
      }
      const hypothesisResults = await Promise.allSettled(
        HYPOTHESES.map((definition, index) => this.investigateHypothesis(run, definition.id, index)),
      );
      const lifecycleForFailures = isEvidenceLifecycleStore(this.store) ? this.store : null;
      const hypothesisAssessments: HypothesisAssessment[] = [];
      hypothesisResults.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          hypothesisAssessments.push(result.value);
          return;
        }
        const definition = HYPOTHESES[index];
        if (definition === undefined) return;
        const message = result.reason instanceof Error ? result.reason.message : 'hypothesis investigation failed';
        if (message.includes('budget-exceeded') || message.includes('allowance_exhausted')) throw result.reason;
        if (lifecycleForFailures?.strictSmoke?.() === true) throw result.reason;
        this.updateHypothesis(run, definition.id, {
          status: 'failed',
          concludedAt: nowIso(),
          summary: `Evidence search degraded for this hypothesis: ${message}. The lead agent continues with the remaining hypotheses instead of inventing evidence.`,
        });
      });
      if (!run.hypotheses.some((hypothesis) => hypothesis.status === 'concluded')) {
        throw new Error('insufficient-evidence: every hypothesis evidence search failed; refusing to reconcile or claim a root cause');
      }
      const preliminaryCausalAnalysis = analyzeCausalEvidence(hypothesisAssessments);
      this.augmentCitationsForCausalAnalysis(run, hypothesisAssessments, preliminaryCausalAnalysis);
      const causalAnalysis = analyzeCausalEvidence(hypothesisAssessments);
      run.status = 'reconciling';
      const synthesisOperation = this.addOperation(
        run,
        'synthesize',
        'Lead agent reconciles hypotheses',
        'running',
        0,
        {
          details: this.reconciler === null
            ? 'Ranks causal evidence, rejects red herrings, and assembles timeline/remediation.'
            : 'Gemini validates citation and timeline structure; deterministic evidence rules render the report.',
        },
      );
      await sleep(1200 * this.timeScale);
      let modelReport: IncidentReport | null = null;
      let reconciliationFailure: string | null = null;
      if (this.reconciler !== null) {
        try {
          const candidate = await this.reconciler.reconcile(run);
          if (candidate !== null && modelReportAlignsWithEvidence(run, candidate, causalAnalysis)) {
            modelReport = candidate;
          } else {
            reconciliationFailure = 'model output did not align with the deterministic causal evidence';
            modelReport = null;
          }
        } catch (error) {
          reconciliationFailure = error instanceof Error ? error.message : 'unknown model error';
          modelReport = null;
        }
      }
      const report = buildDeterministicIncidentReport(
        run,
        causalAnalysis,
        this.reconciler === null ? 'deterministic' : modelReport === null ? 'gemini-fallback' : 'gemini',
      );
      run.report = report;
      this.completeOperation(
        run,
        synthesisOperation,
        modelReport === null
          ? reconciliationFailure === null
            ? 'Root-cause report assembled with citations.'
            : `Root-cause report assembled with deterministic fallback after Gemini validation failed: ${reconciliationFailure}.`
          : 'Gemini structured causal verdict agreed with the evidence chain; deterministic evidence rules assembled the report.',
      );
      const lifecycleStore = isEvidenceLifecycleStore(this.store) ? this.store : null;
      const finalCheckpointOperation = this.addOperation(
        run,
        'checkpoint',
        'Checkpoint investigation artifacts',
        lifecycleStore !== null ? 'running' : 'simulated',
        0,
        {
          details: lifecycleStore !== null
            ? 'Writing investigation artifacts and checkpointing the root disk through one metered serverless exec call. The row is metered only after the attempt accounting changes.'
            : 'Simulated in mock mode. Real adapter mapping: Archil disk checkpoint after investigation artifacts are written.',
        },
      );
      const diffOperation = this.addOperation(
        run,
        'diff',
        'Read root checkpoint diff',
        lifecycleStore !== null ? 'running' : 'simulated',
        0,
        {
          details: lifecycleStore !== null
            ? 'Reading the Archil checkpoint diff through the control plane; this read is not itself a metered serverless call.'
            : 'Simulated in mock mode. Real adapter mapping: Archil checkpoint diff over investigation outputs.',
        },
      );
      if (lifecycleStore !== null) {
        if (!lifecycleReady) {
          this.failOperation(run, finalCheckpointOperation, 'Final checkpoint skipped because the initial checkpoint/branch lifecycle was unavailable.');
          this.failOperation(run, diffOperation, 'Diff skipped because the initial checkpoint/branch lifecycle was unavailable.');
        } else {
          const artifacts: InvestigationArtifact[] = [
            {
              key: `investigations/${run.id}/final-report.json`,
              content: `${JSON.stringify(report, null, 2)}\n`,
            },
            ...run.hypotheses.map((hypothesis) => ({
              key: `investigations/${run.id}/${hypothesis.id}.json`,
              content: `${JSON.stringify(hypothesis, null, 2)}\n`,
              hypothesisId: hypothesis.id,
            })),
          ];
          try {
            const diff = await lifecycleStore.finishInvestigation(run.id, artifacts, { checkpointOperationId: `${run.id}:${finalCheckpointOperation}` });
            const mirrorSuccessDetails = diff.branchMirrorsWritten === undefined
              ? ''
              : ` Branch artifact mirrors written: ${String(diff.branchMirrorsWritten)}/${String(run.hypotheses.length)}.`;
            const mirrorWarningDetails =
              diff.branchMirrorErrors !== undefined && diff.branchMirrorErrors.length > 0
                ? ` Branch mirror warnings: ${diff.branchMirrorErrors.length} artifact write(s) failed.`
                : '';
            const mirrorDetails = `${mirrorSuccessDetails}${mirrorWarningDetails}`;
            this.applyMeasuredOperationCost(run, finalCheckpointOperation, SERVERLESS_CALL_ESTIMATE_USD);
            this.completeOperation(
              run,
              finalCheckpointOperation,
              `Archil checkpoint ${diff.checkpointName} committed after artifact writes.`,
            );
            if (diff.unavailableReason !== undefined) {
              this.failOperation(
                run,
                diffOperation,
                `Diff unavailable after checkpoint creation: ${diff.unavailableReason}${mirrorDetails}`,
              );
            } else {
              this.completeOperation(
                run,
                diffOperation,
                `Archil checkpoint diff found ${String(diff.entryCount)} changed path(s): ${diff.paths.slice(0, 4).join(', ')}${mirrorDetails}`,
              );
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : 'unknown Archil diff error';
            this.applyMeasuredOperationCost(run, finalCheckpointOperation, null);
            if (message.includes('budget-exceeded') || message.includes('allowance_exhausted')) throw error;
            if (lifecycleStore.strictSmoke?.() === true) throw error;
            this.failOperation(run, finalCheckpointOperation, `Final artifact/checkpoint step failed after the evidence search completed: ${message}`);
            this.failOperation(run, diffOperation, `Archil artifact/checkpoint diff step failed after the evidence search completed: ${message}`);
          }
        }
      } else {
        this.completeOperation(run, finalCheckpointOperation);
        this.completeOperation(run, diffOperation);
      }
      run.status = 'complete';
      run.completedAt = nowIso();
    } catch (error) {
      run.status = 'failed';
      run.error = error instanceof Error ? error.message : 'unknown investigation error';
      run.completedAt = nowIso();
      for (const hypothesis of run.hypotheses) {
        if (hypothesis.status !== 'concluded') {
          this.updateHypothesis(run, hypothesis.id, {
            status: 'failed',
            summary: 'This hypothesis did not finish because the investigation failed.',
          });
        }
      }
      for (let index = 0; index < run.operations.length; index += 1) {
        const operation = run.operations[index];
        if (operation !== undefined && (operation.status === 'running' || operation.status === 'queued')) {
          run.operations[index] = { ...operation, status: 'failed', completedAt: nowIso() };
        }
      }
    }
  }

  private augmentCitationsForCausalAnalysis(
    run: MutableInvestigationRun,
    assessments: readonly HypothesisAssessment[],
    analysis: CausalAnalysis,
  ): void {
    const selected = analysis.selected;
    if (selected === undefined) return;
    const requiredByHypothesis = new Map<HypothesisId, EvidenceSignal[]>();
    for (const stage of selected.stages) {
      if (!stage.confirmed) continue;
      for (const signal of stage.signals) {
        const existing = requiredByHypothesis.get(signal.hypothesisId) ?? [];
        existing.push(signal);
        requiredByHypothesis.set(signal.hypothesisId, existing);
      }
    }

    for (const assessment of assessments) {
      const union: EvidenceSignal[] = [];
      const seen = new Set<string>();
      for (const signal of [...assessment.citationSignals, ...(requiredByHypothesis.get(assessment.id) ?? [])]) {
        const key = `${signal.kind}:${signal.polarity}:${signal.filePath}:${String(signal.line)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        union.push(signal);
      }
      const citations = citationsFromSignals(assessment.id, union, () => this.nextCitationId());
      this.updateHypothesis(run, assessment.id, { citations });
    }
  }

  private async investigateHypothesis(
    run: MutableInvestigationRun,
    id: HypothesisId,
    index: number,
  ): Promise<HypothesisAssessment> {
    const spec = specFor(id);
    this.updateHypothesis(run, id, {
      status: 'searching',
      startedAt: nowIso(),
      summary: 'Searching targeted evidence; citations attach only when extraction classifies them as relevant supporting or exculpatory evidence.',
    });
    await sleep((500 + index * 180) * this.timeScale);

    const batches: SearchEvidenceBatch[] = [];
    let citations: EvidenceCitation[] = [];
    let searchesCompleted = 0;
    for (const search of spec.searches) {
      const operationId = this.addOperation(
        run,
        'grep',
        `${hypothesisById(id).shortTitle}: ${search.note}`,
        'running',
        0,
        {
          details:
            this.store.mode === 'mock'
              ? 'Local fixture search. Real adapter mapping: Archil parallel grep/serverless tool call.'
              : 'Archil parallel grep/serverless tool call.',
        },
      );
      let matches: readonly GrepMatch[];
      try {
        matches = await this.store.grep({
          ...(search.directory === undefined ? {} : { directory: search.directory }),
          meteringId: `${run.id}:${operationId}`,
          pattern: search.pattern,
          maxResults: search.maxResults ?? 4,
          contextBefore: 0,
          contextAfter: 0,
          ignoreCase: search.ignoreCase ?? false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown search error';
        this.applyMeasuredOperationCost(run, operationId, null);
        this.failOperation(run, operationId, `Search failed for this hypothesis; other agents continue independently: ${message}`);
        throw error;
      }
      this.applyMeasuredOperationCost(run, operationId, this.store.mode === 'archil' ? SERVERLESS_CALL_ESTIMATE_USD : 0);
      this.completeOperation(run, operationId, `${String(matches.length)} matching line(s).`);
      searchesCompleted += 1;
      batches.push({ hypothesisId: id, matches });

      const partialAssessment = assessHypothesisEvidence(id, batches);
      citations = citationsFromSignals(id, partialAssessment.citationSignals, () => this.nextCitationId());
      this.updateHypothesis(run, id, {
        ...(citations.length > 0 ? { status: 'citing' as const, citations: [...citations] } : {}),
        searchesCompleted,
      });
      await sleep(420 * this.timeScale);
    }

    const assessment = assessHypothesisEvidence(id, batches);
    citations = citationsFromSignals(id, assessment.citationSignals, () => this.nextCitationId());
    this.updateHypothesis(run, id, {
      status: 'concluded',
      concludedAt: nowIso(),
      score: assessment.score,
      confidenceLabel: confidenceLabel(assessment.score),
      summary: assessment.summary,
      citations,
      searchesCompleted,
      ...(assessment.rejectedReason === undefined ? {} : { rejectedReason: assessment.rejectedReason }),
    });
    return assessment;
  }

  private applyMeasuredOperationCost(
    run: MutableInvestigationRun,
    operationId: string,
    uninstrumentedFallback: number | null,
  ): void {
    if (!isEvidenceLifecycleStore(this.store)) return;
    const events = this.store.usageEvents?.();
    const measured = events === undefined
      ? uninstrumentedFallback
      : events
        .filter((event) => event.meteringId === `${run.id}:${operationId}`)
        .reduce((total, event) => total + event.costUsd, 0);
    if (measured === null) return;
    const index = run.operations.findIndex((operation) => operation.id === operationId);
    const current = run.operations[index];
    if (current === undefined) return;
    run.operations[index] = { ...current, estimatedCostUsd: measured };
  }

  private updateHypothesis(
    run: MutableInvestigationRun,
    id: HypothesisId,
    patch: Partial<HypothesisResult>,
  ): void {
    const index = run.hypotheses.findIndex((hypothesis) => hypothesis.id === id);
    const current = run.hypotheses[index];
    if (current === undefined) return;
    run.hypotheses[index] = { ...current, ...patch };
  }

  private nextOperationId(): string {
    this.operationCounter += 1;
    return `op-${String(this.operationCounter)}`;
  }

  private nextCitationId(): string {
    this.citationCounter += 1;
    return `cite-${String(this.citationCounter)}`;
  }

  private addOperation(
    run: MutableInvestigationRun,
    kind: OperationKind,
    label: string,
    status: OperationLogEntry['status'],
    estimatedCostUsd: number,
    options: { readonly completed?: boolean; readonly details?: string } = {},
  ): string {
    const id = this.nextOperationId();
    const entry: OperationLogEntry = {
      id,
      kind,
      label,
      mode: this.store.mode,
      status,
      estimatedCostUsd,
      startedAt: nowIso(),
      ...(options.completed === true ? { completedAt: nowIso() } : {}),
      ...(options.details === undefined ? {} : { details: options.details }),
    };
    run.operations.push(entry);
    return id;
  }

  private completeOperation(run: MutableInvestigationRun, id: string, details?: string): void {
    const index = run.operations.findIndex((operation) => operation.id === id);
    const current = run.operations[index];
    if (current === undefined) return;
    run.operations[index] = {
      ...current,
      status: current.status === 'simulated' ? 'simulated' : 'complete',
      completedAt: nowIso(),
      ...(details === undefined ? {} : { details }),
    };
  }

  private failOperation(run: MutableInvestigationRun, id: string, details: string): void {
    const index = run.operations.findIndex((operation) => operation.id === id);
    const current = run.operations[index];
    if (current === undefined) return;
    run.operations[index] = {
      ...current,
      status: 'failed',
      completedAt: nowIso(),
      details,
    };
  }
}

function citationsById(run: InvestigationRun): ReadonlyMap<string, EvidenceCitation> {
  return new Map(run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => [citation.id, citation] as const)));
}

function firstRemediationActionIsUngrounded(report: IncidentReport, chainId: string): boolean {
  const firstStep = [...report.remediation].sort((left, right) => left.order - right.order)[0];
  const firstStepText = firstStep === undefined ? '' : `${firstStep.title} ${firstStep.detail}`.toLowerCase();
  const cacheChain = chainId === 'cache-checkout-session-eviction';
  const actionTerms = cacheChain
    ? ['pause', 'protect', 'scale', 'resize', 'stop']
    : ['disable', 'rollback', 'roll back', 'stop'];
  const targetTerms = cacheChain
    ? ['prefetch', 'redis', 'cache', 'checkout-session', 'checkout session']
    : ['settlement', 'payments', 'canary', 'feature flag'];
  const firstStepAction = actionTerms.find((action) => firstStepText.includes(action));
  if (firstStepAction === undefined) return true;
  const actionIndex = firstStepText.indexOf(firstStepAction);
  const actionPrefix = firstStepText.slice(0, actionIndex);
  if (/(?:do\s+not|don't|avoid|never|without|instead\s+of|rather\s+than|not)\s*$/.test(actionPrefix)) return true;
  const afterAction = firstStepText.slice(actionIndex + firstStepAction.length, actionIndex + firstStepAction.length + 140);
  const targetIndex = Math.min(...targetTerms.map((term) => {
    const index = afterAction.indexOf(term);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  }));
  if (targetIndex === Number.MAX_SAFE_INTEGER) return true;
  const beforeTarget = afterAction.slice(0, targetIndex);
  if (/(?:because|since|in response to|due to)\b/.test(beforeTarget)) return true;
  const decoyTerms = cacheChain
    ? ['database', 'postgres', 'backup', 'payment', 'stripe', 'deploy']
    : ['redis', 'cache', 'backup', 'stripe', 'provider'];
  return decoyTerms.some((term) => beforeTarget.includes(term));
}

function redHerringForInitiatingCause(cause: string): RedHerringHypothesis | undefined {
  if (cause === 'payments_settlement_deploy') return 'bad_deploy';
  if (cause === 'database_saturation') return 'database_saturation';
  if (cause === 'cache_failure') return 'cache_failure';
  if (cause === 'provider_failure') return 'provider_failure';
  return undefined;
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length && rightSet.size === right.length &&
    leftSet.size === rightSet.size && [...leftSet].every((entry) => rightSet.has(entry));
}

function rootCauseContradictsChain(rootCause: string, chainId: string): boolean {
  const terms = chainId === 'cache-checkout-session-eviction'
    ? '(?:cache|redis|eviction|prefetch)'
    : '(?:payments|deploy|settlement)';
  const negatedSubject = new RegExp(String.raw`${terms}.{0,60}(?:was\s+not|were\s+not|is\s+not|are\s+not|did\s+not\s+(?:cause|trigger|lead\s+to|explain)|was\s+not\s+responsible|were\s+not\s+responsible|not\s+the\s+(?:root|initiating|cause)|not\s+causal|(?:is|was)?\s*innocent|red\s+herring|exonerated)`, 'i');
  const negatedAlternative = new RegExp(String.raw`(?:instead\s+of|rather\s+than|not|even\s+though|despite).{0,60}${terms}`, 'i');
  return negatedSubject.test(rootCause) || negatedAlternative.test(rootCause);
}

function timelineCoversCausalStages(report: IncidentReport, citationIndex: ReadonlyMap<string, EvidenceCitation>, selected: CausalAnalysis['selected']): boolean {
  if (selected === undefined) return false;
  const requiredStages = selected.stages.filter((stage) => stage.requiredForMechanism || stage.impactStage);
  let startIndex = 0;
  for (const stage of requiredStages) {
    const stageCitationIds = new Set(stage.signals.map((signal) => signal.citationId).filter((id): id is string => id !== undefined));
    if (stageCitationIds.size === 0) return false;
    let found = false;
    for (let index = startIndex; index < report.timeline.length; index += 1) {
      const event = report.timeline[index];
      if (event === undefined) continue;
      const eventAt = timestampMs(event.at);
      const matchingStageCitations = event.citationIds
        .filter((id) => stageCitationIds.has(id))
        .map((id) => citationIndex.get(id))
        .filter((citation): citation is EvidenceCitation => citation !== undefined);
      if (matchingStageCitations.some((citation) => citation.observedAt !== undefined && timestampMs(citation.observedAt) === eventAt)) {
        startIndex = index + 1;
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function modelReportAlignsWithEvidence(run: InvestigationRun, report: IncidentReport, analysis: CausalAnalysis): boolean {
  const selected = analysis.selected;
  if (selected?.mechanismConfirmed !== true) return false;
  const template = templateFor(selected);
  const verdict = report.causalVerdict;
  if (
    verdict?.chainConfirmed !== true ||
    verdict.initiatingCause !== selected.initiatingCause ||
    verdict.postgresPoolIsDownstreamMechanism !== selected.postgresPoolIsDownstreamMechanism ||
    verdict.checkoutImpactConfirmed !== selected.impactConfirmed ||
    verdict.firstAction !== selected.firstAction ||
    !sameMembers(verdict.redHerringsExcluded, selected.expectedRedHerrings) ||
    (() => {
      const ownHypothesis = redHerringForInitiatingCause(verdict.initiatingCause);
      return ownHypothesis !== undefined && verdict.redHerringsExcluded.includes(ownHypothesis);
    })()
  ) return false;
  if (report.timeline.length < 2) return false;

  const rootCause = report.rootCause.toLowerCase();
  if (template.disallowedRootCauseTerms.some((term) => rootCause.includes(term))) return false;
  const requiredRootCauseTerms = selected.id === 'cache-checkout-session-eviction'
    ? ['cache']
    : ['payments'];
  if (!requiredRootCauseTerms.some((term) => rootCause.includes(term))) return false;
  if (rootCauseContradictsChain(rootCause, selected.id)) return false;
  if (firstRemediationActionIsUngrounded(report, selected.id)) return false;

  const citationIndex = citationsById(run);
  const reportCitations: EvidenceCitation[] = [];
  const seenCitationIds = new Set<string>();
  let previousEventAt = -1;
  for (const event of report.timeline) {
    if (event.citationIds.length === 0) return false;
    const eventAt = timestampMs(event.at);
    if (eventAt === null || eventAt < previousEventAt) return false;
    previousEventAt = eventAt;
    const eventCitations: EvidenceCitation[] = [];
    for (const id of event.citationIds) {
      const citation = citationIndex.get(id);
      if (citation === undefined) return false;
      eventCitations.push(citation);
      if (!seenCitationIds.has(id)) {
        seenCitationIds.add(id);
        reportCitations.push(citation);
      }
    }
    if (!eventCitations.some((citation) => citation.observedAt !== undefined && timestampMs(citation.observedAt) === eventAt)) return false;
  }

  return timelineCoversCausalStages(report, citationIndex, selected);
}
