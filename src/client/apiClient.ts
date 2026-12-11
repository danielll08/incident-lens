import type { AdapterUsageSnapshot, EvidenceFileContent, IncidentOverview, InvestigationRun } from '../shared/contract';

async function parseJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`server returned non-JSON (status ${String(res.status)})`);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const json = await parseJson(res);
  if (!res.ok) {
    const detail =
      typeof json === 'object' && json !== null && 'error' in json
        ? String((json as Record<string, unknown>)['error'])
        : `status ${String(res.status)}`;
    throw new Error(`${init?.method ?? 'GET'} ${path} failed: ${detail}`);
  }
  return json as T;
}

export async function fetchIncidentOverview(): Promise<IncidentOverview> {
  return request<IncidentOverview>('/api/incident');
}

export async function fetchLatestInvestigation(): Promise<{ readonly run: InvestigationRun; readonly adapterUsage: AdapterUsageSnapshot } | null> {
  try {
    return await request<{ readonly run: InvestigationRun; readonly adapterUsage: AdapterUsageSnapshot }>('/api/investigations/latest');
  } catch (error) {
    if (error instanceof Error && error.message.includes('no-investigation')) return null;
    throw error;
  }
}

export async function startInvestigation(): Promise<InvestigationRun> {
  const json = await request<{ readonly run: InvestigationRun }>('/api/investigations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-incident-lens-run': '1' },
    body: '{}',
  });
  return json.run;
}

export async function fetchHealth(): Promise<boolean> {
  try {
    const json = await request<{ readonly ok: boolean }>('/api/health');
    return json.ok === true;
  } catch {
    return false;
  }
}

export async function fetchEvidenceFile(path: string): Promise<EvidenceFileContent> {
  const json = await request<{ readonly file: EvidenceFileContent }>(`/api/evidence?path=${encodeURIComponent(path)}`);
  return json.file;
}
