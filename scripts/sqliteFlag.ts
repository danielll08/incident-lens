/**
 * Script-side facade for the canonical sqlite flag logic in src/server, so
 * development, test, seed and production-start processes all make the same
 * Node-version decision.
 */
export {
  EXPERIMENTAL_SQLITE_FLAG,
  needsExperimentalSqliteFlag,
  parseNodeVersion,
  sqliteNodeArgs,
} from '../src/server/sqliteFlag.js';
export type { NodeVersion } from '../src/server/sqliteFlag.js';
