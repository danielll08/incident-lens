import type { AdapterMode, EvidenceFileKind, EvidenceFileSummary, HypothesisId } from '../../shared/contract.js';

export interface GrepOptions {
  readonly directory?: string;
  readonly pattern: string;
  readonly maxResults?: number;
  readonly contextBefore?: number;
  readonly contextAfter?: number;
  readonly ignoreCase?: boolean;
  readonly meteringId?: string;
}

export interface GrepMatch {
  readonly filePath: string;
  readonly line: number;
  readonly text: string;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

export interface EvidenceBundleSummary {
  readonly files: readonly EvidenceFileSummary[];
  readonly totalBytes: number;
}

/**
 * The product's Archil seam. The investigation engine only knows this narrow
 * interface: bundle preparation plus high-volume search. The mock implements
 * it against deterministic local fixture files; the real implementation maps
 * the same calls onto an Archil disk and serverless grep/tool calls.
 */
export interface EvidenceStore {
  readonly mode: AdapterMode;
  prepareBundle(): Promise<EvidenceBundleSummary>;
  grep(options: GrepOptions): Promise<readonly GrepMatch[]>;
}



export interface EvidenceUsageSnapshot {
  readonly toolCallsUsed: number;
  readonly toolCallCap: number | null;
  readonly estimatedCostUsd: number;
}

export interface EvidenceUsageEvent {
  readonly operation: string;
  readonly meteringId?: string;
  readonly costUsd: number;
  readonly at: string;
}

export interface LifecycleMetering {
  readonly checkpointOperationId?: string;
}

export interface InvestigationLifecycleStart {
  readonly checkpointName: string;
  readonly branchNames: Readonly<Record<HypothesisId, string>>;
}

export interface InvestigationArtifact {
  readonly key: string;
  readonly content: string;
  readonly hypothesisId?: HypothesisId;
}

export interface InvestigationDiffSummary {
  readonly checkpointName: string;
  readonly entryCount: number;
  readonly paths: readonly string[];
  readonly unavailableReason?: string;
  readonly branchMirrorErrors?: readonly string[];
  readonly branchMirrorsWritten?: number;
}

export interface EvidenceLifecycleStore extends EvidenceStore {
  beginInvestigation(
    runId: string,
    hypothesisIds: readonly HypothesisId[],
    metering?: LifecycleMetering,
  ): Promise<InvestigationLifecycleStart>;
  finishInvestigation(
    runId: string,
    artifacts: readonly InvestigationArtifact[],
    metering?: LifecycleMetering,
  ): Promise<InvestigationDiffSummary>;
  usageSnapshot?(): EvidenceUsageSnapshot;
  usageEvents?(): readonly EvidenceUsageEvent[];
  strictSmoke?(): boolean;
}

export function isEvidenceLifecycleStore(store: EvidenceStore): store is EvidenceLifecycleStore {
  return 'beginInvestigation' in store && 'finishInvestigation' in store;
}

export function evidenceKindForPath(path: string): EvidenceFileKind {
  if (path.startsWith('logs/')) return 'log';
  if (path.startsWith('deploy/')) return 'deploy';
  if (path.startsWith('metrics/')) return 'metric';
  if (path.startsWith('traces/')) return 'trace';
  return 'runbook';
}
