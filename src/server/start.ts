/**
 * Compiled production start wrapper. On Node 22.12.x (and 23.0–23.3),
 * node:sqlite requires --experimental-sqlite before import, so this wrapper
 * re-execs the compiled server entrypoint with fixed argv and no shell only
 * when needed. On runtimes where node:sqlite is unflagged (or when the flag
 * is already active), it imports the server directly in-process.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildProductionStartArgs } from './sqliteFlag.js';

const indexEntryPath = fileURLToPath(new URL('./index.js', import.meta.url));
const reexecArgs = buildProductionStartArgs({
  nodeVersion: process.version,
  execArgv: process.execArgv,
  entryPath: indexEntryPath,
  args: process.argv.slice(2),
});

if (reexecArgs === null) {
  await import('./index.js');
} else {
  await new Promise<void>((resolvePromise) => {
    const child = spawn(process.execPath, reexecArgs, {
      stdio: 'inherit',
      env: process.env,
      shell: false,
    });

    let settled = false;
    const forwardSignal = (signal: NodeJS.Signals): void => {
      if (!settled) {
        child.kill(signal);
      }
    };
    const onSigint = (): void => forwardSignal('SIGINT');
    const onSigterm = (): void => forwardSignal('SIGTERM');

    const cleanup = (): void => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    };

    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    child.on('error', (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      console.error(`[start] failed to start server: ${error.message}`);
      process.exitCode = 1;
      resolvePromise();
    });

    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== null) {
        process.exitCode = code;
      } else if (signal === 'SIGINT') {
        process.exitCode = 130;
      } else if (signal === 'SIGTERM') {
        process.exitCode = 143;
      } else {
        process.exitCode = 1;
      }
      resolvePromise();
    });
  });
}
