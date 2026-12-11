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
} from '../../shared/contract.js';
import { HYPOTHESES, hypothesisById } from '../../shared/contract.js';
import type { EvidenceStore, GrepMatch, InvestigationArtifact } from '../evidence/store.js';
import { isEvidenceLifecycleStore } from '../evidence/store.js';
import type { Reconciler } from './reconciler.js';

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
  readonly weight: number;
  readonly citationWeight: EvidenceCitation['weight'];
  readonly note: string;
  readonly maxResults?: number;
}

interface HypothesisSpec {
  readonly id: HypothesisId;
  readonly searches: readonly SearchSpec[];
  readonly confirmedSummary: string;
  readonly rejectedSummary: string;
  readonly rejectedReason: string;
}

const HYPOTHESIS_SPECS: readonly HypothesisSpec[] = [
  {
    id: 'bad-deploy',
    confirmedSummary:
      'Confirmed as the initiating cause: the v2.18.0 payments canary enabled SETTLEMENT_V2 shortly before pool exhaustion, and the rollback path is documented.',
    rejectedSummary: 'Not supported: no deploy or feature-flag evidence found.',
    rejectedReason: 'Not rejected — selected as the initiating cause.',
    searches: [
      {
        directory: 'deploy',
        pattern: 'payments-service v2\\.18\\.0|SETTLEMENT_V2',
        weight: 0.36,
        citationWeight: 'strong',
        note: 'Deploy notes place the payments canary and feature flag immediately before the incident.',
      },
      {
        directory: 'logs/payments-service.log',
        pattern: 'SETTLEMENT_V2|connection_release=skipped',
        weight: 0.32,
        citationWeight: 'strong',
        note: 'Runtime logs tie SETTLEMENT_V2 to a connection-release failure path.',
      },
      {
        directory: 'runbooks',
        pattern: 'SETTLEMENT_V2|v2\\.17\\.4|rollback',
        weight: 0.16,
        citationWeight: 'moderate',
        note: 'The runbook provides a safe rollback/disable action for this exact failure mode.',
      },
    ],
  },
  {
    id: 'database-saturation',
    confirmedSummary:
      'Confirmed as the failure mechanism, not the initiating cause: Postgres connections saturated after the settlement-v2 path appeared.',
    rejectedSummary: 'Not supported: no pool exhaustion or connection timeout evidence found.',
    rejectedReason: 'Rejected as root cause because saturation starts after the payments rollout; it is the mechanism downstream of the bad deploy.',
    searches: [
      {
        directory: 'logs/payments-service.log',
        pattern: 'pg_pool_exhausted|connection checkout timeout',
        weight: 0.25,
        citationWeight: 'strong',
        note: 'Payments logs show the pool exhausting and checkout timeouts directly.',
      },
      {
        directory: 'metrics/postgres-connections.csv',
        pattern: '199,200',
        weight: 0.18,
        citationWeight: 'strong',
        note: 'Postgres metrics corroborate near-total pool saturation.',
      },
      {
        directory: 'traces',
        pattern: 'connection checkout timeout',
        weight: 0.1,
        citationWeight: 'moderate',
        note: 'Distributed traces place latency inside the payments settlement span.',
      },
      {
        directory: 'logs/api-gateway.log',
        pattern: 'status=502 .*upstream_error=payments_timeout',
        weight: 0.06,
        citationWeight: 'moderate',
        note: 'Gateway logs show when payments timeouts become user-visible checkout 5xx responses.',
      },
      {
        directory: 'logs/checkout-service.log',
        pattern: 'dependency=payments-service .*error=upstream_timeout',
        weight: 0.05,
        citationWeight: 'moderate',
        note: 'Checkout logs tie the user-visible failure back to the payments dependency.',
      },
    ],
  },
  {
    id: 'cache-failure',
    confirmedSummary: 'Cache evidence exists but looks isolated and self-recovered.',
    rejectedSummary: 'Not supported: no cache anomaly evidence found.',
    rejectedReason: 'Rejected: Redis had a brief eviction burst but recovered before the sustained checkout failure and does not explain Postgres pool exhaustion.',
    searches: [
      {
        directory: 'logs/redis.log',
        pattern: 'eviction burst|latency recovered',
        weight: 0.12,
        citationWeight: 'weak',
        note: 'Redis noise exists, but the recovery line weakens it as a root cause.',
      },
      {
        directory: 'metrics/redis-latency.csv',
        pattern: '38,1842',
        weight: 0.08,
        citationWeight: 'weak',
        note: 'The Redis latency spike is narrow rather than sustained.',
      },
    ],
  },
  {
    id: 'provider-failure',
    confirmedSummary: 'Only an isolated provider timeout appears; there is no sustained provider failure pattern.',
    rejectedSummary: 'Not supported: no downstream provider timeout evidence found.',
    rejectedReason: 'Rejected: the only provider timeout is isolated and recovers, while repeated failures are connection checkout timeouts inside payments-service.',
    searches: [
      {
        directory: 'logs/payments-service.log',
        pattern: 'downstream provider timeout|provider timeout',
        weight: 0.13,
        citationWeight: 'weak',
        note: 'A provider timeout exists but is explicitly isolated and recovered.',
      },
      {
        directory: 'deploy',
        pattern: 'provider status|Stripe outage',
        weight: 0.06,
        citationWeight: 'weak',
        note: 'Deploy notes say no broad provider outage was posted.',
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

function excerpt(text: string): string {
  return text.length <= 240 ? text : `${text.slice(0, 237)}…`;
}

function observedAt(text: string): string | undefined {
  const match = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.exec(text);
  return match?.[0];
}

function citationsFromMatches(
  hypothesisId: HypothesisId,
  search: SearchSpec,
  matches: readonly GrepMatch[],
  nextId: () => string,
): EvidenceCitation[] {
  return matches.slice(0, 3).map((match) => {
    const base: EvidenceCitation = {
      id: nextId(),
      hypothesisId,
      filePath: match.filePath,
      line: match.line,
      excerpt: excerpt(match.text),
      weight: search.citationWeight,
      note: search.note,
    };
    const at = observedAt(match.text);
    return at === undefined ? base : { ...base, observedAt: at };
  });
}

function specFor(id: HypothesisId): HypothesisSpec {
  const found = HYPOTHESIS_SPECS.find((spec) => spec.id === id);
  if (found === undefined) throw new Error(`missing hypothesis spec: ${id}`);
  return found;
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
      hypothesisResults.forEach((result, index) => {
        if (result.status !== 'rejected') return;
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
          if (candidate !== null && modelReportAlignsWithEvidence(run, candidate)) {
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
      const report = buildIncidentReport(
        run,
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

  private async investigateHypothesis(
    run: MutableInvestigationRun,
    id: HypothesisId,
    index: number,
  ): Promise<void> {
    const spec = specFor(id);
    this.updateHypothesis(run, id, {
      status: 'searching',
      startedAt: nowIso(),
      summary: 'Searching targeted evidence; file-and-line citations attach as matches are found.',
    });
    await sleep((500 + index * 180) * this.timeScale);

    const citations: EvidenceCitation[] = [];
    let score = 0;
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
      if (matches.length > 0) {
        score += search.weight + Math.min(0.04, (matches.length - 1) * 0.01);
        citations.push(...citationsFromMatches(id, search, matches, () => this.nextCitationId()));
        this.updateHypothesis(run, id, { status: 'citing', citations: [...citations], searchesCompleted });
      } else {
        this.updateHypothesis(run, id, { searchesCompleted });
      }
      await sleep(420 * this.timeScale);
    }

    score = Math.min(0.96, score);
    const confirmed = citations.length > 0;
    const rejectedReason = id === 'bad-deploy' ? undefined : spec.rejectedReason;
    this.updateHypothesis(run, id, {
      status: 'concluded',
      concludedAt: nowIso(),
      score,
      confidenceLabel: confidenceLabel(score),
      summary: confirmed ? spec.confirmedSummary : spec.rejectedSummary,
      citations,
      searchesCompleted,
      ...(rejectedReason === undefined ? {} : { rejectedReason }),
    });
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

function hypothesisResult(run: InvestigationRun, hypothesisId: HypothesisId): HypothesisResult | undefined {
  return run.hypotheses.find((candidate) => candidate.id === hypothesisId);
}

function citationIdsMatching(
  run: InvestigationRun,
  hypothesisId: HypothesisId,
  terms: readonly string[],
  count: number,
): readonly string[] {
  const hypothesis = hypothesisResult(run, hypothesisId);
  if (hypothesis === undefined) return [];
  const selected = new Set<string>();
  for (const term of terms) {
    const needle = term.toLowerCase();
    const found = hypothesis.citations.find(
      (citation) =>
        !selected.has(citation.id) &&
        (citation.excerpt.toLowerCase().includes(needle) || citation.filePath.toLowerCase().includes(needle)),
    );
    if (found !== undefined) selected.add(found.id);
    if (selected.size >= count) break;
  }
  return [...selected];
}

function hasCitationMatching(run: InvestigationRun, hypothesisId: HypothesisId, term: string): boolean {
  return citationIdsMatching(run, hypothesisId, [term], 1).length > 0;
}

function citationTimeMatching(run: InvestigationRun, hypothesisId: HypothesisId, term: string): string | undefined {
  const hypothesis = hypothesisResult(run, hypothesisId);
  if (hypothesis === undefined) return undefined;
  const needle = term.toLowerCase();
  return hypothesis.citations.find((citation) => citation.excerpt.toLowerCase().includes(needle))?.observedAt;
}

function causalChainConfirmedFor(run: InvestigationRun): boolean {
  const hasDeployEvidence = hasCitationMatching(run, 'bad-deploy', 'SETTLEMENT_V2');
  const hasLeakEvidence = hasCitationMatching(run, 'bad-deploy', 'connection_release=skipped');
  const hasPoolEvidence =
    hasCitationMatching(run, 'database-saturation', 'pg_pool_exhausted') ||
    hasCitationMatching(run, 'database-saturation', '199,200');
  return hasDeployEvidence && hasLeakEvidence && hasPoolEvidence;
}

function checkoutImpactConfirmedFor(run: InvestigationRun): boolean {
  return (
    hasCitationMatching(run, 'database-saturation', 'status=502') ||
    hasCitationMatching(run, 'database-saturation', 'upstream_timeout') ||
    hasCitationMatching(run, 'database-saturation', 'payments_timeout')
  );
}

function citationsById(run: InvestigationRun): ReadonlyMap<string, EvidenceCitation> {
  return new Map(run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => [citation.id, citation] as const)));
}

function citationEvidenceMatches(citations: readonly EvidenceCitation[], terms: readonly string[]): boolean {
  return citations.some((citation) => {
    const text = `${citation.filePath}\n${citation.excerpt}`.toLowerCase();
    return terms.some((term) => text.includes(term));
  });
}

const MODEL_EVIDENCE_REQUIREMENTS = {
  deploy: ['deploy activation', 'canary rollout started'],
  leak: ['connection_release=skipped'],
  pool: ['pg_pool_exhausted', '199,200', 'active_connections'],
  impact: ['status=502', 'upstream_timeout', 'payments_timeout'],
} as const;

type CausalStage = keyof typeof MODEL_EVIDENCE_REQUIREMENTS;

function timestampMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstEvidenceTime(citations: readonly EvidenceCitation[], terms: readonly string[]): number | null {
  const times = citations
    .filter((citation) => citationEvidenceMatches([citation], terms))
    .map((citation) => citation.observedAt)
    .filter((value): value is string => value !== undefined)
    .map((value) => timestampMs(value))
    .filter((value): value is number => value !== null)
    .sort((left, right) => left - right);
  return times[0] ?? null;
}

function modelReportAlignsWithEvidence(run: InvestigationRun, report: IncidentReport): boolean {
  if (!causalChainConfirmedFor(run) || !checkoutImpactConfirmedFor(run)) return false;
  const verdict = report.causalVerdict;
  if (
    verdict?.chainConfirmed !== true ||
    verdict.initiatingCause !== 'payments_settlement_deploy' ||
    verdict.postgresPoolIsDownstreamMechanism !== true ||
    verdict.checkoutImpactConfirmed !== true ||
    verdict.firstAction !== 'disable_or_rollback_settlement' ||
    !verdict.redHerringsExcluded.includes('cache_failure') ||
    !verdict.redHerringsExcluded.includes('provider_failure')
  ) return false;
  if (report.timeline.length < 2) return false;
  const citationIndex = citationsById(run);
  const rootCause = report.rootCause.toLowerCase();
  if (/(redis|cache|stripe|provider)/.test(rootCause)) return false;

  const firstStep = [...report.remediation].sort((left, right) => left.order - right.order)[0];
  const firstStepText = firstStep === undefined ? '' : `${firstStep.title} ${firstStep.detail}`.toLowerCase();
  const firstStepAction = ['disable', 'rollback', 'roll back', 'stop'].find((action) => firstStepText.includes(action));
  const firstStepActionPrefix = firstStepAction === undefined ? '' : firstStepText.slice(0, firstStepText.indexOf(firstStepAction));
  const firstStepNegated = /(?:do\s+not|don't|avoid|never|without|instead\s+of|rather\s+than|not)\s*$/.test(firstStepActionPrefix);
  if (firstStepNegated) return false;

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

  const deployAt = firstEvidenceTime(reportCitations, MODEL_EVIDENCE_REQUIREMENTS.deploy);
  const leakAt = firstEvidenceTime(reportCitations, MODEL_EVIDENCE_REQUIREMENTS.leak);
  const poolAt = firstEvidenceTime(reportCitations, MODEL_EVIDENCE_REQUIREMENTS.pool);
  const impactAt = firstEvidenceTime(reportCitations, MODEL_EVIDENCE_REQUIREMENTS.impact);
  if (deployAt === null || leakAt === null || poolAt === null || impactAt === null) return false;
  return deployAt <= leakAt && leakAt <= poolAt && poolAt <= impactAt;
}

type ReconcilerMode = 'deterministic' | 'gemini' | 'gemini-fallback';

function buildIncidentReport(run: InvestigationRun, reconcilerMode: ReconcilerMode = 'deterministic'): IncidentReport {
  const badDeploy = hypothesisResult(run, 'bad-deploy');
  const database = hypothesisResult(run, 'database-saturation');
  const badScore = badDeploy?.score ?? 0;
  const databaseScore = database?.score ?? 0;
  const hasDeployEvidence = hasCitationMatching(run, 'bad-deploy', 'SETTLEMENT_V2');
  const hasLeakEvidence = hasCitationMatching(run, 'bad-deploy', 'connection_release=skipped');
  const hasPoolEvidence =
    hasCitationMatching(run, 'database-saturation', 'pg_pool_exhausted') ||
    hasCitationMatching(run, 'database-saturation', '199,200');
  const hasCheckoutEvidence = checkoutImpactConfirmedFor(run);
  const causalChainConfirmed = causalChainConfirmedFor(run);
  const cacheAssessed = hypothesisResult(run, 'cache-failure')?.status === 'concluded';
  const providerAssessed = hypothesisResult(run, 'provider-failure')?.status === 'concluded';
  const uncausedConfidence = causalChainConfirmed
    ? Math.min(0.95, 0.52 + badScore * 0.25 + databaseScore * 0.18 + (hasCheckoutEvidence ? 0.03 : 0))
    : hasDeployEvidence
      ? Math.min(0.68, 0.32 + badScore * 0.3)
      : Math.min(0.4, Math.max(badScore, databaseScore) * 0.35);
  const confidence = causalChainConfirmed && !hasCheckoutEvidence ? Math.min(0.74, uncausedConfidence) : uncausedConfidence;

  const deployAt = citationTimeMatching(run, 'bad-deploy', 'deploy activation') ?? '2026-12-10T13:58:11Z';
  const leakAt = citationTimeMatching(run, 'bad-deploy', 'connection_release=skipped') ?? '2026-12-10T14:02:00Z';
  const poolAt = citationTimeMatching(run, 'database-saturation', 'pg_pool_exhausted') ?? '2026-12-10T14:05:00Z';
  const checkoutAt = citationTimeMatching(run, 'database-saturation', 'status=502') ?? '2026-12-10T14:07:00Z';

  const timeline = [
    {
      at: deployAt,
      title: 'Payments canary enables SETTLEMENT_V2',
      detail: 'Deploy notes and runtime logs agree that v2.18.0 started a 25% canary with the new settlement path enabled.',
      citationIds: citationIdsMatching(run, 'bad-deploy', ['payments-service v2.18.0', 'deploy activation'], 2),
    },
    {
      at: leakAt,
      title: 'Settlement-v2 skips connection release',
      detail: 'The first idempotency-hit path appears with connection_release=skipped.',
      citationIds: citationIdsMatching(run, 'bad-deploy', ['connection_release=skipped'], 1),
    },
    {
      at: poolAt,
      title: 'Postgres pool reaches exhaustion',
      detail: 'payments-service logs pg_pool_exhausted while metrics corroborate 198–199 of 200 connections with waiting clients.',
      citationIds: citationIdsMatching(run, 'database-saturation', ['pg_pool_exhausted', '199,200'], 2),
    },
    {
      at: checkoutAt,
      title: 'Checkout 5xx becomes user-visible',
      detail: 'Gateway and checkout logs show upstream payments timeouts turning into 502 responses.',
      citationIds: citationIdsMatching(
        run,
        'database-saturation',
        ['status=502', 'upstream_timeout'],
        2,
      ),
    },
  ].filter((event) => event.citationIds.length > 0);

  const deterministicReport: IncidentReport = {
    rootCause: causalChainConfirmed
      ? hasCheckoutEvidence
        ? 'payments-service v2.18.0 enabled SETTLEMENT_V2 at 13:58 UTC; the new idempotent settlement path skipped releasing Postgres connections, exhausting the pool and causing checkout 5xx responses by 14:07 UTC.'
        : 'payments-service v2.18.0 enabled SETTLEMENT_V2 at 13:58 UTC and the settlement path skipped releasing Postgres connections, exhausting the pool; the retrieved evidence does not independently prove the user-visible checkout impact.'
      : hasDeployEvidence
        ? 'A payments deployment is present, but the evidence bundle does not prove the full connection-leak causal chain; treat the deploy as a high-priority suspect rather than confirmed root cause.'
        : 'Inconclusive: the evidence bundle does not contain enough deploy and connection-saturation evidence to prove a root cause.',
    confidence,
    summary: causalChainConfirmed
      ? hasCheckoutEvidence
        ? `The strongest evidence-backed causal chain is deploy → feature flag → connection leak → Postgres pool exhaustion → payments timeouts → checkout 5xx. Database saturation is real evidence, but it is the mechanism rather than the initiating cause. ${cacheAssessed && providerAssessed ? 'Redis and provider anomalies are isolated red herrings.' : 'Alternative-hypothesis exclusions are limited because at least one Redis/provider search did not conclude.'}`
        : `The retrieved evidence proves deploy → feature flag → connection leak → Postgres pool exhaustion, but it does not prove the downstream checkout impact; the report therefore stops before claiming user-visible causation. ${cacheAssessed && providerAssessed ? 'Redis and provider anomalies are isolated red herrings.' : 'Alternative-hypothesis exclusions are limited because at least one Redis/provider search did not conclude.'}`
      : 'The agents could not prove the full causal chain from the available citations. The report therefore stays conservative instead of inventing a root cause.',
    timeline,
    remediation: causalChainConfirmed
      ? [
          {
            order: 1,
            title: 'Disable SETTLEMENT_V2 or roll back payments-service',
            detail: 'Use the documented rollback to v2.17.4; no schema migration is required.',
          },
          {
            order: 2,
            title: 'Drain settlement workers',
            detail: 'Restart or drain workers so borrowed Postgres connections are released safely.',
          },
          {
            order: 3,
            title: 'Verify recovery on the two causal metrics',
            detail: 'Confirm active_connections falls below 120, waiting_clients returns to zero, and checkout 5xx stays down for ten minutes.',
          },
          {
            order: 4,
            title: 'Add the regression guard',
            detail: 'Cover idempotency-hit settlement paths with a connection-release test and alert before pool utilization crosses 80%.',
          },
        ]
      : [
          {
            order: 1,
            title: 'Preserve the evidence bundle',
            detail: 'Checkpoint the current state before collecting more evidence or attempting mitigation.',
          },
          {
            order: 2,
            title: 'Collect the missing causal evidence',
            detail: 'Add deploy, service, database and user-visible failure evidence before declaring a root cause.',
          },
        ],
    caveats: [],
  };
  const adapterCaveat =
    run.adapterMode === 'mock'
      ? 'Mock mode performs real local file searches and citations; checkpoint/branch/diff rows are simulated in this mode. The separate first live Archil smoke verified the real operations.'
      : 'Archil mode uses real disk object writes, parallel grep, checkpoints, branch artifact mirrors and root checkpoint diff; grep searches read the root evidence because the Archil grep API has no branch selector.';
  const reconcilerCaveat =
    reconcilerMode === 'gemini'
      ? 'Gemini structured causal verdict agreed with the evidence-backed chain and its citations cover deploy, leak, pool-exhaustion, and checkout-impact evidence in time order; deterministic evidence rules render the published causal facts and remediation. Model free text is not published or treated as independent proof.'
      : reconcilerMode === 'gemini-fallback'
        ? 'Gemini validation was unavailable or returned ungrounded output, so this report uses the deterministic evidence-rule fallback.'
        : 'The v1 reconciler is deterministic evidence-rule logic: confidence, causal selection and timeline citations are derived from the search results.';
  return {
    rootCause: deterministicReport.rootCause,
    confidence: deterministicReport.confidence,
    summary: deterministicReport.summary,
    timeline: deterministicReport.timeline,
    remediation: deterministicReport.remediation,
    caveats: [...new Set([
      'This v1 run uses a synthetic incident fixture; it contains no production or customer data.',
      ...(run.hypotheses.some((hypothesis) => hypothesis.status === 'failed')
        ? ['At least one hypothesis agent degraded during search; unaffected agents still completed and the report is based only on evidence that was actually retrieved.']
        : []),
      adapterCaveat,
      reconcilerCaveat,
    ])],
  };
}
