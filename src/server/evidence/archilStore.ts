import { randomUUID } from 'node:crypto';
import { Archil, ArchilError, type Disk } from 'disk';
import type { HypothesisId } from '../../shared/contract.js';
import { generateIncidentCorpus, incidentCorpusRevision } from './corpus.js';
import {
  archilControlPlaneBaseUrl,
  archilS3BaseUrl,
  checkpointName,
  encodeS3Key,
  grepGlobsForDirectory,
  hypothesisBranchName,
  requireSupportedArchilRegion,
  sortRemoteMatches,
} from './archilHelpers.js';
import type {
  EvidenceBundleSummary,
  EvidenceLifecycleStore,
  EvidenceUsageEvent,
  EvidenceUsageSnapshot,
  GrepMatch,
  GrepOptions,
  InvestigationArtifact,
  InvestigationDiffSummary,
  InvestigationLifecycleStart,
  LifecycleMetering,
} from './store.js';

export interface ArchilRuntimeConfig {
  readonly apiKeyPresent: boolean;
  readonly region: string | null;
  readonly diskId: string | null;
  readonly maxSmokeToolCalls: number;
  readonly maxBundleBytes: number;
  readonly smokeOptIn: boolean;
  readonly strictSmoke: boolean;
}

interface CheckpointDiffEntryWire {
  readonly path?: unknown;
  readonly change?: unknown;
}

interface CheckpointDiffPageWire {
  readonly entries?: unknown;
  readonly next?: unknown;
}

interface CheckpointDiffResponseWire {
  readonly success?: unknown;
  readonly data?: CheckpointDiffPageWire;
}

interface GrepMatchWire {
  readonly file?: unknown;
  readonly line?: unknown;
  readonly text?: unknown;
}

interface GrepResultWire {
  readonly matches?: unknown;
  readonly stoppedReason?: unknown;
  readonly filesScanned?: unknown;
  readonly containersDispatched?: unknown;
  readonly computeSecondsUsed?: unknown;
  readonly durationMs?: unknown;
}

interface GrepResponseWire {
  readonly success?: unknown;
  readonly data?: GrepResultWire;
  readonly error?: unknown;
}

interface ParsedRemoteGrepMatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

interface ParsedRemoteGrepResult {
  readonly matches: readonly ParsedRemoteGrepMatch[];
  readonly stoppedReason: string;
  readonly filesScanned: number;
  readonly containersDispatched: number;
  readonly computeSecondsUsed: number;
  readonly durationMs: number;
}

const ARCHIL_TOOL_CALL_COST_USD = 0.00005;
const SERVER_SIDE_MATCH_CAP = 256;
const RAW_FETCH_TIMEOUT_MS = 10_000;
const DIFF_OVERALL_DEADLINE_MS = 45_000;
const DIFF_MAX_PAGES = 20;

