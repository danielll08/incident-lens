import { Archil } from 'disk';
import { loadArchilEnvFile } from '../src/server/envFile.js';
import { readArchilRuntimeConfig } from '../src/server/evidence/archilStore.js';
import { generateIncidentCorpus, incidentCorpusRevision } from '../src/server/evidence/corpus.js';
import { requireSupportedArchilRegion } from '../src/server/evidence/archilHelpers.js';

function clipOutput(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 500);
}

loadArchilEnvFile();
const config = readArchilRuntimeConfig();
if (!config.smokeOptIn) {
  throw new Error('archil-smoke-not-authorized: set ARCHIL_SMOKE_OPT_IN=1 only after explicit user approval');
}
if (typeof process.env.ARCHIL_API_KEY !== 'string' || process.env.ARCHIL_API_KEY === '') {
  throw new Error('archil-config-missing: ARCHIL_API_KEY is required for preflight; never print or commit it');
}

const region = requireSupportedArchilRegion(config.region);
const client = new Archil({ apiKey: process.env.ARCHIL_API_KEY, region, timeout: 30 });
const resolution = await (async () => {
  if (config.diskId !== null && config.diskId !== '') return { disk: await client.disks.get(config.diskId), created: false };
  const existing = await client.disks.list({ name: 'incident-lens-evidence' });
  const matches = existing.filter((candidate) => candidate.name === 'incident-lens-evidence');
  if (matches.length > 1) {
    throw new Error(`archil-preflight-target-ambiguous: ${String(matches.length)} disks are named incident-lens-evidence; set ARCHIL_DISK_ID explicitly`);
  }
  const reusable = matches[0];
  if (reusable !== undefined) return { disk: reusable, created: false };
  const created = await client.disks.create({ name: 'incident-lens-evidence' });
  return { disk: created.disk, created: true };
})();
const disk = resolution.disk;
const corpusFiles = generateIncidentCorpus();
const revision = incidentCorpusRevision(corpusFiles);
const fixtureVersionKey = 'incident-lens-fixture-version.json';
const existingRevision = await disk.headObject(fixtureVersionKey);
if (existingRevision === null) {
  if (!resolution.created) {
    throw new Error('archil-preflight-target-unverified: existing smoke disk has no fixture revision marker; refusing to treat it as a smoke disk');
  }
} else {
  const parsed = JSON.parse(Buffer.from(await disk.getObject(fixtureVersionKey)).toString('utf8')) as { revision?: unknown };
  if (parsed.revision !== revision) {
    throw new Error(`archil-preflight-fixture-revision-conflict: disk has revision ${String(parsed.revision)}, not ${revision}`);
  }
}
if (existingRevision === null) {
  await disk.putObject(
    fixtureVersionKey,
    `${JSON.stringify({ fixture: 'incident-lens-synthetic-v1', revision }, null, 2)}\n`,
    'application/json; charset=utf-8',
  );
}
for (const file of corpusFiles) {
  const metadata = await disk.headObject(file.path);
  if (metadata === null) continue;
  const remote = await disk.getObject(file.path);
  if (Buffer.from(remote).toString('utf8') !== file.content) {
    throw new Error(`archil-preflight-fixture-collision: ${file.path} already exists with different bytes; refusing the smoke target`);
  }
}

const checkpoint = `preflight-${Date.now().toString(36)}`;
const command = [
  'set -eu',
  'printf \'uid=%s\\n\' "$(id -u)"',
  'if ! command -v archil >/dev/null 2>&1; then echo archil-cli-missing >&2; exit 42; fi',
  'printf \'archil=%s\\n\' "$(command -v archil)"',
  `archil checkpoints create /mnt/archil ${checkpoint}`,
  'printf \'checkpoint_create_exit=0\\n\'',
].join('; ');
const result = await disk.exec(command);

console.log(JSON.stringify({
  diskId: disk.id,
  diskName: disk.name,
  region,
  checkpoint,
  execExitCode: result.exitCode,
  checkpointCreateProven: result.exitCode === 0,
  fixtureRevisionMarked: true,
  fixtureCollisionChecked: true,
  diskCreatedByPreflight: resolution.created,
  stdout: clipOutput(result.stdout),
  stderr: clipOutput(result.stderr),
  note: 'This preflight uses one serverless exec call and creates one uniquely named checkpoint on the smoke disk. It never prints credentials.',
}, null, 2));
if (result.exitCode !== 0) process.exitCode = 1;
