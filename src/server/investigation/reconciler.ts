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

Task: decide whether the evidence citations below support the most likely root cause. Do not invent facts; this output is a validated cross-check, while deterministic evidence rules render the user-facing causal facts. Every timeline citationId must exactly match one supplied citation id, and each event's citations must directly support that event rather than merely being related. Distinguish initiating cause from downstream mechanism. Treat negated evidence literally: a line saying a flag is false, a rollback was not used, or a timeout was isolated/recovered is exculpatory or weakening evidence, not proof of the opposite. Treat a one-minute anomaly differently from a sustained multi-minute failure. Prefer a conservative inconclusive report if no coherent causal chain is proven.

Do not assume any particular incident answer. Examples of causal shapes you may need to distinguish include: (a) deploy or feature-flag activation → runtime mechanism failure → resource exhaustion → user-visible impact; and (b) cache memory pressure → sustained eviction of the affected live key namespace → cache-specific user-visible impact → mitigation/recovery. These are shapes, not answers: choose only the chain directly supported by the citations and timestamps. If deployment evidence says the suspect flag remained disabled and service health stayed clean, do not blame that deployment merely because it happened nearby. If cache eviction is brief, outside the affected namespace, or recovered before user impact, do not blame cache merely because eviction appears in the bundle.

When the evidence supports a full chain, use separate chronological timeline events for the trigger, failure mechanism, resource/state failure, and user-visible impact. Do not merge those stages into one event. Each event may describe only its own stage and cite only direct evidence for that stage. If mitigation or recovery evidence is directly cited and occurs after impact, it may be a later event. Timeline events must be chronological, and each event timestamp must exactly match the observedAt timestamp of at least one citation attached to that event.

The causalVerdict object is mandatory and is the machine-checkable statement of agreement. initiatingCause must be one of payments_settlement_deploy, database_saturation, cache_failure, provider_failure, or inconclusive. firstAction must be one of disable_or_rollback_settlement, drain_workers, collect_evidence, pause_or_protect_cache, or other. redHerringsExcluded may include bad_deploy, database_saturation, cache_failure, and provider_failure. Set postgresPoolIsDownstreamMechanism=true only when Postgres pool exhaustion is a downstream mechanism rather than the initiating cause. Set checkoutImpactConfirmed=true only when direct user-visible checkout impact evidence exists. Use firstAction="disable_or_rollback_settlement" only when a proven triggering settlement deploy/flag must first be disabled or rolled back. Use firstAction="pause_or_protect_cache" only when sustained cache eviction/session-state loss is the proven trigger and the first containment is to pause cache pressure or protect/scale the affected cache namespace. Include the hypotheses the evidence actually excludes in redHerringsExcluded. If you cannot affirm that structure, set chainConfirmed=false or initiatingCause="inconclusive" rather than using free text to imply the opposite.

Return only JSON matching the required schema. Confidence must be a number from 0 to 1. Remediation must be operational and ordered; the first step must contain the proven initiating cause, not merely a convenient nearby rollback. Prefer three or four concrete steps when supported: immediate containment, safe recovery or drain of affected workers/state, verification of the causal metrics, and prevention only when directly supported by the evidence.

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
  'pause_or_protect_cache',
  'other',
];
const redHerringHypotheses: readonly RedHerringHypothesis[] = [
  'bad_deploy',
  'database_saturation',
  'cache_failure',
  'provider_failure',
];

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
