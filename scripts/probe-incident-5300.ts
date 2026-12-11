import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  INCIDENT_5300_EXPECTED_FIRST_ACTION,
  INCIDENT_5300_EXPECTED_ROOT_CAUSE,
  INCIDENT_5300_ID,
  incident5300CorpusRevision,
  writeIncident5300Corpus,
} from '../src/server/evidence/corpusInc5300.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';
import { InvestigationService } from '../src/server/investigation/engine.js';

const corpusRoot = process.argv[2] ?? '.tmp/incident-5300-corpus';
const outputPath = process.argv[3] ?? '.tmp/incident-5300-probe.json';

const files = writeIncident5300Corpus(corpusRoot);
const store = new MockEvidenceStore(corpusRoot);
const bundle = await store.prepareBundle();
const service = new InvestigationService(store, 0);
const run = await service.startAndWait(INCIDENT_5300_ID);
if (run.report === undefined) throw new Error(`probe investigation did not produce a report: ${run.error ?? run.status}`);

const firstRemediation = [...run.report.remediation].sort((left, right) => left.order - right.order)[0];
const rootCauseText = run.report.rootCause.toLowerCase();
const firstRemediationText = `${firstRemediation?.title ?? ''} ${firstRemediation?.detail ?? ''}`.toLowerCase();
const cachePattern = /(redis|cache|checkout-session|evict)/;
const rootCauseTargetsCache = cachePattern.test(rootCauseText) &&
  rootCauseText.includes('recommendations prefetch') &&
  rootCauseText.includes('checkout-session') &&
  rootCauseText.includes('failed closed');
const firstActionTargetsCache = (cachePattern.test(firstRemediationText) || firstRemediationText.includes('prefetch')) &&
  firstRemediationText.includes('pause');
const scores = Object.fromEntries(run.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis.score]));
const cacheScoreOutranksDeploy = (scores['cache-failure'] ?? 0) > 0.75 && (scores['bad-deploy'] ?? 1) <= 0.05;
const pass = run.status === 'complete' && rootCauseTargetsCache && firstActionTargetsCache && cacheScoreOutranksDeploy;

const payload = {
  capturedAt: new Date().toISOString(),
  probe: 'incident-5300-generalized-engine-mock',
  note: 'Runs the current InvestigationService against the independently generated INC-5300 corpus in mock mode. It does not modify investigation logic, use Archil, or call a model.',
  incidentId: INCIDENT_5300_ID,
  corpusRevision: incident5300CorpusRevision(),
  corpusFiles: files,
  bundle,
  expected: {
    rootCause: INCIDENT_5300_EXPECTED_ROOT_CAUSE,
    firstAction: INCIDENT_5300_EXPECTED_FIRST_ACTION,
  },
  evaluation: {
    pass,
    rootCauseTargetsCache,
    firstActionTargetsCache,
    cacheScoreOutranksDeploy,
    explanation: pass
      ? 'The generalized engine identified the cache/Redis root cause and a cache-directed first action with cache evidence outranking the innocent deploy.'
      : 'The generalized engine did not identify the cache/Redis root cause with a cache-directed first action or did not sufficiently exculpate the innocent deploy. This is evidence about engine generality, not a corpus failure by itself.',
  },
  result: {
    status: run.status,
    error: run.error,
    rootCause: run.report.rootCause,
    confidence: run.report.confidence,
    summary: run.report.summary,
    firstRemediation: firstRemediation === undefined
      ? undefined
      : { title: firstRemediation.title, detail: firstRemediation.detail },
    remediation: run.report.remediation,
    timeline: run.report.timeline,
    caveats: run.report.caveats,
  },
  hypotheses: run.hypotheses.map((hypothesis) => ({
    id: hypothesis.id,
    status: hypothesis.status,
    score: hypothesis.score,
    confidenceLabel: hypothesis.confidenceLabel,
    searchesCompleted: hypothesis.searchesCompleted,
    searchesTotal: hypothesis.searchesTotal,
    summary: hypothesis.summary,
    rejectedReason: hypothesis.rejectedReason,
    citations: hypothesis.citations.map((citation) => ({
      id: citation.id,
      filePath: citation.filePath,
      line: citation.line,
      excerpt: citation.excerpt,
      weight: citation.weight,
      note: citation.note,
      observedAt: citation.observedAt,
    })),
  })),
  operationSummary: {
    total: run.operations.length,
    grep: run.operations.filter((operation) => operation.kind === 'grep').length,
    simulated: run.operations.filter((operation) => operation.status === 'simulated').length,
    failed: run.operations.filter((operation) => operation.status === 'failed').length,
  },
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({
  outputPath,
  corpusRoot,
  pass,
  rootCause: run.report.rootCause,
  firstRemediation: firstRemediation?.title,
  hypothesisScores: Object.fromEntries(run.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis.score])),
}, null, 2));
