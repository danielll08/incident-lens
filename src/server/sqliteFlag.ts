/**
 * node:sqlite needs --experimental-sqlite on Node 22.5–22.12 and 23.0–23.3;
 * it is unflagged from 22.13.0 / 23.4.0 onwards. The template floor is Node
 * 22.12.0, so processes that touch sqlite must add the flag conditionally.
 */

export const EXPERIMENTAL_SQLITE_FLAG = '--experimental-sqlite';

export interface NodeVersion {
  readonly major: number;
  readonly minor: number;
}

export function parseNodeVersion(version: string): NodeVersion {
  const match = /^v?(\d+)\.(\d+)\./.exec(version);
  const major = match?.[1];
  const minor = match?.[2];
  if (major === undefined || minor === undefined) {
    throw new Error(`unparseable node version: ${version}`);
  }
  return { major: Number(major), minor: Number(minor) };
}

export function needsExperimentalSqliteFlag(version: string = process.version): boolean {
  const { major, minor } = parseNodeVersion(version);
  if (major === 22) return minor < 13;
  if (major === 23) return minor < 4;
  return false;
}

/** Extra argv entries for spawning a node process that imports node:sqlite. */
export function sqliteNodeArgs(version: string = process.version): string[] {
  return needsExperimentalSqliteFlag(version) ? [EXPERIMENTAL_SQLITE_FLAG] : [];
}

export interface StartPlanOptions {
  readonly nodeVersion: string;
  readonly execArgv: readonly string[];
  readonly entryPath: string;
  readonly args: readonly string[];
}

/**
 * Returns the argv for spawning the compiled server with --experimental-sqlite
 * when the current runtime needs it and the flag is not already present;
 * returns null when the server can be imported directly in-process.
 */
export function buildProductionStartArgs(options: StartPlanOptions): string[] | null {
  if (!needsExperimentalSqliteFlag(options.nodeVersion)) {
    return null;
  }
  if (options.execArgv.includes(EXPERIMENTAL_SQLITE_FLAG)) {
    return null;
  }
  return [...options.execArgv, EXPERIMENTAL_SQLITE_FLAG, options.entryPath, ...options.args];
}
