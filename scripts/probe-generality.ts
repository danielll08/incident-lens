import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { incidentCorpusRevision, writeIncidentCorpus } from '../src/server/evidence/corpus.js';
import {
  INCIDENT_5300_EXPECTED_FIRST_ACTION,
  INCIDENT_5300_EXPECTED_ROOT_CAUSE,
  INCIDENT_5300_ID,
  incident5300CorpusRevision,
  writeIncident5300Corpus,
} from '../src/server/evidence/corpusInc5300.js';
import { MockEvidenceStore } from '../src/server/evidence/mockStore.js';
import { InvestigationService } from '../src/server/investigation/engine.js';
import type { InvestigationRun } from '../src/shared/contract.js';

const corpusRoot = process.argv[2] ?? '.tmp/generality-probe-corpus';
const outputPath = process.argv[3] ?? '.tmp/generality-probe.json';

function scoreMap(run: InvestigationRun): Record<string, number> {
  return Object.fromEntries(run.hypotheses.map((hypothesis) => [hypothesis.id, hypothesis.score]));
}

function operationSummary(run: InvestigationRun): Record<string, number> {
  return {
    total: run.operations.length,
    grep: run.operations.filter((operation) => operation.kind === 'grep').length,
    simulated: run.operations.filter((operation) => operation.status === 'simulated').length,
    failed: run.operations.filter((operation) => operation.status === 'failed').length,
  };
}

function runSummary(run: InvestigationRun) {
  if (run.report === undefined) throw new Error(`probe investigation did not produce a report: ${run.error ?? run.status}`);
  const firstRemediation = [...run.report.remediation].sort((left, right) => left.order - right.order)[0];
  return {
    status: run.status,
    rootCause: run.report.rootCause,
    confidence: run.report.confidence,
    summary: run.report.summary,
    firstRemediation: firstRemediation === undefined
      ? undefined
      : { title: firstRemediation.title, detail: firstRemediation.detail },
    timeline: run.report.timeline,
    hypothesisScores: scoreMap(run),
    citationCount: new Set(run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => citation.id))).size,
    operationSummary: operationSummary(run),
  };
}

const root4711 = join(corpusRoot, 'inc-4711');
const root5300 = join(corpusRoot, 'inc-5300');
const files4711 = writeIncidentCorpus(root4711);
const files5300 = writeIncident5300Corpus(root5300);

const run4711 = await new InvestigationService(new MockEvidenceStore(root4711), 0).startAndWait('INC-4711');
const run5300 = await new InvestigationService(new MockEvidenceStore(root5300), 0).startAndWait(INCIDENT_5300_ID);
const summary4711 = runSummary(run4711);
const summary5300 = runSummary(run5300);
const scores4711 = summary4711.hypothesisScores;
const scores5300 = summary5300.hypothesisScores;
const root4711Text = summary4711.rootCause.toLowerCase();
const remediation4711Text = `${summary4711.firstRemediation?.title ?? ''} ${summary4711.firstRemediation?.detail ?? ''}`.toLowerCase();
const root5300Text = summary5300.rootCause.toLowerCase();
const remediation5300Text = `${summary5300.firstRemediation?.title ?? ''} ${summary5300.firstRemediation?.detail ?? ''}`.toLowerCase();

const checks = {
  incident4711: {
    completed: run4711.status === 'complete',
    correctRootCause: root4711Text.includes('payments-service v2.18.0') &&
      root4711Text.includes('settlement_v2') &&
      root4711Text.includes('checkout 5xx'),
    correctFirstAction: remediation4711Text.includes('settlement_v2') &&
      (remediation4711Text.includes('disable') || remediation4711Text.includes('roll back')),
    deployOutranksMechanismAndCache: (scores4711['bad-deploy'] ?? 0) > (scores4711['database-saturation'] ?? 1) &&
      (scores4711['cache-failure'] ?? 1) < 0.2,
    citationBacked: summary4711.citationCount > 0 && summary4711.timeline.every((event) => event.citationIds.length > 0),
  },
  incident5300: {
    completed: run5300.status === 'complete',
    correctRootCause: root5300Text.includes('recommendations prefetch') &&
      root5300Text.includes('redis') &&
      root5300Text.includes('checkout-session') &&
      root5300Text.includes('failed closed'),
    correctFirstAction: remediation5300Text.includes('pause') &&
      (remediation5300Text.includes('prefetch') || remediation5300Text.includes('redis') || remediation5300Text.includes('cache')),
    cacheOutranksInnocentDeploy: (scores5300['cache-failure'] ?? 0) > 0.75 && (scores5300['bad-deploy'] ?? 1) <= 0.05,
    citationBacked: summary5300.citationCount > 0 && summary5300.timeline.every((event) => event.citationIds.length > 0),
  },
};
const pass = Object.values(checks).every((incident) => Object.values(incident).every(Boolean));

const payload = {
  capturedAt: new Date().toISOString(),
  probe: 'generalized-engine-two-incident-mock',
  note: 'Runs one unmodified InvestigationService implementation against both synthetic incident corpora in mock mode. It does not use Archil or call a model. Pass/fail checks are external assertions about the report and do not modify investigation logic.',
  pass,
  checks,
  incidents: {
    'INC-4711': {
      corpusRevision: incidentCorpusRevision(),
      corpusFiles: files4711,
      expected: {
        rootCause: 'payments-service v2.18.0 / SETTLEMENT_V2 connection-release skip causing Postgres pool exhaustion and checkout 5xx',
        firstAction: 'Disable SETTLEMENT_V2 or roll back payments-service',
      },
      result: summary4711,
    },
    [INCIDENT_5300_ID]: {
      corpusRevision: incident5300CorpusRevision(),
      corpusFiles: files5300,
      expected: {
        rootCause: INCIDENT_5300_EXPECTED_ROOT_CAUSE,
        firstAction: INCIDENT_5300_EXPECTED_FIRST_ACTION,
      },
      result: summary5300,
    },
  },
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ outputPath, pass, checks }, null, 2));
if (!pass) process.exit(1);
