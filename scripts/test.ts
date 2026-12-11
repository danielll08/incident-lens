/**
 * test runner: compiles the Node-side TypeScript (tests + the sources they
 * cover) with tsc, then runs the compiled tests with the built-in node:test
 * runner. Both steps are spawned with fixed argument arrays, no shell, and a
 * hard timeout. Output goes to .tmp/test-dist (gitignored).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sqliteNodeArgs } from './sqliteFlag.js';

const TIMEOUT_MS = 180_000;
const tscBin = resolve('node_modules/typescript/bin/tsc');
const outDir = resolve('.tmp/test-dist');

if (!existsSync(tscBin)) {
  console.error('[test] typescript not found at node_modules/typescript/bin/tsc — run npm install first.');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });

const compile = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.test.json'], {
  stdio: 'inherit',
  shell: false,
  timeout: TIMEOUT_MS,
});
if (compile.status !== 0) {
  console.error('[test] compilation failed');
  process.exit(compile.status ?? 1);
}

function compiledTestFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return compiledTestFiles(path);
      return entry.isFile() && entry.name.endsWith('.test.js') ? [path] : [];
    })
    .sort();
}

const testFiles = compiledTestFiles(join(outDir, 'tests'));
if (testFiles.length === 0) {
  console.error('[test] compilation produced no compiled .test.js files');
  process.exit(1);
}

const run = spawnSync(process.execPath, [...sqliteNodeArgs(), '--test', '.tmp/test-dist/tests/**/*.test.js'], {
  stdio: 'inherit',
  shell: false,
  timeout: TIMEOUT_MS,
});
if (run.error !== undefined) {
  console.error(`[test] runner failed: ${run.error.message}`);
  process.exit(1);
}
if (run.status === null) {
  console.error('[test] test run exceeded the time limit and was killed');
  process.exit(1);
}
process.exit(run.status);
