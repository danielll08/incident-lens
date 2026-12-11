import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const apiOrigin = process.env.INCIDENT_LENS_API_ORIGIN ?? 'http://127.0.0.1:3000';
const outputPath = process.argv[2] ?? '.tmp/incident-lens-run-evidence.json';

async function getJson(path: string): Promise<unknown> {
  const response = await fetch(`${apiOrigin}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`capture-http-${String(response.status)} for ${path}`);
  return response.json() as Promise<unknown>;
}

async function currentCommit(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { timeout: 5_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const [health, incident, latest] = await Promise.all([
  getJson('/api/health'),
  getJson('/api/incident'),
  getJson('/api/investigations/latest').catch((error: unknown) => ({ captureError: error instanceof Error ? error.message : 'unknown error' })),
]);
const sourceCommit = await currentCommit();
const payload = {
  capturedAt: new Date().toISOString(),
  sourceCommit,
  apiOrigin,
  note: 'Local API capture. Contains synthetic incident data and no provider credentials.',
  health,
  incident,
  latest,
};
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ outputPath, capturedAt: payload.capturedAt }, null, 2));
