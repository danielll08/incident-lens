import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProductionStartArgs,
  needsExperimentalSqliteFlag,
  parseNodeVersion,
  sqliteNodeArgs,
} from '../src/server/sqliteFlag.js';

test('node:sqlite is flagged on 22.5–22.12 and 23.0–23.3 only', () => {
  assert.equal(needsExperimentalSqliteFlag('v22.12.0'), true);
  assert.equal(needsExperimentalSqliteFlag('v22.5.0'), true);
  assert.equal(needsExperimentalSqliteFlag('v22.13.0'), false);
  assert.equal(needsExperimentalSqliteFlag('v23.3.0'), true);
  assert.equal(needsExperimentalSqliteFlag('v23.4.0'), false);
  assert.equal(needsExperimentalSqliteFlag('v24.0.0'), false);
  assert.equal(needsExperimentalSqliteFlag('v26.12.0'), false);
});

test('version parsing handles the v-prefix and bare numbers', () => {
  assert.deepEqual(parseNodeVersion('v22.12.1'), { major: 22, minor: 12 });
  assert.deepEqual(parseNodeVersion('26.0.0'), { major: 26, minor: 0 });
  assert.throws(() => parseNodeVersion('garbage'));
});

test('sqliteNodeArgs adds the flag exactly when needed', () => {
  assert.deepEqual(sqliteNodeArgs('v22.12.0'), ['--experimental-sqlite']);
  assert.deepEqual(sqliteNodeArgs('v24.0.0'), []);
});

test('production start re-exec argv preserves node flags, entrypoint and user args in order', () => {
  assert.deepEqual(
    buildProductionStartArgs({
      nodeVersion: 'v22.12.0',
      execArgv: ['--inspect=127.0.0.1:9229'],
      entryPath: '/app/dist/server/index.js',
      args: ['--demo', 'value'],
    }),
    ['--inspect=127.0.0.1:9229', '--experimental-sqlite', '/app/dist/server/index.js', '--demo', 'value'],
  );
});

test('production start imports in-process when sqlite is unflagged or the flag is already active', () => {
  assert.equal(
    buildProductionStartArgs({
      nodeVersion: 'v22.13.0',
      execArgv: [],
      entryPath: '/app/dist/server/index.js',
      args: [],
    }),
    null,
  );
  assert.equal(
    buildProductionStartArgs({
      nodeVersion: 'v22.12.0',
      execArgv: ['--experimental-sqlite'],
      entryPath: '/app/dist/server/index.js',
      args: [],
    }),
    null,
  );
});
