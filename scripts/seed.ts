/**
 * Writes the deterministic synthetic incident corpus used by Incident Lens.
 * The corpus is small, account-free and safe to publish; it contains no
 * production or customer data.
 *
 * Usage: npm run seed (INCIDENT_CORPUS_DIR overrides .tmp/incident-corpus)
 */
import { formatBytes } from '../src/shared/contract.js';
import { writeIncidentCorpus } from '../src/server/evidence/corpus.js';

const corpusDir = process.env.INCIDENT_CORPUS_DIR ?? '.tmp/incident-corpus';
const files = writeIncidentCorpus(corpusDir);
const totalBytes = files.reduce((total, file) => total + file.bytes, 0);

console.log(`[seed] wrote ${String(files.length)} synthetic evidence files to ${corpusDir}`);
console.log(`[seed] corpus size ${formatBytes(totalBytes)}; deterministic fixture INC-4711`);
for (const file of files) {
  console.log(`[seed]   ${file.path} (${formatBytes(file.bytes)})`);
}
