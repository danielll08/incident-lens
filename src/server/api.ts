import type { IncomingMessage, ServerResponse } from 'node:http';
import { CONTRACT_VERSION } from '../shared/contract.js';
import type { AdapterUsageSnapshot, IncidentSummary } from '../shared/contract.js';
import { incidentEvidenceFile } from './evidence/corpus.js';
import type { InvestigationService } from './investigation/engine.js';

const BODY_LIMIT_BYTES = 16 * 1024;

export interface ApiContext {
  readonly incident: IncidentSummary;
  readonly investigations: InvestigationService;
  readonly adapterMode: 'mock' | 'archil';
  readonly adapterUsage: () => AdapterUsageSnapshot;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > BODY_LIMIT_BYTES) throw new BodyTooLargeError('request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function assertSmallEmptyBody(req: IncomingMessage): Promise<boolean> {
  try {
    const body = await readBody(req);
    return body.trim() === '' || body.trim() === '{}';
  } catch (error) {
    if (error instanceof BodyTooLargeError) return false;
    throw error;
  }
}

/** Handles every /api/* request; returns false for non-API paths. */
export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: ApiContext,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  if (path !== '/api' && !path.startsWith('/api/')) return false;

  if (req.method === 'GET' && path === '/api/health') {
    sendJson(res, 200, { ok: true, version: CONTRACT_VERSION, adapterMode: context.adapterMode });
    return true;
  }

  if (req.method === 'GET' && path === '/api/evidence') {
    const filePath = url.searchParams.get('path') ?? '';
    const file = incidentEvidenceFile(filePath);
    if (file === undefined) {
      sendJson(res, 404, { error: 'evidence-file-not-found' });
      return true;
    }
    sendJson(res, 200, {
      file: {
        path: file.path,
        bytes: Buffer.byteLength(file.content, 'utf8'),
        kind: file.kind,
        content: file.content,
      },
    });
    return true;
  }

  if (req.method === 'GET' && path === '/api/incident') {
    sendJson(res, 200, {
      incident: context.incident,
      adapterMode: context.adapterMode,
      adapterUsage: context.adapterUsage(),
      latestRun: context.investigations.getLatest(),
    });
    return true;
  }

  if (req.method === 'GET' && path === '/api/investigations/latest') {
    const run = context.investigations.getLatest();
    if (run === null) {
      sendJson(res, 404, { error: 'no-investigation' });
      return true;
    }
    sendJson(res, 200, { run, adapterUsage: context.adapterUsage() });
    return true;
  }

  if (req.method === 'POST' && path === '/api/investigations') {
    if (req.headers['x-incident-lens-run'] !== '1') {
      sendJson(res, 403, { error: 'missing-run-header' });
      return true;
    }
    if (!(await assertSmallEmptyBody(req))) {
      sendJson(res, 400, { error: 'body must be empty or {}' });
      return true;
    }
    try {
      const run = context.investigations.start(context.incident.id);
      sendJson(res, 202, { run });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      sendJson(res, message === 'investigation-already-running' ? 409 : 500, { error: message });
    }
    return true;
  }

  sendJson(res, 404, { error: 'not-found', path });
  return true;
}
