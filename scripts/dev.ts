/**
 * dev orchestration: runs the Vite dev server (frontend, hot reload) and the
 * API server (tsx --watch) as child processes. Both are spawned with fixed
 * argument arrays and no shell. They are long-lived interactive processes, so
 * the one-shot timeout rule does not apply to them; either child exiting
 * shuts the pair down with the child's exit code.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { sqliteNodeArgs } from './sqliteFlag.js';

const viteBin = resolve('node_modules/vite/bin/vite.js');
const apiEntry = resolve('src/server/index.ts');

if (!existsSync(viteBin)) {
  console.error('[dev] vite not found at node_modules/vite/bin/vite.js — run npm install first.');
  process.exit(1);
}

const children: ChildProcess[] = [];
let shuttingDown = false;

function shutdown(code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    child.kill('SIGTERM');
  }
  process.exit(code);
}

function start(name: string, args: string[]): void {
  const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env, shell: false });
  child.on('error', (error: Error) => {
    console.error(`[dev] failed to start ${name}: ${error.message}`);
    shutdown(1);
  });
  child.on('exit', (code: number | null) => {
    if (shuttingDown) return;
    console.error(`[dev] ${name} exited with code ${code === null ? 'null' : String(code)}`);
    shutdown(code ?? 1);
  });
  children.push(child);
  console.log(`[dev] started ${name}`);
}

process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));

start('api', [...sqliteNodeArgs(), '--import', 'tsx', '--watch', apiEntry]);
start('vite', [viteBin]);

console.log('[dev] api watches src/server; vite proxies /api to it. Ctrl+C stops both.');
