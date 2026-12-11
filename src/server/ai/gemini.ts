import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncidentReport, InvestigationRun } from '../../shared/contract.js';
import type { Reconciler } from '../investigation/reconciler.js';
import { reconciliationPrompt, validateModelReport, validCitationIdsFor } from '../investigation/reconciler.js';

export const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3-flash-preview'] as const;
const REQUEST_TIMEOUT_MS = 15_000;

export function geminiEnvFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.GEMINI_ENV_FILE ?? path.join(os.homedir(), '.config', 'ai-keys', 'gemini.env');
}

function parseEnvValue(content: string, key: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line;
    const separator = normalized.indexOf('=');
    if (separator < 0) continue;
    if (normalized.slice(0, separator).trim() !== key) continue;
    const value = normalized.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      return value.slice(1, -1);
    }
    return value;
  }
  return null;
}

export function loadGeminiApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  if (typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY !== '') return env.GEMINI_API_KEY;
  const filePath = geminiEnvFilePath(env);
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if ((stat.mode & 0o077) !== 0) throw new Error(`gemini-env-permissions: ${filePath} must not be group/world readable`);
  const value = parseEnvValue(fs.readFileSync(filePath, 'utf8'), 'GEMINI_API_KEY');
  return value === '' ? null : value;
}

const reportSchema = {
  type: 'OBJECT',
  properties: {
    rootCause: { type: 'STRING' },
    confidence: { type: 'NUMBER' },
    summary: { type: 'STRING' },
    timeline: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          at: { type: 'STRING' },
          title: { type: 'STRING' },
          detail: { type: 'STRING' },
          citationIds: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['at', 'title', 'detail', 'citationIds'],
      },
    },
    remediation: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          order: { type: 'INTEGER' },
          title: { type: 'STRING' },
          detail: { type: 'STRING' },
        },
        required: ['order', 'title', 'detail'],
      },
    },
    caveats: { type: 'ARRAY', items: { type: 'STRING' } },
    causalVerdict: {
      type: 'OBJECT',
      properties: {
        chainConfirmed: { type: 'BOOLEAN' },
        initiatingCause: { type: 'STRING' },
        postgresPoolIsDownstreamMechanism: { type: 'BOOLEAN' },
        checkoutImpactConfirmed: { type: 'BOOLEAN' },
        firstAction: { type: 'STRING' },
        redHerringsExcluded: { type: 'ARRAY', items: { type: 'STRING' } },
      },
      required: [
        'chainConfirmed',
        'initiatingCause',
        'postgresPoolIsDownstreamMechanism',
        'checkoutImpactConfirmed',
        'firstAction',
        'redHerringsExcluded',
      ],
    },
  },
  required: ['rootCause', 'confidence', 'summary', 'timeline', 'remediation', 'caveats', 'causalVerdict'],
} as const;

type FetchLike = (input: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

function responseText(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = candidates[0];
  if (typeof first !== 'object' || first === null) return null;
  const content = (first as { content?: unknown }).content;
  if (typeof content !== 'object' || content === null) return null;
  const parts = (content as { parts?: unknown }).parts;
  if (!Array.isArray(parts)) return null;
  const texts = parts
    .map((part) => (typeof part === 'object' && part !== null ? (part as { text?: unknown }).text : undefined))
    .filter((text): text is string => typeof text === 'string');
  return texts.length === 0 ? null : texts.join('\n');
}

export class GeminiReconciler implements Reconciler {
  private readonly models: readonly string[];

  constructor(
    private readonly apiKey: string,
    models: string | readonly string[] = DEFAULT_GEMINI_MODELS,
    private readonly fetchImpl: FetchLike = fetch as FetchLike,
  ) {
    this.models = typeof models === 'string' ? [models] : models;
  }

  async reconcile(run: InvestigationRun): Promise<IncidentReport | null> {
    let lastError: unknown = new Error('gemini-no-models-configured');
    for (const model of this.models) {
      try {
        return await this.reconcileWithModel(run, model);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('gemini-reconciliation-failed');
  }

  private async reconcileWithModel(run: InvestigationRun, model: string): Promise<IncidentReport | null> {
    const validCitationIds = validCitationIdsFor(run);
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: reconciliationPrompt(run) }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 4096,
          responseMimeType: 'application/json',
          responseSchema: reportSchema,
          thinkingConfig: { thinkingLevel: 'LOW' },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`gemini-http-${String(response.status)}`);
    const payload = await response.json();
    const text = responseText(payload);
    if (text === null) throw new Error('gemini-empty-response');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('gemini-malformed-json');
    }
    const report = validateModelReport(parsed, validCitationIds);
    if (report === null) throw new Error('gemini-ungrounded-report');
    return report;
  }
}

export function createGeminiReconcilerFromEnv(env: NodeJS.ProcessEnv = process.env): GeminiReconciler | null {
  if (env.INCIDENT_LENS_LLM !== '1') return null;
  const apiKey = loadGeminiApiKey(env);
  if (apiKey === null) return null;
  const configuredModels = env.GEMINI_MODELS?.split(',').map((model) => model.trim()).filter((model) => model !== '');
  return new GeminiReconciler(apiKey, configuredModels !== undefined && configuredModels.length > 0 ? configuredModels : env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODELS);
}
