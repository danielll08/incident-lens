import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadArchilEnvFile } from '../src/server/envFile.js';

test('Archil env file loads only allowlisted keys without overriding process env', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-env-'));
  try {
    const path = join(root, 'archil.env');
    writeFileSync(path, 'ARCHIL_API_KEY=test-only-not-real\nARCHIL_REGION=aws-us-east-1\nUNKNOWN_KEY=no\n', 'utf8');
    chmodSync(path, 0o600);
    assert.throws(() => loadArchilEnvFile(path, {}), /archil-env-key-disallowed/);

    writeFileSync(path, 'export ARCHIL_API_KEY=test-only-not-real\nARCHIL_REGION=aws-us-east-1\n', 'utf8');
    chmodSync(path, 0o600);
    const env: NodeJS.ProcessEnv = { ARCHIL_REGION: 'aws-us-west-2' };
    loadArchilEnvFile(path, env);
    assert.equal(env.ARCHIL_API_KEY, 'test-only-not-real');
    assert.equal(env.ARCHIL_REGION, 'aws-us-west-2');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Archil env file refuses group or world readable permissions', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-env-perms-'));
  try {
    const path = join(root, 'archil.env');
    writeFileSync(path, 'ARCHIL_REGION=aws-us-east-1\n', 'utf8');
    chmodSync(path, 0o640);
    assert.throws(() => loadArchilEnvFile(path, {}), /permissions/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
