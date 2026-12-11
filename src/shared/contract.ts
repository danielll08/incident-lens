/**
 * Shared contract between the Incident Lens client, server, investigation
 * engine and tests. Single file with zero relative imports so it typechecks
 * identically under bundler and NodeNext module resolution.
 */

export const CONTRACT_VERSION = 1;

export type AdapterMode = 'mock' | 'archil';

export type EvidenceFileKind = 'log' | 'deploy' | 'metric' | 'trace' | 'runbook';

export interface EvidenceFileSummary {
  readonly path: string;
  readonly bytes: number;
  readonly kind: EvidenceFileKind;
}

export interface IncidentSummary {
  readonly id: string;
  readonly title: string;
  readonly severity: string;
  readonly startedAt: string;
  readonly summary: string;
  readonly services: readonly string[];
  readonly checkout5xxPeakRate: number;
  readonly evidenceFiles: readonly EvidenceFileSummary[];
  readonly totalBytes: number;
}

export type HypothesisId =
  | 'bad-deploy'
  | 'database-saturation'
  | 'cache-failure'
  | 'provider-failure';

export interface HypothesisDefinition {
  readonly id: HypothesisId;
  readonly title: string;
  readonly shortTitle: string;
  readonly question: string;
}

export const HYPOTHESES: readonly HypothesisDefinition[] = [
  {
    id: 'bad-deploy',
    title: 'Bad deploy or feature flag',
    shortTitle: 'Bad deploy',
    question: 'Did the payments rollout introduce the failure path?',
  },
  {
    id: 'database-saturation',
    title: 'Database connection saturation',
    shortTitle: 'Database saturation',
    question: 'Is Postgres pool exhaustion the cause or the mechanism?',
  },
  {
    id: 'cache-failure',
    title: 'Cache or Redis failure',
    shortTitle: 'Cache failure',
    question: 'Did cache latency cascade into checkout failures?',
  },
  {
    id: 'provider-failure',
    title: 'Downstream payment provider failure',
    shortTitle: 'Provider failure',
    question: 'Is the payment provider timing out underneath us?',
  },
];

export type HypothesisStatus = 'queued' | 'searching' | 'citing' | 'concluded' | 'failed';

export interface EvidenceCitation {
  readonly id: string;
  readonly hypothesisId: HypothesisId;
  readonly filePath: string;
  readonly line: number;
  readonly excerpt: string;
  readonly weight: 'strong' | 'moderate' | 'weak';
  readonly note: string;
  readonly observedAt?: string;
}

export interface HypothesisResult {
  readonly id: HypothesisId;
  readonly title: string;
  readonly shortTitle: string;
  readonly question: string;
  readonly status: HypothesisStatus;
  readonly score: number;
  readonly confidenceLabel: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly citations: readonly EvidenceCitation[];
  readonly searchesTotal: number;
  readonly searchesCompleted: number;
  readonly startedAt?: string;
  readonly concludedAt?: string;
  readonly rejectedReason?: string;
}

export type InvestigationStatus = 'running' | 'reconciling' | 'complete' | 'failed';

export type OperationKind =
  | 'write_bundle'
  | 'checkpoint'
  | 'branch'
  | 'grep'
  | 'exec'
  | 'synthesize'
  | 'diff';

export interface OperationLogEntry {
  readonly id: string;
  readonly kind: OperationKind;
  readonly label: string;
  readonly mode: AdapterMode;
  readonly status: 'queued' | 'running' | 'complete' | 'failed' | 'simulated';
  readonly estimatedCostUsd: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly details?: string;
}

export interface TimelineEvent {
  readonly at: string;
  readonly title: string;
  readonly detail: string;
  readonly citationIds: readonly string[];
}

export interface RemediationStep {
  readonly order: number;
  readonly title: string;
  readonly detail: string;
}

export type ModelInitiatingCause =
  | 'payments_settlement_deploy'
  | 'database_saturation'
  | 'cache_failure'
  | 'provider_failure'
  | 'inconclusive';

export type ModelFirstAction =
  | 'disable_or_rollback_settlement'
  | 'drain_workers'
  | 'collect_evidence'
  | 'pause_or_protect_cache'
  | 'other';

export type RedHerringHypothesis =
  | 'bad_deploy'
  | 'database_saturation'
  | 'cache_failure'
  | 'provider_failure';

export interface CausalVerdict {
  readonly chainConfirmed: boolean;
  readonly initiatingCause: ModelInitiatingCause;
  readonly postgresPoolIsDownstreamMechanism: boolean;
  readonly checkoutImpactConfirmed: boolean;
  readonly firstAction: ModelFirstAction;
  readonly redHerringsExcluded: readonly RedHerringHypothesis[];
}

export interface IncidentReport {
  readonly rootCause: string;
  readonly confidence: number;
  readonly summary: string;
  readonly timeline: readonly TimelineEvent[];
  readonly remediation: readonly RemediationStep[];
  readonly caveats: readonly string[];
  readonly causalVerdict?: CausalVerdict;
}

export interface InvestigationRun {
  readonly id: string;
  readonly incidentId: string;
  readonly adapterMode: AdapterMode;
  readonly status: InvestigationStatus;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly hypotheses: readonly HypothesisResult[];
  readonly operations: readonly OperationLogEntry[];
  readonly report?: IncidentReport;
  readonly error?: string;
}

export interface AdapterUsageSnapshot {
  readonly toolCallsUsed: number;
  readonly toolCallCap: number | null;
  readonly estimatedCostUsd: number;
}

export interface EvidenceFileContent {
  readonly path: string;
  readonly bytes: number;
  readonly kind: EvidenceFileKind;
  readonly content: string;
}

export interface IncidentOverview {
  readonly incident: IncidentSummary;
  readonly adapterMode: AdapterMode;
  readonly adapterUsage: AdapterUsageSnapshot;
  readonly latestRun: InvestigationRun | null;
}

export function hypothesisById(id: HypothesisId): HypothesisDefinition {
  const found = HYPOTHESES.find((hypothesis) => hypothesis.id === id);
  if (found === undefined) throw new Error(`unknown hypothesis id: ${id}`);
  return found;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
