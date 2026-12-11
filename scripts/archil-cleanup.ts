import { Archil, ArchilError } from 'disk';
import { loadArchilEnvFile } from '../src/server/envFile.js';
import { incidentCorpusRevision } from '../src/server/evidence/corpus.js';
import { readArchilRuntimeConfig } from '../src/server/evidence/archilStore.js';
import { requireSupportedArchilRegion } from '../src/server/evidence/archilHelpers.js';

interface CleanupArgs {
  readonly diskId: string | null;
  readonly diskName: string | null;
  readonly confirmDelete: boolean;
}

function usage(): string {
  return 'Usage: npm run archil:cleanup -- --name incident-lens-evidence [--confirm-delete] OR npm run archil:cleanup -- --disk-id <id> [--confirm-delete]';
}

function parseArgs(argv: readonly string[]): CleanupArgs {
  let diskId: string | null = null;
  let diskName: string | null = null;
  let confirmDelete = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--confirm-delete') {
      confirmDelete = true;
    } else if (arg === '--disk-id') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`missing --disk-id value\n${usage()}`);
      diskId = value;
      index += 1;
    } else if (arg === '--name') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`missing --name value\n${usage()}`);
      diskName = value;
      index += 1;
    } else {
      throw new Error(`unknown argument ${arg ?? ''}\n${usage()}`);
    }
  }
  if ((diskId === null) === (diskName === null)) throw new Error(`choose exactly one disk selector\n${usage()}`);
  return { diskId, diskName, confirmDelete };
}

function assertIncidentLensDiskName(name: string): void {
  if (name !== 'incident-lens-evidence' && !name.startsWith('incident-lens-smoke-')) {
    throw new Error(`cleanup-target-name-refused: ${name} is not an Incident Lens smoke disk name`);
  }
}

loadArchilEnvFile();
const args = parseArgs(process.argv.slice(2));
const config = readArchilRuntimeConfig();
if (!config.smokeOptIn) {
  throw new Error('archil-smoke-not-authorized: set ARCHIL_SMOKE_OPT_IN=1 only after explicit user approval');
}
if (typeof process.env.ARCHIL_API_KEY !== 'string' || process.env.ARCHIL_API_KEY === '') {
  throw new Error('archil-config-missing: ARCHIL_API_KEY is required for cleanup; never print or commit it');
}
const region = requireSupportedArchilRegion(config.region);
const client = new Archil({ apiKey: process.env.ARCHIL_API_KEY, region, timeout: 30 });

const disk = args.diskId !== null
  ? await client.disks.get(args.diskId)
  : await (async () => {
      const matches = (await client.disks.list({ name: args.diskName ?? '' })).filter((candidate) => candidate.name === args.diskName);
      if (matches.length === 0) throw new Error(`cleanup-target-not-found: no disk named ${args.diskName ?? ''}`);
      if (matches.length > 1) throw new Error(`cleanup-target-ambiguous: ${String(matches.length)} disks named ${args.diskName ?? ''}; use --disk-id`);
      const match = matches[0];
      if (match === undefined) throw new Error(`cleanup-target-not-found: no disk named ${args.diskName ?? ''}`);
      return match;
    })();

assertIncidentLensDiskName(disk.name);
const versionKey = 'incident-lens-fixture-version.json';
const versionMetadata = await disk.headObject(versionKey);
if (versionMetadata === null) {
  throw new Error('cleanup-target-unverified: fixture revision marker is missing; refusing deletion of an unverified disk');
}
const versionRaw = await disk.getObject(versionKey);
const parsed = JSON.parse(Buffer.from(versionRaw).toString('utf8')) as { revision?: unknown };
const expectedRevision = incidentCorpusRevision();
if (parsed.revision !== expectedRevision) {
  throw new Error(`cleanup-target-unverified: fixture revision ${String(parsed.revision)} does not match current synthetic revision ${expectedRevision}`);
}

const result: Record<string, unknown> = {
  diskId: disk.id,
  diskName: disk.name,
  region,
  fixtureRevisionVerified: true,
  dryRun: !args.confirmDelete,
  deleted: false,
  verifiedGone: false,
};
if (args.confirmDelete) {
  await disk.delete();
  result.deleted = true;
  try {
    await client.disks.get(disk.id);
  } catch (error) {
    if (error instanceof ArchilError && error.status === 404) result.verifiedGone = true;
    else throw error;
  }
}
console.log(JSON.stringify(result, null, 2));
