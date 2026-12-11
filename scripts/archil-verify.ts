import { Archil } from 'disk';
import { HYPOTHESES, type HypothesisId, type HypothesisResult } from '../src/shared/contract.js';
import { loadArchilEnvFile } from '../src/server/envFile.js';
import { generateIncidentCorpus, incidentCorpusRevision } from '../src/server/evidence/corpus.js';
import { readArchilRuntimeConfig } from '../src/server/evidence/archilStore.js';
import {
  archilControlPlaneBaseUrl,
  archilS3BaseUrl,
  checkpointName,
  encodeS3Key,
  hypothesisBranchName,
  requireSupportedArchilRegion,
} from '../src/server/evidence/archilHelpers.js';

const RAW_FETCH_TIMEOUT_MS = 10_000;
const DIFF_MAX_PAGES = 20;
const DIFF_OVERALL_DEADLINE_MS = 45_000;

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

function usage(): string {
  return 'Usage: npm run archil:verify -- --run-id <investigation-run-id>';
}

function parseRunId(argv: readonly string[]): string {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--run-id') continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing --run-id value\n${usage()}`);
    return value;
  }
  throw new Error(`missing required run id\n${usage()}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseJsonObject(raw: Uint8Array, label: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as unknown;
  if (!isRecord(parsed)) throw new Error(`archil-verify-malformed: ${label} is not a JSON object`);
  return parsed;
}

function citationVerified(citation: HypothesisResult['citations'][number], corpusLines: ReadonlyMap<string, readonly string[]>): boolean {
  const lines = corpusLines.get(citation.filePath);
  if (lines === undefined) return false;
  const line = lines[citation.line - 1]?.trim();
  if (line === undefined || line === '') return false;
  const excerpt = citation.excerpt.trim().replace(/…$/u, '');
  return excerpt !== '' && line.includes(excerpt);
}

async function fetchCheckpointDiff(
  diskId: string,
  region: string,
  apiKey: string,
  fromCheckpoint: string,
  toCheckpoint: string,
): Promise<readonly string[]> {
  const baseUrl = archilControlPlaneBaseUrl(region);
  const paths = new Set<string>();
  let continuationToken: string | null = null;
  let retryCount = 0;
  let pageCount = 0;
  const deadline = Date.now() + DIFF_OVERALL_DEADLINE_MS;

  while (true) {
    if (Date.now() > deadline) throw new Error('archil-verify-diff-deadline-exceeded');
    if (pageCount >= DIFF_MAX_PAGES) throw new Error('archil-verify-diff-page-cap-exceeded');
    const query = new URLSearchParams({ 'max-keys': '1000' });
    if (continuationToken !== null) query.set('continuation-token', continuationToken);
    const url = `${baseUrl}/api/disks/${encodeURIComponent(diskId)}/checkpoints/${encodeURIComponent(fromCheckpoint)}/diff/${encodeURIComponent(toCheckpoint)}?${query.toString()}`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS),
    });
    if (response.status === 503 && retryCount < 8 && Date.now() < deadline) {
      retryCount += 1;
      await sleep(500 * retryCount);
      continue;
    }
    if (!response.ok) throw new Error(`archil-verify-diff-failed: HTTP ${String(response.status)}`);
    const payload = (await response.json()) as CheckpointDiffResponseWire;
    if (payload.success !== true || payload.data === undefined || !Array.isArray(payload.data.entries)) {
      throw new Error('archil-verify-diff-malformed: missing success/data/entries envelope');
    }
    pageCount += 1;
    for (const entry of payload.data.entries) {
      if (!isRecord(entry)) throw new Error('archil-verify-diff-malformed: non-object entry');
      const candidate = entry as CheckpointDiffEntryWire;
      if (typeof candidate.path !== 'string') throw new Error('archil-verify-diff-malformed: entry path missing');
      paths.add(candidate.path);
    }
    const next = payload.data.next;
    if (typeof next !== 'string' || next.length === 0) break;
    if (next === continuationToken) throw new Error('archil-verify-diff-malformed: repeated continuation token');
    continuationToken = next;
  }
  return [...paths].sort();
}

loadArchilEnvFile();
const runId = parseRunId(process.argv.slice(2));
const config = readArchilRuntimeConfig();
if (!config.smokeOptIn) {
  throw new Error('archil-smoke-not-authorized: set ARCHIL_SMOKE_OPT_IN=1 only after explicit user approval');
}
if (typeof process.env.ARCHIL_API_KEY !== 'string' || process.env.ARCHIL_API_KEY === '') {
  throw new Error('archil-config-missing: ARCHIL_API_KEY is required for verification; never print or commit it');
}
const apiKey = process.env.ARCHIL_API_KEY;
const region = requireSupportedArchilRegion(config.region);
const client = new Archil({ apiKey, region, timeout: 30 });
const disk = await (async () => {
  if (config.diskId !== null && config.diskId !== '') return client.disks.get(config.diskId);
  const matches = (await client.disks.list({ name: 'incident-lens-evidence' })).filter((candidate) => candidate.name === 'incident-lens-evidence');
  if (matches.length !== 1) throw new Error(`archil-verify-target-not-found: expected exactly one incident-lens-evidence disk, found ${String(matches.length)}`);
  const match = matches[0];
  if (match === undefined) throw new Error('archil-verify-target-not-found: smoke disk missing');
  return match;
})();

const expectedRevision = incidentCorpusRevision();
const revisionObject = parseJsonObject(await disk.getObject('incident-lens-fixture-version.json'), 'fixture revision');
if (revisionObject.revision !== expectedRevision) {
  throw new Error(`archil-verify-fixture-revision-mismatch: expected ${expectedRevision}`);
}

const artifactKeys = [
  `investigations/${runId}/final-report.json`,
  ...HYPOTHESES.map((hypothesis) => `investigations/${runId}/${hypothesis.id}.json`),
];
const artifactResults = [] as Array<Record<string, unknown>>;
const artifactTextByKey = new Map<string, string>();
const hypotheses = new Map<HypothesisId, HypothesisResult>();
for (const key of artifactKeys) {
  const raw = await disk.getObject(key);
  artifactTextByKey.set(key, Buffer.from(raw).toString('utf8'));
  const parsed = parseJsonObject(raw, key);
  const hypothesisId = parsed.id;
  if (key.endsWith('final-report.json')) {
    if (!Array.isArray(parsed.timeline) || !Array.isArray(parsed.remediation)) {
      throw new Error('archil-verify-malformed: final report lacks timeline/remediation arrays');
    }
    artifactResults.push({ key, present: true, shape: 'final-report' });
  } else {
    if (typeof hypothesisId !== 'string' || !key.endsWith(`${hypothesisId}.json`)) {
      throw new Error(`archil-verify-malformed: hypothesis id does not match artifact key ${key}`);
    }
    hypotheses.set(hypothesisId as HypothesisId, parsed as unknown as HypothesisResult);
    artifactResults.push({ key, present: true, shape: 'hypothesis', hypothesisId });
  }
}

const branches = await disk.listBranches();
const branchResults = [] as Array<Record<string, unknown>>;
for (const hypothesis of HYPOTHESES) {
  const branchName = hypothesisBranchName(runId, hypothesis.id);
  const branch = branches.find((candidate) => candidate.branch_name === branchName);
  if (branch === undefined) throw new Error(`archil-verify-branch-missing: ${branchName}`);
  const key = `investigations/${runId}/${hypothesis.id}.json`;
  const url = `${archilS3BaseUrl(region)}/${encodeURIComponent(disk.id)}.${encodeURIComponent(branchName)}/${encodeS3Key(key)}`;
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`archil-verify-branch-artifact-failed: HTTP ${String(response.status)} for ${branchName}`);
  const branchText = await response.text();
  const rootText = artifactTextByKey.get(key);
  if (rootText === undefined) throw new Error(`archil-verify-root-artifact-missing: ${key}`);
  if (branchText !== rootText) throw new Error(`archil-verify-branch-artifact-content-mismatch: ${branchName}`);
  const parsed = JSON.parse(branchText) as { id?: unknown };
  if (parsed.id !== hypothesis.id) throw new Error(`archil-verify-branch-artifact-mismatch: ${branchName}`);
  branchResults.push({ hypothesisId: hypothesis.id, branchName, artifactKey: key, readable: true, exactContentVerified: true });
}

const corpusLines = new Map(generateIncidentCorpus().map((file) => [file.path, file.content.split('\n')] as const));
let citationsChecked = 0;
let citationsVerified = 0;
for (const hypothesis of HYPOTHESES) {
  const result = hypotheses.get(hypothesis.id);
  if (result === undefined) throw new Error(`archil-verify-hypothesis-artifact-missing: ${hypothesis.id}`);
  for (const citation of result.citations) {
    citationsChecked += 1;
    if (citationVerified(citation, corpusLines)) citationsVerified += 1;
  }
}
if (citationsChecked === 0 || citationsVerified !== citationsChecked) {
  throw new Error(`archil-verify-citation-mismatch: ${String(citationsVerified)}/${String(citationsChecked)} citations matched local fixture lines`);
}

const baseCheckpoint = checkpointName('cp-base', runId);
const finalCheckpoint = checkpointName('cp-final', runId);
const diffPaths = await fetchCheckpointDiff(disk.id, region, apiKey, baseCheckpoint, finalCheckpoint);
const missingDiffArtifacts = artifactKeys.filter((key) => !diffPaths.includes(key));
if (missingDiffArtifacts.length > 0) {
  throw new Error(`archil-verify-diff-missing-artifacts: ${missingDiffArtifacts.join(', ')}`);
}

console.log(JSON.stringify({
  diskId: disk.id,
  diskName: disk.name,
  region,
  runId,
  fixtureRevisionVerified: true,
  artifactResults,
  branchResults,
  citations: { checked: citationsChecked, verified: citationsVerified },
  checkpoints: { base: baseCheckpoint, final: finalCheckpoint },
  diff: { entryCount: diffPaths.length, artifactKeysVerified: artifactKeys.length, paths: diffPaths },
  credentialsPrinted: false,
}, null, 2));
