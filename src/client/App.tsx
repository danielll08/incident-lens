import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdapterUsageSnapshot,
  EvidenceCitation,
  HypothesisResult,
  IncidentOverview,
  IncidentSummary,
  InvestigationRun,
  OperationLogEntry,
} from '../shared/contract';
import { formatBytes, HYPOTHESES } from '../shared/contract';
import { fetchEvidenceFile, fetchIncidentOverview, fetchLatestInvestigation, startInvestigation } from './apiClient';
import { EvidenceInspector } from './components/EvidenceInspector';

function LensMark() {
  return (
    <svg className="lens-mark" viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="14" cy="14" r="8" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <path d="M20 20l6 6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M10 14h8M14 10v8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="button-icon">
      <path d="M3 8h9M8.5 3.5L13 8l-4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function statusLabel(run: InvestigationRun | null): string {
  if (run === null) return 'Ready';
  if (run.status === 'running') return 'Investigating';
  if (run.status === 'reconciling') return 'Reconciling';
  if (run.status === 'complete') return 'Report ready';
  return 'Failed';
}

function hypothesisStatusLabel(status: HypothesisResult['status'] | 'idle'): string {
  if (status === 'queued') return 'Queued';
  if (status === 'searching') return 'Searching';
  if (status === 'citing') return 'Citing evidence';
  if (status === 'concluded') return 'Concluded';
  if (status === 'failed') return 'Failed';
  return 'Ready';
}

function shortTime(iso: string): string {
  return iso.slice(11, 19);
}

function hypothesisTiming(run: InvestigationRun | null): ReadonlyMap<string, number> {
  const order = new Map<string, number>();
  if (run === null) return order;
  [...run.hypotheses]
    .filter((hypothesis) => hypothesis.status === 'concluded' && hypothesis.concludedAt !== undefined)
    .sort((left, right) => (left.concludedAt ?? '').localeCompare(right.concludedAt ?? ''))
    .forEach((hypothesis, index) => order.set(hypothesis.id, index + 1));
  return order;
}

function FanoutStatus({ run }: { readonly run: InvestigationRun | null }) {
  const total = run?.hypotheses.reduce((sum, hypothesis) => sum + hypothesis.searchesTotal, 0) ?? 12;
  const completed = run?.hypotheses.reduce((sum, hypothesis) => sum + hypothesis.searchesCompleted, 0) ?? 0;
  const activeCount = run?.hypotheses.filter((hypothesis) => hypothesis.status === 'searching' || hypothesis.status === 'citing').length ?? 0;
  const concludedCount = run?.hypotheses.filter((hypothesis) => hypothesis.status === 'concluded').length ?? 0;
  const failedCount = run?.hypotheses.filter((hypothesis) => hypothesis.status === 'failed').length ?? 0;
  const firstFinished = run === null
    ? undefined
    : [...run.hypotheses]
        .filter((hypothesis) => hypothesis.status === 'concluded' && hypothesis.concludedAt !== undefined)
        .sort((left, right) => (left.concludedAt ?? '').localeCompare(right.concludedAt ?? ''))[0];
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  const live = run !== null && (run.status === 'running' || run.status === 'reconciling');
  const phaseLabel = run === null
    ? 'Ready for parallel fan-out'
    : run.status === 'failed'
      ? 'Fan-out degraded'
      : run.status === 'reconciling'
        ? 'Lead agent reconciling'
        : live
          ? activeCount > 0
            ? `${String(activeCount)} agents racing`
            : 'Agents queued'
          : 'Fan-out complete';
  return (
    <div className={`fanout-status ${live ? 'is-live' : ''}`} aria-live="polite">
      <div className="fanout-status-copy">
        <span>{phaseLabel}</span>
        <strong>
          {completed}/{total} evidence probes
        </strong>
      </div>
      <div className="fanout-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={completed} aria-label="Evidence search progress">
        <span style={{ width: `${String(percent)}%` }} />
      </div>
      <div className="fanout-facts">
        <span>{concludedCount}/4 concluded</span>
        {failedCount > 0 ? <span>{failedCount} degraded</span> : null}
        {firstFinished !== undefined ? <span>first closed: {firstFinished.shortTitle}</span> : <span>12 independent grep probes</span>}
      </div>
    </div>
  );
}

function Hero({
  incident,
  run,
  starting,
  onStart,
}: {
  readonly incident: IncidentSummary;
  readonly run: InvestigationRun | null;
  readonly starting: boolean;
  readonly onStart: () => void;
}) {
  const active = run !== null && (run.status === 'running' || run.status === 'reconciling');
  const complete = run?.status === 'complete';
  const probesTotal = run?.hypotheses.reduce((sum, hypothesis) => sum + hypothesis.searchesTotal, 0) ?? 12;
  const probesCompleted = run?.hypotheses.reduce((sum, hypothesis) => sum + hypothesis.searchesCompleted, 0) ?? 0;
  const progressLabel = run === null ? 'Ready' : `${statusLabel(run)} · ${String(probesCompleted)}/${String(probesTotal)} probes`;
  return (
    <section className="hero-panel" aria-labelledby="hero-title">
      <div className="hero-copy">
        <div className="incident-meta-row" aria-label="Incident metadata">
          <span className="severity-pill">{incident.severity}</span>
          <span>{incident.id}</span>
          <span>{shortTime(incident.startedAt)} UTC</span>
        </div>
        <div className="hero-incident-strip" aria-label="Current incident impact">
          <strong>{Math.round(incident.checkout5xxPeakRate * 100)}% checkout 5xx</strong>
          <span>199/200 Postgres connections</span>
        </div>
        <h1 id="hero-title">Reconstruct the first hour of an incident in minutes.</h1>
        <p className="hero-summary">{incident.summary}</p>
        <div className="hero-actions">
          <button className="primary-action" type="button" onClick={onStart} disabled={starting || active}>
            <span>{starting ? 'Starting agents…' : active ? 'Agents are investigating' : complete ? 'Run investigation again' : 'Run parallel investigation'}</span>
            <ArrowIcon />
          </button>
          <span className={`run-state ${active ? 'is-live' : ''}`}>{progressLabel}</span>
          {complete ? <a className="report-link" href="#root-cause-report">View report</a> : null}
        </div>
      </div>
      <div className="incident-vitals" aria-label="Synthetic incident vitals">
        <div className="vitals-header">
          <span>Synthetic incident bundle</span>
          <strong>{formatBytes(incident.totalBytes)}</strong>
        </div>
        <div className="vital-grid">
          <div>
            <strong>{Math.round(incident.checkout5xxPeakRate * 100)}%</strong>
            <span>checkout 5xx peak</span>
          </div>
          <div>
            <strong>199/200</strong>
            <span>Postgres connections</span>
          </div>
          <div>
            <strong>{incident.evidenceFiles.length}</strong>
            <span>evidence files</span>
          </div>
        </div>
        <p>Fixture data only: logs, deploy notes, metrics, traces and a rollback runbook.</p>
      </div>
    </section>
  );
}

function CitationCard({
  citation,
  onSelect,
}: {
  readonly citation: EvidenceCitation;
  readonly onSelect: (citation: EvidenceCitation) => void;
}) {
  return (
    <button
      type="button"
      className="citation-card"
      onClick={() => onSelect(citation)}
      aria-label={`Inspect citation at ${citation.filePath} line ${String(citation.line)}`}
    >
      <code>{citation.filePath}:{citation.line}</code>
      <span>{citation.excerpt}</span>
    </button>
  );
}

function representativeCitations(citations: readonly EvidenceCitation[]): readonly EvidenceCitation[] {
  const first = citations[0];
  if (first === undefined) return [];
  const leak = citations.find((citation) => citation.excerpt.includes('connection_release=skipped'));
  if (leak !== undefined && leak.id !== first.id) return [first, leak];
  return citations.slice(0, 2);
}

function HypothesisCard({
  definition,
  result,
  finishOrder,
  onSelectCitation,
}: {
  readonly definition: (typeof HYPOTHESES)[number];
  readonly result: HypothesisResult | undefined;
  readonly finishOrder: number | undefined;
  readonly onSelectCitation: (citation: EvidenceCitation) => void;
}) {
  const status = result?.status ?? 'idle';
  const active = status === 'searching' || status === 'citing';
  const score = result?.score ?? 0;
  const citations = result?.citations ?? [];
  const visibleCitations = representativeCitations(citations);
  const searchesCompleted = result?.searchesCompleted ?? 0;
  const searchesTotal = result?.searchesTotal ?? 0;
  const progressPercent = searchesTotal === 0 ? 0 : Math.round((searchesCompleted / searchesTotal) * 100);
  return (
    <article className={`hypothesis-card status-${status}`}>
      {active ? <span className="scanline" aria-hidden="true" /> : null}
      <div className="hypothesis-topline">
        <span className={`status-dot status-dot-${status}`} aria-hidden="true" />
        <span className="hypothesis-status">{hypothesisStatusLabel(status)}</span>
        <span className="hypothesis-score">
          {result === undefined ? '—' : active ? `${String(searchesCompleted)}/${String(searchesTotal)} probes` : status === 'failed' ? 'degraded' : `${Math.round(score * 100)}%`}
        </span>
      </div>
      <h3>{definition.title}</h3>
      <p className="hypothesis-question">{definition.question}</p>
      <div className="hypothesis-meters">
        <div className="meter-row">
          <span>Search progress</span>
          <strong>{searchesTotal === 0 ? 'queued' : `${String(searchesCompleted)}/${String(searchesTotal)}`}</strong>
        </div>
        <div className="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={Math.max(1, searchesTotal)} aria-valuenow={searchesCompleted} aria-label={`${definition.shortTitle} search progress`}>
          <span style={{ width: `${String(progressPercent)}%` }} />
        </div>
        <div className="meter-row evidence-row">
          <span>Evidence confidence</span>
          <strong>{status === 'concluded' ? `${Math.round(score * 100)}%${finishOrder !== undefined ? ` · #${String(finishOrder)} finish` : ''}` : active ? 'building' : '—'}</strong>
        </div>
        <div className="score-track" aria-hidden="true">
          <span style={{ width: `${String(score * 100)}%` }} />
        </div>
      </div>
      <p className="hypothesis-summary">{result?.summary ?? 'Waiting for the fan-out. This agent will search only the evidence relevant to its hypothesis.'}</p>
      {result?.rejectedReason !== undefined && result.rejectedReason !== 'Not rejected — selected as the initiating cause.' ? (
        <p className="rejection-reason">{result.rejectedReason}</p>
      ) : null}
      {visibleCitations.length > 0 ? (
        <div className="citation-stack">
          {visibleCitations.map((citation) => (
            <CitationCard key={citation.id} citation={citation} onSelect={onSelectCitation} />
          ))}
          {citations.length > visibleCitations.length ? (
            <details>
              <summary>Show all {citations.length} citations</summary>
              {citations.slice(visibleCitations.length).map((citation) => (
                <CitationCard key={citation.id} citation={citation} onSelect={onSelectCitation} />
              ))}
            </details>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function EvidencePanel({ incident }: { readonly incident: IncidentSummary }) {
  return (
    <section className="rail-panel" aria-labelledby="evidence-title">
      <div className="rail-heading">
        <h2 id="evidence-title">Evidence bundle</h2>
        <span>{formatBytes(incident.totalBytes)}</span>
      </div>
      <ul className="file-list">
        {incident.evidenceFiles.map((file) => (
          <li key={file.path}>
            <span className={`file-kind kind-${file.kind}`}>{file.kind}</span>
            <span className="file-path">{file.path}</span>
            <span className="file-size">{formatBytes(file.bytes)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function OperationsPanel({ operations, mode, usage }: { readonly operations: readonly OperationLogEntry[]; readonly mode: 'mock' | 'archil'; readonly usage: AdapterUsageSnapshot }) {
  const visible = [...operations].slice(-7).reverse();
  const simulatedCount = operations.filter((operation) => operation.status === 'simulated').length;
  const primitiveKinds = ['write_bundle', 'checkpoint', 'branch', 'grep', 'synthesize', 'diff'] as const;
  return (
    <section className="rail-panel operations-panel" aria-labelledby="operations-title">
      <div className="rail-heading">
        <h2 id="operations-title">Archil usage map</h2>
        <span className="mode-pill">{mode === 'mock' ? 'mock adapter' : 'Archil adapter'}</span>
      </div>
      <p className="adapter-note">
        {mode === 'mock'
          ? 'Local searches are real. Checkpoint, branch and diff rows are simulated because this quickstart uses the mock adapter; the first live Archil smoke separately verified those operations.'
          : 'Archil rows distinguish free control/object operations from metered serverless grep/checkpoint calls; the dollar figure counts actual local serverless attempts at list price and excludes tiny storage/egress.'}
      </p>
      <div className="primitive-strip" aria-label="Sponsor primitive summary">
        {primitiveKinds.map((kind) => {
          const count = operations.filter((operation) => operation.kind === kind).length;
          return (
            <span key={kind} className={count > 0 ? 'is-present' : ''}>
              {kind.replace('_', ' ')}<strong>{count}</strong>
            </span>
          );
        })}
      </div>
      {visible.length === 0 ? (
        <div className="empty-operations">
          <strong>No run yet</strong>
          <span>Start the investigation to see bundle writes, fan-out branches, grep calls and reconciliation.</span>
        </div>
      ) : (
        <ol className="operation-list">
          {visible.map((operation) => (
            <li key={operation.id} className={`operation-${operation.status}`}>
              <span className="operation-kind">{operation.kind.replace('_', ' ')}</span>
              <div>
                <strong>{operation.label}</strong>
                {operation.details !== undefined ? <small>{operation.details}</small> : null}
              </div>
              <span className="operation-status">{operation.status}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="cost-strip">
        <span>counted serverless estimate</span>
        <strong>{mode === 'mock' ? '$0 local mock' : `$${usage.estimatedCostUsd.toFixed(4)} · ${String(usage.toolCallsUsed)}/${usage.toolCallCap === null ? '∞' : String(usage.toolCallCap)}`}</strong>
        <span>{simulatedCount} simulated sponsor primitive{simulatedCount === 1 ? '' : 's'}</span>
      </div>
    </section>
  );
}

function ReportSection({
  run,
  onSelectCitation,
}: {
  readonly run: InvestigationRun;
  readonly onSelectCitation: (citation: EvidenceCitation) => void;
}) {
  const report = run.report;
  const citationIndex = useMemo(() => {
    const index = new Map<string, EvidenceCitation>();
    for (const hypothesis of run.hypotheses) {
      for (const citation of hypothesis.citations) index.set(citation.id, citation);
    }
    return index;
  }, [run.hypotheses]);
  if (report === undefined) return null;
  const modelBacked = report.caveats.some((caveat) => caveat.includes('Gemini structured causal verdict'));
  const fallbackUsed = report.caveats.some((caveat) => caveat.includes('deterministic evidence-rule fallback'));
  return (
    <section className="report-section" id="root-cause-report" aria-labelledby="report-title">
      <div className="report-heading">
        <div>
          <h2 id="report-title">Root cause report</h2>
          <span className="reconciliation-mode">
            {modelBacked ? 'Gemini causal check · deterministic report' : fallbackUsed ? 'Deterministic fallback · Gemini causal check failed' : 'Deterministic evidence rules'}
          </span>
        </div>
      </div>
      <div className="root-cause-box">
        <span>Most likely root cause</span>
        <strong>{report.rootCause}</strong>
        {report.remediation[0] !== undefined ? (
          <div className="first-mitigation">
            <span>First mitigation</span>
            <strong>{report.remediation[0].title}</strong>
          </div>
        ) : null}
      </div>
      <div className="evidence-score-row" aria-label="Evidence score explanation">
        <div className="confidence-block">
          <strong>{Math.round(report.confidence * 100)}%</strong>
          <span>evidence score</span>
        </div>
        <p>Heuristic from supported causal stages and hypothesis confidence — not a probability.</p>
      </div>
      <p className="report-summary">{report.summary}</p>
      <div className="report-grid">
        <div className="timeline-panel">
          <h3>Causal timeline</h3>
          <ol>
            {report.timeline.map((event) => (
              <li key={`${event.at}-${event.title}`}>
                <time dateTime={event.at}>{shortTime(event.at)} UTC</time>
                <div>
                  <strong>{event.title}</strong>
                  <p>{event.detail}</p>
                  {event.citationIds.length > 0 ? (
                    <small>
                      Evidence:{' '}
                      {event.citationIds.map((id, index) => {
                        const citation = citationIndex.get(id);
                        return (
                          <span key={id}>
                            {index > 0 ? ' · ' : ''}
                            {citation === undefined ? id : (
                              <button
                                type="button"
                                className="timeline-citation"
                                onClick={() => onSelectCitation(citation)}
                                aria-label={`Inspect timeline evidence at ${citation.filePath} line ${String(citation.line)}`}
                              >
                                {citation.filePath}:{citation.line}
                              </button>
                            )}
                          </span>
                        );
                      })}
                    </small>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </div>
        <div className="remediation-panel">
          <h3>Remediation runbook</h3>
          <ol>
            {report.remediation.map((step) => (
              <li key={step.order}>
                <span>{step.order}</span>
                <div>
                  <strong>{step.title}</strong>
                  <p>{step.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
      <div className="caveat-panel">
        <strong>Demo honesty notes</strong>
        <ul>
          {report.caveats.map((caveat) => (
            <li key={caveat}>{caveat}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function LoadingShell() {
  return (
    <main className="loading-shell">
      <LensMark />
      <h1>Incident Lens</h1>
      <p>Loading the synthetic incident bundle…</p>
    </main>
  );
}

function ErrorShell({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <main className="loading-shell">
      <LensMark />
      <h1>Incident Lens could not load</h1>
      <p>{message}</p>
      <button type="button" className="primary-action" onClick={onRetry}>
        Retry connection <ArrowIcon />
      </button>
    </main>
  );
}

export default function App() {
  const [overview, setOverview] = useState<IncidentOverview | null>(null);
  const [run, setRun] = useState<InvestigationRun | null>(null);
  const [adapterUsage, setAdapterUsage] = useState<AdapterUsageSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [selectedCitationState, setSelectedCitationState] = useState<{ readonly runId: string; readonly citation: EvidenceCitation } | null>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);
  const citationTriggerRef = useRef<HTMLElement | null>(null);
  const activeRun = run ?? overview?.latestRun ?? null;
  const selectedCitation = selectedCitationState !== null && activeRun !== null && selectedCitationState.runId === activeRun.id
    ? selectedCitationState.citation
    : null;

  async function loadOverview(): Promise<void> {
    try {
      const next = await fetchIncidentOverview();
      setOverview(next);
      setAdapterUsage(next.adapterUsage);
      setRun(next.latestRun);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not reach the Incident Lens server.');
    }
  }

  useEffect(() => {
    void loadOverview();
  }, []);

  useEffect(() => {
    if (run === null || (run.status !== 'running' && run.status !== 'reconciling')) return undefined;
    const timer = window.setInterval(() => {
      void fetchLatestInvestigation()
        .then((latest) => {
          if (latest !== null) {
            setRun(latest.run);
            setAdapterUsage(latest.adapterUsage);
            setStartError(null);
          }
        })
        .catch(() => {
          setStartError('Lost connection to the investigation server. Retry or restart the local demo server.');
        });
    }, 650);
    return () => window.clearInterval(timer);
  }, [run]);

  async function handleStart(): Promise<void> {
    setStarting(true);
    setStartError(null);
    setSelectedCitationState(null);
    try {
      const nextRun = await startInvestigation();
      setRun(nextRun);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The investigation could not start.';
      if (!message.includes('investigation-already-running')) setStartError(message);
      const latest = await fetchLatestInvestigation().catch(() => null);
      if (latest !== null) {
        setRun(latest.run);
        setAdapterUsage(latest.adapterUsage);
      }
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    if (selectedCitation === null) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    inspectorRef.current?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    const closeButton = inspectorRef.current?.querySelector<HTMLButtonElement>('.evidence-inspector__close');
    closeButton?.focus({ preventScroll: true });
  }, [selectedCitation]);

  function handleSelectCitation(citation: EvidenceCitation): void {
    if (starting || activeRun === null) return;
    citationTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectedCitationState({ runId: activeRun.id, citation });
  }

  function handleCloseInspector(): void {
    setSelectedCitationState(null);
    window.requestAnimationFrame(() => {
      citationTriggerRef.current?.focus();
      citationTriggerRef.current = null;
    });
  }

  if (overview === null) {
    return loadError === null ? <LoadingShell /> : <ErrorShell message={loadError} onRetry={() => void loadOverview()} />;
  }

  const finishOrder = hypothesisTiming(activeRun);
  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <LensMark />
          <span>Incident Lens</span>
        </div>
        <div className="topbar-status">
          <span className="mode-pill">{overview.adapterMode === 'mock' ? 'local mock evidence' : 'Archil evidence'}</span>
          <span>{overview.incident.services.length} services</span>
        </div>
      </header>
      <main>
        <Hero incident={overview.incident} run={activeRun} starting={starting} onStart={() => void handleStart()} />
        {startError !== null ? <p className="start-error">{startError}</p> : null}
        {activeRun?.status === 'failed' ? <p className="start-error">Investigation failed: {activeRun.error ?? 'unknown error'}</p> : null}
        <section className="workbench" aria-labelledby="hypotheses-title">
          <div className="workbench-heading">
            <div>
              <h2 id="hypotheses-title">Parallel hypothesis fan-out</h2>
              <p>Four agents inspect the same immutable evidence bundle, then deterministic rules reconcile the evidence with optional Gemini citation/timeline validation.</p>
            </div>
            <FanoutStatus run={activeRun} />
          </div>
          <div className="workbench-grid">
            <div className="hypothesis-grid">
              {HYPOTHESES.map((definition) => (
                <HypothesisCard
                  key={definition.id}
                  definition={definition}
                  result={activeRun?.hypotheses.find((hypothesis) => hypothesis.id === definition.id)}
                  finishOrder={finishOrder.get(definition.id)}
                  onSelectCitation={handleSelectCitation}
                />
              ))}
            </div>
            <aside className="side-rail">
              <EvidencePanel incident={overview.incident} />
              <OperationsPanel operations={activeRun?.operations ?? []} mode={overview.adapterMode} usage={adapterUsage ?? overview.adapterUsage} />
            </aside>
          </div>
        </section>
        {selectedCitation !== null ? (
          <div ref={inspectorRef} className="inspector-dock">
            <EvidenceInspector citation={selectedCitation} loadFile={fetchEvidenceFile} onClose={handleCloseInspector} />
          </div>
        ) : null}
        {activeRun?.status === 'complete' ? <ReportSection run={activeRun} onSelectCitation={handleSelectCitation} /> : null}
      </main>
    </div>
  );
}