export function readArchilRuntimeConfig(env: NodeJS.ProcessEnv = process.env): ArchilRuntimeConfig {
  const maxSmokeToolCallsRaw = Number(env['ARCHIL_MAX_SMOKE_TOOL_CALLS'] ?? '19');
  const maxBundleBytesRaw = Number(env['ARCHIL_MAX_BUNDLE_BYTES'] ?? String(25 * 1024 * 1024));
  return {
    apiKeyPresent: typeof env['ARCHIL_API_KEY'] === 'string' && env['ARCHIL_API_KEY'].length > 0,
    region: env['ARCHIL_REGION'] ?? null,
    diskId: env['ARCHIL_DISK_ID'] ?? null,
    maxSmokeToolCalls: Number.isInteger(maxSmokeToolCallsRaw) && maxSmokeToolCallsRaw > 0 ? maxSmokeToolCallsRaw : 19,
    maxBundleBytes: Number.isInteger(maxBundleBytesRaw) && maxBundleBytesRaw > 0 ? maxBundleBytesRaw : 25 * 1024 * 1024,
    smokeOptIn: env['ARCHIL_SMOKE_OPT_IN'] === '1',
    strictSmoke: env['ARCHIL_SMOKE_STRICT'] === '1',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class ArchilEvidenceStore implements EvidenceLifecycleStore {
  readonly mode = 'archil' as const;

  private clientValue: Archil | null = null;
  private diskPromise: Promise<Disk> | null = null;
  private corpusPaths: readonly string[] = [];
  private toolCallsUsed = 0;
  private readonly usageEventLog: EvidenceUsageEvent[] = [];
  private readonly branchNamesByRun = new Map<string, Record<HypothesisId, string>>();

  constructor(
    private readonly config: ArchilRuntimeConfig,
    private readonly apiKey: string | undefined = process.env.ARCHIL_API_KEY,
  ) {}

  async prepareBundle(): Promise<EvidenceBundleSummary> {
    const files = generateIncidentCorpus();
    const totalBytes = files.reduce((total, file) => total + Buffer.byteLength(file.content, 'utf8'), 0);
    if (totalBytes > this.config.maxBundleBytes) {
      throw new Error('archil-bundle-cap-exceeded: synthetic evidence bundle exceeds ARCHIL_MAX_BUNDLE_BYTES');
    }

    const disk = await this.resolveDisk();
    const revision = incidentCorpusRevision(files);
    const fixtureVersionKey = 'incident-lens-fixture-version.json';
    const existingVersion = await disk.headObject(fixtureVersionKey);
    if (existingVersion !== null) {
      const raw = await disk.getObject(fixtureVersionKey);
      let remoteRevision: string | null = null;
      try {
        const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as { revision?: unknown };
        remoteRevision = typeof parsed.revision === 'string' ? parsed.revision : null;
      } catch {
        remoteRevision = null;
      }
      if (remoteRevision !== revision) {
        throw new Error(`archil-fixture-revision-conflict: disk already contains fixture revision ${remoteRevision ?? 'unknown'}, not ${revision}`);
      }
    }
    for (const file of files) {
      const metadata = await disk.headObject(file.path);
      if (metadata === null) continue;
      const remote = await disk.getObject(file.path);
      if (Buffer.from(remote).toString('utf8') !== file.content) {
        throw new Error(`archil-fixture-collision: ${file.path} already exists on the shared disk with different bytes; refusing to overwrite evidence used by another version`);
      }
    }
    const writes = [
      ...files.map((file) => ({ key: file.path, content: file.content, contentType: 'text/plain; charset=utf-8' })),
      { key: 'manifest.json', content: `${JSON.stringify(files.map((file) => file.path), null, 2)}\n`, contentType: 'application/json; charset=utf-8' },
      {
        key: fixtureVersionKey,
        content: `${JSON.stringify({ fixture: 'incident-lens-synthetic-v1', revision }, null, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
      },
    ];
    for (let index = 0; index < writes.length; index += 4) {
      await Promise.all(
        writes.slice(index, index + 4).map((write) => disk.putObject(write.key, write.content, write.contentType)),
      );
    }
    this.corpusPaths = files.map((file) => file.path).sort();
    return {
      files: files.map((file) => ({
        path: file.path,
        bytes: Buffer.byteLength(file.content, 'utf8'),
        kind: file.kind,
      })),
      totalBytes,
    };
  }

  async grep(options: GrepOptions): Promise<readonly GrepMatch[]> {
    if ((options.contextBefore ?? 0) !== 0 || (options.contextAfter ?? 0) !== 0) {
      throw new Error('archil-grep-context-unsupported: v1 uses zero-context matches for deterministic citations');
    }
    if (this.corpusPaths.length === 0) {
      throw new Error('archil-bundle-not-prepared: prepareBundle must complete before grep');
    }
    const globs = grepGlobsForDirectory(options.directory, this.corpusPaths);
    if (globs === undefined || globs.length === 0) return [];

    const disk = await this.resolveDisk();
    this.consumeToolCall('grep', options.meteringId);
    const result = await this.postGrepOnce(disk, {
      directory: '',
      recursive: true,
      pattern: options.pattern,
      maxResults: SERVER_SIDE_MATCH_CAP,
      maxDurationSeconds: 20,
      concurrency: 4,
      ignoreCase: options.ignoreCase ?? false,
      globs: [...globs],
    });
    if (result.stoppedReason !== 'completed') {
      throw new Error(`archil-grep-${result.stoppedReason}: evidence search did not complete reliably`);
    }
    console.info(
      `[archil] grep complete files=${String(result.filesScanned)} containers=${String(result.containersDispatched)} computeSeconds=${result.computeSecondsUsed.toFixed(3)} durationMs=${String(result.durationMs)}`,
    );
    return sortRemoteMatches(result.matches, options.maxResults ?? 50).map((match) => ({
      filePath: match.file,
      line: match.line,
      text: match.text,
      before: [],
      after: [],
    }));
  }

  async beginInvestigation(
    runId: string,
    hypothesisIds: readonly HypothesisId[],
    metering?: LifecycleMetering,
  ): Promise<InvestigationLifecycleStart> {
    const disk = await this.resolveDisk();
    const baseCheckpoint = checkpointName('cp-base', runId);
    await this.createCheckpoint(disk, baseCheckpoint, metering?.checkpointOperationId);

    const branchEntries = await Promise.all(
      hypothesisIds.map(async (hypothesisId) => {
        const name = hypothesisBranchName(runId, hypothesisId);
        await this.createBranchWithRetry(disk, name, baseCheckpoint, randomUUID());
        return [hypothesisId, name] as const;
      }),
    );
    const branchNames = Object.fromEntries(branchEntries) as Record<HypothesisId, string>;
    this.branchNamesByRun.set(runId, branchNames);
    return { checkpointName: baseCheckpoint, branchNames };
  }

  async finishInvestigation(
    runId: string,
    artifacts: readonly InvestigationArtifact[],
    metering?: LifecycleMetering,
  ): Promise<InvestigationDiffSummary> {
    const disk = await this.resolveDisk();
    const branchNames = this.branchNamesByRun.get(runId) ?? ({} as Record<HypothesisId, string>);
    const branchArtifacts = artifacts.filter((artifact) => artifact.hypothesisId !== undefined);
    const mirrorBranches = async (): Promise<{ readonly errors: readonly string[]; readonly written: number }> => {
      const results = await Promise.all(
        branchArtifacts.map(async (artifact) => {
          const hypothesisId = artifact.hypothesisId;
          if (hypothesisId === undefined) return 'unknown: missing hypothesis id';
          const branchName = branchNames[hypothesisId];
          if (branchName === undefined) return `${hypothesisId}: no branch recorded`;
          try {
            await this.putBranchObject(disk, branchName, artifact.key, artifact.content);
            return null;
          } catch (error) {
            return `${hypothesisId}: ${errorMessage(error)}`;
          }
        }),
      );
      const errors = results.filter((failure): failure is string => failure !== null);
      return { errors, written: results.length - errors.length };
    };

    await Promise.all(
      artifacts.map((artifact) => disk.putObject(artifact.key, artifact.content, 'application/json')),
    );

    const finalCheckpoint = checkpointName('cp-final', runId);
    await this.createCheckpoint(disk, finalCheckpoint, metering?.checkpointOperationId);
    const baseCheckpoint = checkpointName('cp-base', runId);
    let diff: readonly string[];
    try {
      diff = await this.fetchCheckpointDiff(disk, baseCheckpoint, finalCheckpoint);
    } catch (error) {
      if (this.config.strictSmoke) throw error;
      const branchMirrors = await mirrorBranches();
      return {
        checkpointName: finalCheckpoint,
        entryCount: 0,
        paths: [],
        unavailableReason: errorMessage(error),
        branchMirrorsWritten: branchMirrors.written,
        ...(branchMirrors.errors.length > 0 ? { branchMirrorErrors: branchMirrors.errors } : {}),
      };
    }
    const branchMirrors = await mirrorBranches();
    if (this.config.strictSmoke && branchMirrors.errors.length > 0) {
      throw new Error(`archil-branch-mirror-failed: ${branchMirrors.errors.join('; ')}`);
    }
    return {
      checkpointName: finalCheckpoint,
      entryCount: diff.length,
      paths: diff,
      branchMirrorsWritten: branchMirrors.written,
      ...(branchMirrors.errors.length > 0 ? { branchMirrorErrors: branchMirrors.errors } : {}),
    };
  }

  usageSnapshot(): EvidenceUsageSnapshot {
    return {
      toolCallsUsed: this.toolCallsUsed,
      toolCallCap: this.config.maxSmokeToolCalls,
      estimatedCostUsd: this.toolCallsUsed * ARCHIL_TOOL_CALL_COST_USD,
    };
  }

  usageEvents(): readonly EvidenceUsageEvent[] {
    return [...this.usageEventLog];
  }

  strictSmoke(): boolean {
    return this.config.strictSmoke;
  }

  private requireApiKey(): string {
    if (!this.config.smokeOptIn) {
      throw new Error('archil-smoke-not-authorized: set ARCHIL_SMOKE_OPT_IN=1 only after explicit user approval');
    }
    if (typeof this.apiKey !== 'string' || this.apiKey.length === 0) {
      throw new Error('archil-config-missing: ARCHIL_API_KEY is required for the Archil evidence adapter');
    }
    return this.apiKey;
  }

  private client(): Archil {
    if (this.clientValue === null) {
      this.clientValue = new Archil({
        apiKey: this.requireApiKey(),
        region: requireSupportedArchilRegion(this.config.region),
        timeout: 30,
      });
    }
    return this.clientValue;
  }

  private resolveDisk(): Promise<Disk> {
    if (this.diskPromise === null) {
      this.diskPromise = (async () => {
        const client = this.client();
        if (this.config.diskId !== null && this.config.diskId !== '') {
          return client.disks.get(this.config.diskId);
        }
        const existing = await client.disks.list({ name: 'incident-lens-evidence' });
        const matches = existing.filter((disk) => disk.name === 'incident-lens-evidence');
        if (matches.length > 1) {
          throw new Error(`archil-disk-target-ambiguous: ${String(matches.length)} disks are named incident-lens-evidence; set ARCHIL_DISK_ID explicitly`);
        }
        const reusable = matches[0];
        if (reusable !== undefined) return reusable;
        const created = await client.disks.create({ name: 'incident-lens-evidence' });
        return created.disk;
      })();
    }
    return this.diskPromise;
  }

  private consumeToolCall(operation: string, meteringId?: string): void {
    if (this.toolCallsUsed + 1 > this.config.maxSmokeToolCalls) {
      throw new Error(`archil-tool-call-budget-exceeded: refusing ${operation} beyond ARCHIL_MAX_SMOKE_TOOL_CALLS`);
    }
    this.toolCallsUsed += 1;
    this.usageEventLog.push({
      operation,
      ...(meteringId === undefined ? {} : { meteringId }),
      costUsd: ARCHIL_TOOL_CALL_COST_USD,
      at: new Date().toISOString(),
    });
  }

  private validateCheckpointSupport(disk: Disk): void {
    if (disk.capabilities !== undefined && !disk.capabilities.includes('checkpoints')) {
      throw new Error('archil-checkpoints-unsupported: selected disk does not advertise checkpoint capability');
    }
  }

  private async createCheckpoint(disk: Disk, name: string, meteringId?: string): Promise<void> {
    this.validateCheckpointSupport(disk);
    this.consumeToolCall('checkpoint', meteringId);
    const result = await disk.exec(`archil checkpoints create /mnt/archil ${name}`);
    if (result.exitCode !== 0) {
      throw new Error(`archil-checkpoint-failed: exec exited ${String(result.exitCode)} for ${name}`);
    }
  }

  private async createBranchWithRetry(
    disk: Disk,
    name: string,
    fromCheckpoint: string,
    idempotencyKey: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await disk.createBranch({ name, fromCheckpoint, idempotencyKey });
        return;
      } catch (error) {
        const retryable = error instanceof ArchilError && error.status === 409;
        if (!retryable || attempt === 5) throw error;
        await sleep(250 * (attempt + 1));
      }
    }
  }

  private async postGrepOnce(
    disk: Disk,
    body: {
      readonly directory: string;
      readonly recursive: boolean;
      readonly pattern: string;
      readonly maxResults: number;
      readonly maxDurationSeconds: number;
      readonly concurrency: number;
      readonly ignoreCase: boolean;
      readonly globs: readonly string[];
    },
  ): Promise<ParsedRemoteGrepResult> {
    const region = requireSupportedArchilRegion(this.config.region);
    const url = `${archilControlPlaneBaseUrl(region)}/api/disks/${encodeURIComponent(disk.id)}/grep`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.requireApiKey()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`archil-grep-http-${String(response.status)}: single-attempt evidence search failed`);
    }
    const payload = (await response.json()) as GrepResponseWire;
    if (payload.success !== true || payload.data === undefined || !Array.isArray(payload.data.matches)) {
      throw new Error('archil-grep-malformed: missing success/data/matches envelope');
    }
    if (typeof payload.data.stoppedReason !== 'string') {
      throw new Error('archil-grep-malformed: stoppedReason missing');
    }
    const matches = payload.data.matches.map((value): ParsedRemoteGrepMatch => {
      if (!isRecord(value)) throw new Error('archil-grep-malformed: non-object match');
      const match = value as GrepMatchWire;
      if (typeof match.file !== 'string' || typeof match.text !== 'string' || typeof match.line !== 'number' || !Number.isInteger(match.line)) {
        throw new Error('archil-grep-malformed: match file/line/text missing');
      }
      return { file: match.file, line: match.line, text: match.text };
    });
    const numberField = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
    return {
      matches,
      stoppedReason: payload.data.stoppedReason,
      filesScanned: numberField(payload.data.filesScanned),
      containersDispatched: numberField(payload.data.containersDispatched),
      computeSecondsUsed: numberField(payload.data.computeSecondsUsed),
      durationMs: numberField(payload.data.durationMs),
    };
  }

  private async putBranchObject(disk: Disk, branchName: string, key: string, content: string): Promise<void> {
    const region = requireSupportedArchilRegion(this.config.region);
    const url = `${archilS3BaseUrl(region)}/${encodeURIComponent(disk.id)}.${encodeURIComponent(branchName)}/${encodeS3Key(key)}`;
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${this.requireApiKey()}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: content,
      signal: AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`archil-branch-write-failed: HTTP ${String(response.status)} for ${branchName}`);
    }
  }

  private async fetchCheckpointDiff(disk: Disk, fromCheckpoint: string, toCheckpoint: string): Promise<readonly string[]> {
    const region = requireSupportedArchilRegion(this.config.region);
    const baseUrl = archilControlPlaneBaseUrl(region);
    const paths = new Set<string>();
    let continuationToken: string | null = null;
    let retryCount = 0;
    let pageCount = 0;
    const deadline = Date.now() + DIFF_OVERALL_DEADLINE_MS;

    while (true) {
      if (Date.now() > deadline) throw new Error('archil-diff-deadline-exceeded');
      if (pageCount >= DIFF_MAX_PAGES) throw new Error('archil-diff-page-cap-exceeded');
      const query = new URLSearchParams({ 'max-keys': '1000' });
      if (continuationToken !== null) query.set('continuation-token', continuationToken);
      const url = `${baseUrl}/api/disks/${encodeURIComponent(disk.id)}/checkpoints/${encodeURIComponent(fromCheckpoint)}/diff/${encodeURIComponent(toCheckpoint)}?${query.toString()}`;
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${this.requireApiKey()}` },
        signal: AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS),
      });
      if (response.status === 503 && retryCount < 8 && Date.now() < deadline) {
        retryCount += 1;
        await sleep(500 * retryCount);
        continue;
      }
      if (!response.ok) {
        throw new Error(`archil-diff-failed: HTTP ${String(response.status)}`);
      }
      const payload = (await response.json()) as CheckpointDiffResponseWire;
      if (payload.success !== true || payload.data === undefined || !Array.isArray(payload.data.entries)) {
        throw new Error('archil-diff-malformed: missing success/data/entries envelope');
      }
      pageCount += 1;
      for (const entry of payload.data.entries) {
        if (!isRecord(entry)) throw new Error('archil-diff-malformed: non-object entry');
        const candidate = entry as CheckpointDiffEntryWire;
        if (typeof candidate.path !== 'string') throw new Error('archil-diff-malformed: entry path missing');
        paths.add(candidate.path);
      }
      const next = payload.data.next;
      if (typeof next !== 'string' || next.length === 0) break;
      if (next === continuationToken) throw new Error('archil-diff-malformed: repeated continuation token');
      continuationToken = next;
    }
    return [...paths].sort();
  }
}
