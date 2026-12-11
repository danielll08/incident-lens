import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_GEMINI_MODELS, loadGeminiApiKey } from '../src/server/ai/gemini.js';

test('Gemini env file loads the key only from an owner-only file', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-gemini-env-'));
  try {
    const file = join(root, 'gemini.env');
    writeFileSync(file, 'GEMINI_API_KEY=test-key-from-file\n');
    chmodSync(file, 0o600);
    assert.equal(loadGeminiApiKey({ GEMINI_ENV_FILE: file } as NodeJS.ProcessEnv), 'test-key-from-file');
    chmodSync(file, 0o644);
    assert.throws(() => loadGeminiApiKey({ GEMINI_ENV_FILE: file } as NodeJS.ProcessEnv), /gemini-env-permissions/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('process Gemini key wins and no key file means reconciler stays unavailable', () => {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-gemini-missing-'));
  try {
    const file = join(root, 'missing.env');
    assert.equal(loadGeminiApiKey({ GEMINI_ENV_FILE: file, GEMINI_API_KEY: 'process-key' } as NodeJS.ProcessEnv), 'process-key');
    assert.equal(loadGeminiApiKey({ GEMINI_ENV_FILE: file } as NodeJS.ProcessEnv), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default Gemini model order prefers the low-latency validated lite model', () => {
  assert.equal(DEFAULT_GEMINI_MODELS[0], 'gemini-3.5-flash-lite');
  assert.equal((DEFAULT_GEMINI_MODELS as readonly string[]).includes('gemini-3.5-flash'), false);
});
