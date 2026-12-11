import type {
  CausalVerdict,
  IncidentReport,
  InvestigationRun,
  ModelFirstAction,
  ModelInitiatingCause,
  RedHerringHypothesis,
} from '../../shared/contract.js';

export interface Reconciler {
  reconcile(run: InvestigationRun): Promise<IncidentReport | null>;
}

export function reconciliationPrompt(run: InvestigationRun): string {
  const hypotheses = run.hypotheses.map((hypothesis) => ({
    id: hypothesis.id,
    question: hypothesis.question,
    score: hypothesis.score,
    summary: hypothesis.summary,
    rejectedReason: hypothesis.rejectedReason ?? null,
    citations: hypothesis.citations.map((citation) => ({
      id: citation.id,
      filePath: citation.filePath,
      line: citation.line,
      observedAt: citation.observedAt ?? null,
      excerpt: citation.excerpt,
    })),
  }));
  return `You are an independent incident-response cross-checker reviewing parallel hypothesis agents.

Task: decide whether the evidence citations below support the most likely root cause. Do not invent facts; this output is a validated cross-check, while deterministic evidence rules render the user-facing causal facts. Every timeline citationId must exactly match one supplied citation id, and each event's citations must directly support that event rather than merely being related. Distinguish initiating cause from downstream mechanism, and explicitly treat isolated Redis/provider anomalies as red herrings when the evidence supports that. Prefer a conservative inconclusive report if the causal chain is not proven.

When the evidence supports the full chain, include separate chronological timeline events for: (1) deploy or canary activation, (2) skipped Postgres connection release or leak, (3) Postgres pool saturation or exhaustion, and (4) user-visible checkout 5xx or timeout impact. Do not merge those four stages into one event. Each event may describe only its own stage and cite only direct evidence for that stage. In particular: the deploy event must not claim leak, saturation, or user impact; the leak event must not claim pool exhaustion or user impact; the pool event must not use the words leak, release, timeout, checkout, 502, or 5xx; and the impact event must focus on the user-visible failure rather than re-explaining the deploy or leak mechanism.

The causalVerdict object is mandatory and is the machine-checkable statement of agreement. Use initiatingCause="payments_settlement_deploy" only when the payments deployment/flag is the initiating cause. Set postgresPoolIsDownstreamMechanism=true when pool exhaustion is a downstream mechanism rather than the initiating cause. Use firstAction="disable_or_rollback_settlement" when the proven triggering deploy or flag must first be disabled or rolled back. Include both cache_failure and provider_failure in redHerringsExcluded when the evidence isolates those anomalies. If you cannot affirm that structure, set chainConfirmed=false or initiatingCause="inconclusive" rather than using free text to imply the opposite.

Return only JSON matching the required schema. Confidence must be a number from 0 to 1. Timeline events must be chronological, and each event timestamp must exactly match the observedAt timestamp of at least one citation attached to that event. Remediation must be operational and ordered; when a triggering deploy/flag is proven, the first step must disable, stop or roll back that cause. Prefer three or four concrete steps when supported: immediate containment, safe drain or restart of affected workers, verification of the causal metrics, and prevention only when directly supported by the evidence.

Hypothesis evidence JSON:
${JSON.stringify(hypotheses, null, 2)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function stringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) return null;
  return value as readonly string[];
}

const initiatingCauses: readonly ModelInitiatingCause[] = [
  'payments_settlement_deploy',
  'database_saturation',
  'cache_failure',
  'provider_failure',
  'inconclusive',
];
const firstActions: readonly ModelFirstAction[] = [
  'disable_or_rollback_settlement',
  'drain_workers',
  'collect_evidence',
  'other',
];
const redHerringHypotheses: readonly RedHerringHypothesis[] = ['cache_failure', 'provider_failure'];

function validateCausalVerdict(value: unknown): CausalVerdict | null {
  if (!isRecord(value)) return null;
  if (typeof value.chainConfirmed !== 'boolean') return null;
  if (typeof value.initiatingCause !== 'string' || !initiatingCauses.includes(value.initiatingCause as ModelInitiatingCause)) return null;
  if (typeof value.postgresPoolIsDownstreamMechanism !== 'boolean') return null;
  if (typeof value.checkoutImpactConfirmed !== 'boolean') return null;
  if (typeof value.firstAction !== 'string' || !firstActions.includes(value.firstAction as ModelFirstAction)) return null;
  const redHerringsValue = stringArray(value.redHerringsExcluded);
  if (redHerringsValue === null || redHerringsValue.some((entry) => !redHerringHypotheses.includes(entry as RedHerringHypothesis))) return null;
  return {
    chainConfirmed: value.chainConfirmed,
    initiatingCause: value.initiatingCause as ModelInitiatingCause,
    postgresPoolIsDownstreamMechanism: value.postgresPoolIsDownstreamMechanism,
    checkoutImpactConfirmed: value.checkoutImpactConfirmed,
    firstAction: value.firstAction as ModelFirstAction,
    redHerringsExcluded: redHerringsValue as readonly RedHerringHypothesis[],
  };
}

export function validateModelReport(value: unknown, validCitationIds: ReadonlySet<string>): IncidentReport | null {
  if (!isRecord(value)) return null;
  if (typeof value.rootCause !== 'string' || value.rootCause.length < 20) return null;
  if (typeof value.summary !== 'string' || value.summary.length < 40) return null;
  if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)) return null;
  const confidence = value.confidence > 1 && value.confidence <= 100 ? value.confidence / 100 : value.confidence;
  if (confidence < 0 || confidence > 1) return null;
  if (!Array.isArray(value.timeline) || value.timeline.length < 2 || value.timeline.length > 8) return null;
  if (!Array.isArray(value.remediation) || value.remediation.length < 2 || value.remediation.length > 6) return null;
  const caveats = stringArray(value.caveats);
  if (caveats === null || caveats.length === 0) return null;
  const causalVerdict = validateCausalVerdict(value.causalVerdict);
  if (causalVerdict === null) return null;

  const timeline: Array<IncidentReport['timeline'][number]> = [];
  for (const eventValue of value.timeline) {
    if (!isRecord(eventValue)) return null;
    if (typeof eventValue.at !== 'string' || typeof eventValue.title !== 'string' || typeof eventValue.detail !== 'string') return null;
    const citationIds = stringArray(eventValue.citationIds);
    if (citationIds === null || citationIds.length === 0) return null;
    if (citationIds.some((id) => !validCitationIds.has(id))) return null;
    timeline.push({
      at: eventValue.at,
      title: eventValue.title,
      detail: eventValue.detail,
      citationIds,
    });
  }

  const remediation: Array<IncidentReport['remediation'][number]> = [];
  const seenOrders = new Set<number>();
  for (const stepValue of value.remediation) {
    if (!isRecord(stepValue)) return null;
    if (typeof stepValue.order !== 'number' || !Number.isInteger(stepValue.order) || stepValue.order < 1) return null;
    if (seenOrders.has(stepValue.order)) return null;
    seenOrders.add(stepValue.order);
    if (typeof stepValue.title !== 'string' || typeof stepValue.detail !== 'string') return null;
    remediation.push({ order: stepValue.order, title: stepValue.title, detail: stepValue.detail });
  }
  remediation.sort((left, right) => left.order - right.order);

  return {
    rootCause: value.rootCause,
    confidence,
    summary: value.summary,
    timeline,
    remediation,
    caveats,
    causalVerdict,
  };
}

export function validCitationIdsFor(run: InvestigationRun): ReadonlySet<string> {
  return new Set(run.hypotheses.flatMap((hypothesis) => hypothesis.citations.map((citation) => citation.id)));
}
