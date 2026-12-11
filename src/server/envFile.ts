import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ALLOWED_KEYS = new Set(['ARCHIL_API_KEY', 'ARCHIL_REGION', 'ARCHIL_DISK_ID']);

export function defaultArchilEnvPath(): string {
  return join(homedir(), '.config', 'incident-lens', 'archil.env');
}

export function loadArchilEnvFile(
  path = defaultArchilEnvPath(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!existsSync(path)) return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error('archil-env-permissions-invalid: expected owner-only permissions such as 600');
  }
  const lines = readFileSync(path, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const equals = withoutExport.indexOf('=');
    if (equals <= 0) throw new Error('archil-env-parse-error: expected KEY=value lines only');
    const key = withoutExport.slice(0, equals).trim();
    if (!ALLOWED_KEYS.has(key)) throw new Error(`archil-env-key-disallowed: ${key}`);
    let value = withoutExport.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[key] === undefined) env[key] = value;
  }
}
