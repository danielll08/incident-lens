import assert from 'node:assert/strict';
import { test } from 'node:test';
import { citationExcerptForComparison, citationMatchesFileLine } from '../src/client/components/evidenceInspectorContract.js';

test('truncated citation excerpts validate against their full source line', () => {
  const line = `${'{"timestamp":"2026-12-10T14:19:12Z","trace_id":"tr-checkout-1042","span":"payments.settle","duration_ms":2204,"attributes":{"settlement_version":"v2","connection_release":"skipped","idempotency_hit":true,"customer_tier":"enterprise"}}'}${'x'.repeat(80)}`;
  const excerpt = `${line.slice(0, 237)}…`;
  assert.equal(citationMatchesFileLine(line, excerpt), true);
});

test('full and mismatched citation excerpts keep exact validation behavior', () => {
  const line = '2026-12-10T14:07:03Z ERROR checkout_timeout postgres_pool_exhausted';
  assert.equal(citationExcerptForComparison(line), line);
  assert.equal(citationMatchesFileLine(line, line), true);
  assert.equal(citationMatchesFileLine(`prefix ${line}`, line), false);
  assert.equal(citationMatchesFileLine('different evidence', line), false);
  assert.equal(citationMatchesFileLine(line, '…'), false);
});
