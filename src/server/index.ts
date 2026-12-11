import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { handleApiRequest, sendJson } from './api.js';
import { loadArchilEnvFile } from './envFile.js';
import { createGeminiReconcilerFromEnv } from './ai/gemini.js';
import { ArchilEvidenceStore, readArchilRuntimeConfig } from './evidence/archilStore.js';
import { writeIncidentCorpus } from './evidence/corpus.js';
import { MockEvidenceStore } from './evidence/mockStore.js';
import type { EvidenceStore } from './evidence/store.js';
import { isEvidenceLifecycleStore } from './evidence/store.js';
import { buildIncidentSummary } from './incident.js';
import { InvestigationService } from './investigation/engine.js';
import { createStaticHandler } from './static.js';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function floatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

if ((process.env.EVIDENCE_ADAPTER ?? 'mock') === 'archil') loadArchilEnvFile();

const port = intEnv('API_PORT', 3000);
const host = process.env.API_HOST ?? '127.0.0.1';
const adapterMode = process.env.EVIDENCE_ADAPTER ?? 'mock';
if (adapterMode !== 'mock' && adapterMode !== 'archil') {
  throw new Error('EVIDENCE_ADAPTER must be mock or archil.');
}

const corpusDir = process.env.INCIDENT_CORPUS_DIR ?? '.tmp/incident-corpus';
let store: EvidenceStore;
if (adapterMode === 'archil') {
  store = new ArchilEvidenceStore(readArchilRuntimeConfig());
} else {
  writeIncidentCorpus(corpusDir);
  store = new MockEvidenceStore(corpusDir);
}
const bundle = await store.prepareBundle();
const incident = buildIncidentSummary(bundle);
const investigationTimeScale = floatEnv('INVESTIGATION_TIME_SCALE', 1);
const reconciler = createGeminiReconcilerFromEnv(process.env);
const investigations = new InvestigationService(store, investigationTimeScale, reconciler);
const adapterUsage = () => {
  if (isEvidenceLifecycleStore(store) && store.usageSnapshot !== undefined) return store.usageSnapshot();
  return { toolCallsUsed: 0, toolCallCap: null, estimatedCostUsd: 0 };
};

// dist/server/index.js -> dist/client/ in production builds. In dev (running
// from src/ via tsx) this path has no index.html, so the server runs API-only
// and Vite serves the frontend.
const staticRoot = fileURLToPath(new URL('../client/', import.meta.url));
const staticHandler = createStaticHandler(staticRoot);

const server = createServer((req, res) => {
  void (async () => {
    const handledByApi = await handleApiRequest(req, res, {
      incident,
      investigations,
      adapterMode: store.mode,
      adapterUsage,
    });
    if (handledByApi) return;
    if (staticHandler !== null) {
      const handledByStatic = await staticHandler(req, res);
      if (handledByStatic) return;
    }
    sendJson(res, 404, {
      error: 'not-found',
      hint:
        staticHandler === null
          ? 'API-only mode: the client build does not exist. In development, open the Vite dev server instead.'
          : undefined,
    });
  })().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown error';
    console.error(`[api] request failed: ${message}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'internal-error' });
    } else {
      res.end();
    }
  });
});

server.listen(port, host, () => {
  console.log(
    `[api] listening on http://${host}:${String(port)} (adapter: ${store.mode}, corpus: ${corpusDir}, static: ${staticHandler === null ? 'off' : staticRoot})`,
  );
});

process.on('SIGTERM', () => server.close());
process.on('SIGINT', () => server.close());
