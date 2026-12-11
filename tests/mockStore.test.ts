import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeIncidentCorpus } from '../src/server/evidence/corpus.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';

function withCorpus<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'incident-lens-store-'));
  writeIncidentCorpus(root);
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('mock evidence store prepares the bundle with file metadata', async () => {
  await withCorpus(async (root) => {
    const store = new MockEvidenceStore(root);
    const bundle = await store.prepareBundle();
    assert.equal(bundle.files.length, 10);
    assert.equal(bundle.totalBytes > 10_000, true);
    assert.equal(bundle.files.some((file) => file.path === 'logs/payments-service.log' && file.kind === 'log'), true);
  });
});

test('mock grep returns line numbers and respects directory filtering', async () => {
  await withCorpus(async (root) => {
    const store = new MockEvidenceStore(root);
    const matches = await store.grep({
      directory: 'logs/payments-service.log',
      pattern: 'pg_pool_exhausted',
      maxResults: 3,
    });
    assert.equal(matches.length, 1);
    const match = matches[0];
    assert.ok(match !== undefined);
    assert.equal(match.filePath, 'logs/payments-service.log');
    assert.equal(match.line > 1, true);
    assert.ok(match.text.includes('active_connections=198'));

    const noCrossFileMatches = await store.grep({
      directory: 'logs/redis.log',
      pattern: 'pg_pool_exhausted',
    });
    assert.equal(noCrossFileMatches.length, 0);
  });
});
