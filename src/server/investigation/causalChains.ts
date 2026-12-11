import type {
  CausalVerdict,
  EvidenceCitation,
  HypothesisId,
  IncidentReport,
  InvestigationRun,
  ModelFirstAction,
  ModelInitiatingCause,
  RedHerringHypothesis,
  RemediationStep,
  TimelineEvent,
} from '../../shared/contract.js';
import type { EvidenceSignal, HypothesisAssessment, SignalKind } from './evidenceSignals.js';
import { timestampMs } from './evidenceSignals.js';

export type CausalChainId = 'payments-settlement-connection-leak' | 'cache-checkout-session-eviction';

export interface CausalStageTemplate {
  readonly key: string;
  readonly title: string;
  readonly signalKinds: readonly SignalKind[];
  readonly requiredForMechanism: boolean;
  readonly impactStage?: boolean;
  readonly corroborating?: boolean;
  readonly minimumDistinctMinutes?: number;
  readonly maxMinutesAfterPrevious?: number;
  readonly requiredAttributes?: Readonly<Record<string, string | number | boolean>>;
  readonly followsKeys?: readonly string[];
  readonly precedesKeys?: readonly string[];
  readonly evidenceTerms: readonly string[];
}

export interface CausalStageEvaluation {
  readonly key: string;
  readonly title: string;
  readonly requiredForMechanism: boolean;
  readonly impactStage: boolean;
  readonly corroborating: boolean;
  readonly confirmed: boolean;
  readonly signals: readonly EvidenceSignal[];
  readonly at?: string;
  readonly failureReason?: string;
}

export interface CausalChainEvaluation {
  readonly id: CausalChainId;
  readonly initiatingCause: ModelInitiatingCause;
  readonly initiatingHypothesis: HypothesisId;
  readonly firstAction: ModelFirstAction;
  readonly postgresPoolIsDownstreamMechanism: boolean;
  readonly expectedRedHerrings: readonly RedHerringHypothesis[];
  readonly stages: readonly CausalStageEvaluation[];
  readonly mechanismConfirmed: boolean;
  readonly impactConfirmed: boolean;
  readonly confidence: number;
  readonly contradictions: readonly EvidenceSignal[];
  readonly evidenceTermsByStage: readonly (readonly string[])[];
}

export interface CausalAnalysis {
  readonly assessments: readonly HypothesisAssessment[];
  readonly evaluations: readonly CausalChainEvaluation[];
  readonly selected?: CausalChainEvaluation;
}

interface CausalChainTemplate {
  readonly id: CausalChainId;
  readonly initiatingCause: ModelInitiatingCause;
  readonly initiatingHypothesis: HypothesisId;
  readonly firstAction: ModelFirstAction;
  readonly postgresPoolIsDownstreamMechanism: boolean;
  readonly expectedRedHerrings: readonly RedHerringHypothesis[];
  readonly stages: readonly CausalStageTemplate[];
  readonly contradictionKinds: readonly SignalKind[];
  readonly disallowedRootCauseTerms: readonly string[];
}

export const CAUSAL_CHAIN_TEMPLATES: readonly CausalChainTemplate[] = [
  {
    id: 'payments-settlement-connection-leak',
    initiatingCause: 'payments_settlement_deploy',
    initiatingHypothesis: 'bad-deploy',
    firstAction: 'disable_or_rollback_settlement',
    postgresPoolIsDownstreamMechanism: true,
    expectedRedHerrings: ['cache_failure', 'provider_failure'],
    contradictionKinds: ['deploy-disabled', 'deploy-healthy', 'rollback-contraindicated'],
    disallowedRootCauseTerms: ['redis', 'cache', 'stripe', 'provider'],
    stages: [
      {
        key: 'trigger',
        title: 'Payments canary enables the settlement feature flag',
        signalKinds: ['deploy-enabled'],
        requiredForMechanism: true,
        evidenceTerms: ['deploy activation', 'canary rollout started', 'settlement_v2=true'],
      },
      {
        key: 'mechanism',
        title: 'Settlement path skips connection release',
        maxMinutesAfterPrevious: 10,
        signalKinds: ['connection-leak'],
        requiredForMechanism: true,
        evidenceTerms: ['connection_release=skipped'],
      },
      {
        key: 'resource-exhaustion',
        title: 'Postgres pool reaches exhaustion',
        maxMinutesAfterPrevious: 15,
        signalKinds: ['postgres-exhaustion', 'postgres-metric'],
        requiredForMechanism: true,
        evidenceTerms: ['pg_pool_exhausted', 'active_connections', ',200,'],
      },
      {
        key: 'user-impact',
        title: 'Checkout 5xx becomes user-visible',
        maxMinutesAfterPrevious: 15,
        signalKinds: ['postgres-impact'],
        requiredForMechanism: false,
        impactStage: true,
        evidenceTerms: ['status=502', 'upstream_timeout', 'payments_timeout'],
      },
      {
        key: 'safe-mitigation',
        title: 'Runbook documents safe rollback',
        signalKinds: ['rollback-action'],
        requiredForMechanism: false,
        corroborating: true,
        evidenceTerms: ['rollback', 'roll back', 'disable feature flag'],
      },
    ],
  },
  {
    id: 'cache-checkout-session-eviction',
    initiatingCause: 'cache_failure',
    initiatingHypothesis: 'cache-failure',
    firstAction: 'pause_or_protect_cache',
    postgresPoolIsDownstreamMechanism: false,
    expectedRedHerrings: ['bad_deploy', 'provider_failure'],
    contradictionKinds: ['cache-eviction-other'],
    disallowedRootCauseTerms: ['settlement_v2=true', 'connection_release=skipped'],
    stages: [
      {
        key: 'cache-pressure',
        title: 'Recommendations prefetch starts cache pressure',
        signalKinds: ['cache-pressure'],
        requiredForMechanism: true,
        requiredAttributes: { sharedRedis: true },
        evidenceTerms: ['recommendations prefetch started', 'prefetch started'],
      },
      {
        key: 'session-eviction',
        title: 'Redis evicts live checkout-session keys',
        maxMinutesAfterPrevious: 10,
        signalKinds: ['cache-eviction-checkout'],
        requiredForMechanism: true,
        minimumDistinctMinutes: 3,
        evidenceTerms: ['cache eviction burst', 'checkout-session', 'checkout:session'],
      },
      {
        key: 'hit-rate-corroboration',
        title: 'Cache hit rate collapses',
        signalKinds: ['cache-hitrate-collapse'],
        requiredForMechanism: false,
        corroborating: true,
        maxMinutesAfterPrevious: 15,
        followsKeys: ['session-eviction'],
        evidenceTerms: ['hit_rate_percent', 'hit rate'],
      },
      {
        key: 'internal-session-failure',
        title: 'Checkout fails closed on missing session state',
        signalKinds: ['cache-impact'],
        requiredForMechanism: false,
        corroborating: true,
        maxMinutesAfterPrevious: 15,
        requiredAttributes: { publicImpact: false, failClosed: true },
        followsKeys: ['session-eviction'],
        precedesKeys: ['user-impact'],
        evidenceTerms: ['session_state_unavailable', 'cache_state_unavailable', 'cache session lookup failed'],
      },
      {
        key: 'user-impact',
        title: 'Checkout 5xx becomes user-visible',
        maxMinutesAfterPrevious: 15,
        signalKinds: ['cache-impact'],
        requiredForMechanism: false,
        impactStage: true,
        requiredAttributes: { publicImpact: true },
        evidenceTerms: ['status=5', 'cache_state_unavailable', 'session_state_unavailable'],
      },
      {
        key: 'mitigation',
        title: 'Prefetch pause or namespace protection begins mitigation',
        signalKinds: ['cache-mitigation'],
        requiredForMechanism: false,
        corroborating: true,
        maxMinutesAfterPrevious: 15,
        followsKeys: ['session-eviction', 'user-impact'],
        evidenceTerms: ['pause-recommendations-prefetch', 'prefetch paused', 'protect the checkout-session namespace'],
      },
      {
        key: 'recovery',
        title: 'Cache recovery evidence appears',
        signalKinds: ['cache-recovery'],
        requiredForMechanism: false,
        corroborating: true,
        maxMinutesAfterPrevious: 20,
        followsKeys: ['session-eviction', 'user-impact', 'mitigation'],
        evidenceTerms: ['hit rate recovered', 'cache latency recovered', 'evicted_keys=0'],
      },
    ],
  },
];

function sortedByTime(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  return [...signals].sort((left, right) => {
    const leftTime = left.timeMs ?? Number.MAX_SAFE_INTEGER;
    const rightTime = right.timeMs ?? Number.MAX_SAFE_INTEGER;
    if (leftTime !== rightTime) return leftTime - rightTime;
    if (left.filePath !== right.filePath) return left.filePath.localeCompare(right.filePath);
    return left.line - right.line;
  });
}

function distinctMinutes(signals: readonly EvidenceSignal[]): number {
  return new Set(
    signals
      .map((signal) => signal.timeMs)
      .filter((value): value is number => value !== undefined)
      .map((value) => Math.floor(value / 60_000)),
  ).size;
}

function longestConsecutiveMinuteRun(signals: readonly EvidenceSignal[]): number {
  const minutes = [...new Set(
    signals
      .map((signal) => signal.timeMs)
      .filter((value): value is number => value !== undefined)
      .map((value) => Math.floor(value / 60_000)),
  )].sort((left, right) => left - right);
  let best = 0;
  let current = 0;
  let previous: number | undefined;
  for (const minute of minutes) {
    current = previous !== undefined && minute === previous + 1 ? current + 1 : 1;
    best = Math.max(best, current);
    previous = minute;
  }
  return best;
}

function chooseTemporalSignal(
  candidates: readonly EvidenceSignal[],
  previousMs: number | undefined,
  requireTimestamp: boolean,
): { readonly signal?: EvidenceSignal; readonly failureReason?: string } {
  const timed = sortedByTime(candidates.filter((signal) => signal.timeMs !== undefined));
  if (requireTimestamp && timed.length === 0) return { failureReason: 'required causal evidence has no usable timestamp' };
  if (previousMs === undefined) {
    const first = timed[0] ?? sortedByTime(candidates)[0];
    return first === undefined ? { failureReason: 'no matching evidence signal' } : { signal: first };
  }
  const after = timed.find((signal) => signal.timeMs !== undefined && signal.timeMs >= previousMs);
  if (after !== undefined) return { signal: after };
  const untimed = candidates.find((signal) => signal.timeMs === undefined);
  if (!requireTimestamp && untimed !== undefined && timed.length === 0) return { signal: untimed };
  return { failureReason: 'matching evidence exists only before the previous causal stage' };
}

function qualifyingSustainedRun(signals: readonly EvidenceSignal[], minimumMinutes: number): readonly EvidenceSignal[] | undefined {
  const timed = sortedByTime(signals.filter((signal) => signal.timeMs !== undefined));
  const minutes = [...new Set(timed.map((signal) => Math.floor((signal.timeMs ?? 0) / 60_000)))].sort((left, right) => left - right);
  for (let startIndex = 0; startIndex < minutes.length; startIndex += 1) {
    const startMinute = minutes[startIndex];
    if (startMinute === undefined) continue;
    let runLength = 1;
    while (minutes[startIndex + runLength] === startMinute + runLength) runLength += 1;
    if (runLength >= minimumMinutes) {
      const allowedMinutes = new Set(Array.from({ length: minimumMinutes }, (_, offset) => startMinute + offset));
      return timed.filter((signal) => allowedMinutes.has(Math.floor((signal.timeMs ?? 0) / 60_000)));
    }
  }
  return undefined;
}

function firstSignalPerMinute(signals: readonly EvidenceSignal[]): readonly EvidenceSignal[] {
  const seenMinutes = new Set<number>();
  return sortedByTime(signals).filter((signal) => {
    if (signal.timeMs === undefined) return false;
    const minute = Math.floor(signal.timeMs / 60_000);
    if (seenMinutes.has(minute)) return false;
    seenMinutes.add(minute);
    return true;
  });
}

function evaluateStage(
  stage: CausalStageTemplate,
  signals: readonly EvidenceSignal[],
  previousMs: number | undefined,
): { readonly evaluation: CausalStageEvaluation; readonly nextMs: number | undefined } {
  let candidates = sortedByTime(signals.filter((signal) => {
    if (!stage.signalKinds.includes(signal.kind) || signal.polarity !== 'supporting') return false;
    return Object.entries(stage.requiredAttributes ?? {}).every(([key, expected]) => signal.attributes[key] === expected);
  }));
  if (candidates.length === 0) {
    return {
      evaluation: {
        key: stage.key,
        title: stage.title,
        requiredForMechanism: stage.requiredForMechanism,
        impactStage: stage.impactStage === true,
        corroborating: stage.corroborating === true,
        confirmed: false,
        signals: [],
        failureReason: 'no matching evidence signal',
      },
      nextMs: previousMs,
    };
  }
  const durationCandidates = previousMs === undefined
    ? candidates
    : candidates.filter((signal) => signal.timeMs !== undefined && signal.timeMs >= previousMs);
  if (stage.minimumDistinctMinutes !== undefined) {
    const sustainedRun = qualifyingSustainedRun(durationCandidates, stage.minimumDistinctMinutes);
    if (sustainedRun === undefined || longestConsecutiveMinuteRun(sustainedRun) < stage.minimumDistinctMinutes) {
      return {
        evaluation: {
          key: stage.key,
          title: stage.title,
          requiredForMechanism: stage.requiredForMechanism,
          impactStage: stage.impactStage === true,
          corroborating: stage.corroborating === true,
          confirmed: false,
          signals: candidates.slice(0, 2),
          ...(candidates[0]?.observedAt === undefined ? {} : { at: candidates[0].observedAt }),
          failureReason: `evidence is not sustained for ${String(stage.minimumDistinctMinutes)} consecutive minutes`,
        },
        nextMs: previousMs,
      };
    }
    candidates = firstSignalPerMinute(sustainedRun);
  }
  const chosen = chooseTemporalSignal(candidates, previousMs, stage.requiredForMechanism || stage.impactStage === true);
  if (chosen.signal === undefined) {
    return {
      evaluation: {
        key: stage.key,
        title: stage.title,
        requiredForMechanism: stage.requiredForMechanism,
        impactStage: stage.impactStage === true,
        corroborating: stage.corroborating === true,
        confirmed: false,
        signals: candidates.slice(0, 2),
        ...(candidates[0]?.observedAt === undefined ? {} : { at: candidates[0].observedAt }),
        ...(chosen.failureReason === undefined ? {} : { failureReason: chosen.failureReason }),
      },
      nextMs: previousMs,
    };
  }
  const chosenMsForGap = chosen.signal.timeMs;
  if (
    stage.maxMinutesAfterPrevious !== undefined &&
    previousMs !== undefined &&
    chosenMsForGap !== undefined &&
    chosenMsForGap - previousMs > stage.maxMinutesAfterPrevious * 60_000
  ) {
    return {
      evaluation: {
        key: stage.key,
        title: stage.title,
        requiredForMechanism: stage.requiredForMechanism,
        impactStage: stage.impactStage === true,
        corroborating: stage.corroborating === true,
        confirmed: false,
        signals: [chosen.signal],
        ...(chosen.signal.observedAt === undefined ? {} : { at: chosen.signal.observedAt }),
        failureReason: `matching evidence is more than ${String(stage.maxMinutesAfterPrevious)} minutes after the previous causal stage`,
      },
      nextMs: previousMs,
    };
  }
  const selectedSignalCount = Math.max(2, stage.minimumDistinctMinutes ?? 0);
  const chosenMs = chosen.signal.timeMs;
  const corroborating = sortedByTime(candidates.filter((candidate) =>
    candidate !== chosen.signal &&
    (chosenMs === undefined || candidate.timeMs === undefined || candidate.timeMs >= chosenMs),
  ));
  const selectedSignals = [chosen.signal, ...corroborating].slice(0, selectedSignalCount);
  return {
    evaluation: {
      key: stage.key,
      title: stage.title,
      requiredForMechanism: stage.requiredForMechanism,
      impactStage: stage.impactStage === true,
      corroborating: stage.corroborating === true,
      confirmed: true,
      signals: selectedSignals,
      ...(chosen.signal.observedAt === undefined ? {} : { at: chosen.signal.observedAt }),
    },
    nextMs: chosen.signal.timeMs ?? previousMs,
  };
}

function enforceTemporalFollows(template: CausalChainTemplate, stages: readonly CausalStageEvaluation[]): readonly CausalStageEvaluation[] {
  const templatesByKey = new Map(template.stages.map((stage) => [stage.key, stage] as const));
  return stages.map((stage) => {
    const followsKeys = templatesByKey.get(stage.key)?.followsKeys ?? [];
    if (!stage.confirmed || followsKeys.length === 0) return stage;
    const anchorStages = followsKeys.map((key) => stages.find((candidate) => candidate.key === key));
    if (anchorStages.some((candidate) => candidate?.confirmed !== true || candidate.at === undefined)) {
      return { ...stage, confirmed: false, failureReason: 'a required preceding corroborating stage is missing or unconfirmed' };
    }
    const anchorTimes = anchorStages
      .map((candidate) => timestampMs(candidate?.at ?? ''))
      .filter((value): value is number => value !== null);
    if (anchorTimes.length !== followsKeys.length) return { ...stage, confirmed: false, failureReason: 'a preceding causal stage has no usable timestamp' };
    const stageTime = stage.at === undefined ? null : timestampMs(stage.at);
    const latestAnchor = Math.max(...anchorTimes);
    if (stageTime === null) {
      return { ...stage, confirmed: false, failureReason: 'corroborating evidence has no usable timestamp for temporal ordering' };
    }
    if (stageTime < latestAnchor) {
      return { ...stage, confirmed: false, failureReason: 'corroborating evidence occurs before a causal stage it claims to follow' };
    }
    const precedesKeys = templatesByKey.get(stage.key)?.precedesKeys ?? [];
    for (const key of precedesKeys) {
      const successor = stages.find((candidate) => candidate.key === key);
      if (successor?.confirmed !== true || successor.at === undefined) continue;
      const successorTime = timestampMs(successor.at);
      if (successorTime !== null && stageTime > successorTime) {
        return { ...stage, confirmed: false, failureReason: 'corroborating evidence occurs after the causal stage it is claimed to precede' };
      }
    }
    return stage;
  });
}

function evaluateTemplate(template: CausalChainTemplate, evidenceSignals: readonly EvidenceSignal[]): CausalChainEvaluation {
  let previousMs: number | undefined;
  const stages: CausalStageEvaluation[] = [];
  for (const stage of template.stages) {
    const evaluated = evaluateStage(stage, evidenceSignals, previousMs);
    stages.push(evaluated.evaluation);
    if (stage.requiredForMechanism || stage.impactStage === true) previousMs = evaluated.nextMs;
  }
  const orderedStages = enforceTemporalFollows(template, stages);
  const requiredStages = orderedStages.filter((stage) => stage.requiredForMechanism);
  const mechanismConfirmed = requiredStages.every((stage) => stage.confirmed);
  const impactStage = orderedStages.find((stage) => stage.impactStage);
  const impactConfirmed = impactStage?.confirmed === true;
  const contradictions = evidenceSignals.filter((signal) => signal.polarity === 'exculpatory' && template.contradictionKinds.includes(signal.kind));

  let confidence = 0;
  if (mechanismConfirmed) {
    confidence = 0.5 + requiredStages.filter((stage) => stage.confirmed).length * 0.12;
    if (impactConfirmed) confidence += 0.1;
    confidence += Math.min(0.09, orderedStages.filter((stage) => stage.corroborating && stage.confirmed).length * 0.03);
    confidence -= Math.min(0.12, contradictions.length * 0.04);
    if (!impactConfirmed) confidence = Math.min(confidence, 0.74);
    confidence = Math.max(0.35, Math.min(0.95, Number(confidence.toFixed(3))));
  }

  return {
    id: template.id,
    initiatingCause: template.initiatingCause,
    initiatingHypothesis: template.initiatingHypothesis,
    firstAction: template.firstAction,
    postgresPoolIsDownstreamMechanism: template.postgresPoolIsDownstreamMechanism,
    expectedRedHerrings: template.expectedRedHerrings,
    stages: orderedStages,
    mechanismConfirmed,
    impactConfirmed,
    confidence,
    contradictions,
    evidenceTermsByStage: template.stages
      .filter((stage) => stage.requiredForMechanism || stage.impactStage === true)
      .map((stage) => stage.evidenceTerms),
  };
}

function providerIsExcluded(assessment: HypothesisAssessment | undefined): boolean {
  if (assessment === undefined || assessment.signals.length === 0) return false;
  const activeProviderEvidence = assessment.signals.some((signal) =>
    signal.polarity === 'supporting' &&
    (signal.kind === 'provider-outage' || signal.kind === 'provider-timeout'),
  );
  return !activeProviderEvidence;
}

function cacheIsExcluded(assessment: HypothesisAssessment | undefined): boolean {
  if (assessment === undefined || assessment.signals.length === 0) return false;
  const activeCacheEvidence = assessment.signals.some((signal) =>
    signal.polarity === 'supporting' &&
    (signal.kind === 'cache-pressure' || signal.kind === 'cache-eviction-checkout' || signal.kind === 'cache-impact'),
  );
  return !activeCacheEvidence;
}

function deployIsExcluded(assessment: HypothesisAssessment | undefined): boolean {
  if (assessment === undefined || assessment.signals.length === 0) return false;
  const positiveEnablement = assessment.signals.some((signal) => signal.kind === 'deploy-enabled' && signal.polarity === 'supporting');
  const directExculpation = assessment.signals.some((signal) =>
    signal.polarity === 'exculpatory' &&
    (signal.kind === 'deploy-disabled' || signal.kind === 'deploy-healthy'),
  );
  return !positiveEnablement && directExculpation;
}

function deriveExpectedRedHerrings(template: CausalChainTemplate, assessments: readonly HypothesisAssessment[]): readonly RedHerringHypothesis[] {
  const byId = new Map(assessments.map((assessment) => [assessment.id, assessment] as const));
  const excluded: RedHerringHypothesis[] = [];
  if (template.id === 'cache-checkout-session-eviction') {
    if (deployIsExcluded(byId.get('bad-deploy'))) excluded.push('bad_deploy');
    if (providerIsExcluded(byId.get('provider-failure'))) excluded.push('provider_failure');
  } else {
    if (cacheIsExcluded(byId.get('cache-failure'))) excluded.push('cache_failure');
    if (providerIsExcluded(byId.get('provider-failure'))) excluded.push('provider_failure');
  }
  return excluded;
}

export function analyzeCausalEvidence(assessments: readonly HypothesisAssessment[]): CausalAnalysis {
  const evidenceSignals = assessments.flatMap((assessment) => assessment.signals);
  const evaluations = CAUSAL_CHAIN_TEMPLATES.map((template) => {
    const evaluation = evaluateTemplate(template, evidenceSignals);
    return { ...evaluation, expectedRedHerrings: deriveExpectedRedHerrings(template, assessments) };
  });
  const confirmed = evaluations
    .filter((evaluation) => evaluation.mechanismConfirmed)
    .sort((left, right) => {
      if (left.impactConfirmed !== right.impactConfirmed) return left.impactConfirmed ? -1 : 1;
      if (left.confidence !== right.confidence) return right.confidence - left.confidence;
      return right.stages.filter((stage) => stage.confirmed).length - left.stages.filter((stage) => stage.confirmed).length;
    });
  return {
    assessments,
    evaluations,
    ...(confirmed[0] === undefined ? {} : { selected: confirmed[0] }),
  };
}

function citationIds(signals: readonly EvidenceSignal[], limit = 2): readonly string[] {
  return [...new Set(signals.map((signal) => signal.citationId).filter((value): value is string => value !== undefined))].slice(0, limit);
}

function stageByKey(evaluation: CausalChainEvaluation, key: string): CausalStageEvaluation | undefined {
  return evaluation.stages.find((stage) => stage.key === key);
}

function firstSignal(stage: CausalStageEvaluation | undefined): EvidenceSignal | undefined {
  return stage?.signals[0];
}

function stageTextAttribute(stage: CausalStageEvaluation | undefined, key: string): string | undefined {
  for (const signal of stage?.signals ?? []) {
    const value = signal.attributes[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function stageNumberAttribute(stage: CausalStageEvaluation | undefined, key: string): number | undefined {
  for (const signal of stage?.signals ?? []) {
    const value = signal.attributes[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function textAttribute(signal: EvidenceSignal | undefined, key: string): string | undefined {
  const value = signal?.attributes[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberAttribute(signal: EvidenceSignal | undefined, key: string): number | undefined {
  const value = signal?.attributes[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function utcMinute(at: string | undefined): string {
  return at === undefined ? 'the cited time' : `${at.slice(11, 16)} UTC`;
}

function timelineEvent(
  stage: CausalStageEvaluation | undefined,
  title: string,
  detail: string,
  citationLimit = 2,
): TimelineEvent | null {
  if (stage?.confirmed !== true || stage.at === undefined) return null;
  const ids = citationIds(stage.signals, citationLimit);
  if (ids.length === 0) return null;
  return { at: stage.at, title, detail, citationIds: ids };
}

function sortTimeline(events: readonly (TimelineEvent | null)[]): readonly TimelineEvent[] {
  return events
    .filter((event): event is TimelineEvent => event !== null)
    .sort((left, right) => {
      const leftMs = timestampMs(left.at) ?? Number.MAX_SAFE_INTEGER;
      const rightMs = timestampMs(right.at) ?? Number.MAX_SAFE_INTEGER;
      return leftMs - rightMs;
    });
}

function deploymentTimeline(evaluation: CausalChainEvaluation): readonly TimelineEvent[] {
  const trigger = stageByKey(evaluation, 'trigger');
  const mechanism = stageByKey(evaluation, 'mechanism');
  const pool = stageByKey(evaluation, 'resource-exhaustion');
  const impact = stageByKey(evaluation, 'user-impact');
  const service = stageTextAttribute(trigger, 'service') ?? 'payments-service';
  const version = stageTextAttribute(trigger, 'version') ?? 'the deployed version';
  const flag = stageTextAttribute(trigger, 'flag') ?? 'the settlement feature flag';
  const rollout = stageNumberAttribute(trigger, 'rolloutPercent');
  return sortTimeline([
    timelineEvent(
      trigger,
      `Payments canary enables ${flag}`,
      `Deploy notes and runtime logs agree that ${service} ${formatVersion(version)} started a ${String(rollout ?? 'canary')}% canary with the new settlement path enabled.`,
    ),
    timelineEvent(
      mechanism,
      'Settlement-v2 skips connection release',
      'The first idempotency-hit path appears with connection_release=skipped.',
    ),
    timelineEvent(
      pool,
      'Postgres pool reaches exhaustion',
      'payments-service logs pg_pool_exhausted while metrics corroborate very high connection utilization with waiting clients.',
      3,
    ),
    timelineEvent(
      impact,
      'Checkout 5xx becomes user-visible',
      'Gateway and checkout logs show upstream payments timeouts turning into 502 responses.',
    ),
  ]);
}

function cacheTimeline(evaluation: CausalChainEvaluation): readonly TimelineEvent[] {
  const pressure = stageByKey(evaluation, 'cache-pressure');
  const eviction = stageByKey(evaluation, 'session-eviction');
  const hitRate = stageByKey(evaluation, 'hit-rate-corroboration');
  const internalFailure = stageByKey(evaluation, 'internal-session-failure');
  const impact = stageByKey(evaluation, 'user-impact');
  const mitigation = stageByKey(evaluation, 'mitigation');
  const recovery = stageByKey(evaluation, 'recovery');
  return sortTimeline([
    timelineEvent(
      pressure,
      'Recommendations prefetch fills shared Redis memory',
      'A prefetch job starts before memory pressure and eviction evidence, establishing the cache-pressure trigger.',
    ),
    timelineEvent(
      eviction,
      'Redis evicts live checkout-session keys',
      'Eviction evidence is sustained across multiple minutes and names the checkout-session key namespace.',
      3,
    ),
    timelineEvent(
      hitRate,
      'Cache hit rate collapses',
      'Redis hit-rate metrics corroborate that the evictions are affecting live checkout session lookups.',
    ),
    timelineEvent(
      internalFailure,
      'Checkout fails closed on session state',
      'Checkout-service evidence explicitly fails closed on cache-specific session-state loss inside the incident episode.',
    ),
    timelineEvent(
      impact,
      'Checkout 5xx becomes user-visible',
      `${firstSignal(impact)?.filePath ?? 'Edge evidence'} shows cache-specific state loss becoming externally visible checkout 5xx responses rather than payments or Postgres timeouts.`,
    ),
    timelineEvent(
      mitigation,
      'Prefetch pause begins mitigation',
      'Operators pause the recommendations prefetch and protect the checkout-session namespace.',
    ),
    timelineEvent(
      recovery,
      'Cache hit rate recovers',
      'Recovery evidence follows the mitigation rather than appearing before user impact.',
    ),
  ]);
}

function deploymentRootCause(evaluation: CausalChainEvaluation): string {
  const triggerStage = stageByKey(evaluation, 'trigger');
  const service = stageTextAttribute(triggerStage, 'service') ?? 'payments-service';
  const version = stageTextAttribute(triggerStage, 'version') ?? 'v2.18.0';
  const flag = stageTextAttribute(triggerStage, 'flag') ?? 'SETTLEMENT_V2';
  const deployAt = utcMinute(stageByKey(evaluation, 'trigger')?.at);
  const impactAt = utcMinute(stageByKey(evaluation, 'user-impact')?.at);
  return evaluation.impactConfirmed
    ? `${service} ${formatVersion(version)} enabled ${flag} at ${deployAt}; the new idempotent settlement path skipped releasing Postgres connections, exhausting the pool and causing checkout 5xx responses by ${impactAt}.`
    : `${service} ${formatVersion(version)} enabled ${flag} at ${deployAt} and the settlement path skipped releasing Postgres connections, exhausting the pool; the retrieved evidence does not independently prove the user-visible checkout impact.`;
}

function cacheRootCause(evaluation: CausalChainEvaluation): string {
  const evictionAt = utcMinute(stageByKey(evaluation, 'session-eviction')?.at);
  const internalFailureConfirmed = stageByKey(evaluation, 'internal-session-failure')?.confirmed === true;
  const consequence = internalFailureConfirmed
    ? 'so checkout-service failed closed on missing session state and checkout 5xx became user-visible.'
    : 'so cache-specific checkout session-state loss became externally visible as checkout 5xx.';
  return evaluation.impactConfirmed
    ? `A recommendations prefetch filled the shared Redis instance; sustained maxmemory eviction removed live checkout-session keys by ${evictionAt}, ${consequence}`
    : `A recommendations prefetch filled the shared Redis instance and sustained maxmemory eviction removed live checkout-session keys by ${evictionAt}; the retrieved evidence does not independently prove the user-visible checkout impact.`;
}

function assessmentFor(assessments: readonly HypothesisAssessment[], id: HypothesisId): HypothesisAssessment | undefined {
  return assessments.find((assessment) => assessment.id === id);
}

function providerEvidenceIsWeak(assessment: HypothesisAssessment | undefined): boolean {
  if (assessment === undefined || assessment.signals.length === 0) return false;
  const positiveOutage = assessment.signals.some((signal) =>
    signal.polarity === 'supporting' &&
    (signal.kind === 'provider-outage' || signal.kind === 'provider-timeout'),
  );
  const weakOrNegative = assessment.signals.some((signal) =>
    (signal.kind === 'provider-timeout' && signal.polarity !== 'supporting') ||
    signal.kind === 'provider-success' ||
    signal.kind === 'provider-no-outage',
  );
  return weakOrNegative && !positiveOutage;
}

function deploymentAlternatives(assessments: readonly HypothesisAssessment[]): string {
  const cache = assessmentFor(assessments, 'cache-failure');
  const provider = assessmentFor(assessments, 'provider-failure');
  const cacheWeak = cache !== undefined && cache.signals.length > 0 && cache.signals.every((signal) => signal.polarity !== 'supporting' || signal.kind === 'cache-recovery');
  const providerWeak = providerEvidenceIsWeak(provider);
  if (cacheWeak && providerWeak) return 'Redis and provider anomalies are isolated or exculpatory red herrings.';
  if (cache === undefined || provider === undefined) return 'Alternative-hypothesis exclusions are limited because at least one Redis/provider search did not conclude.';
  const clauses: string[] = [];
  if (cacheWeak) clauses.push('Redis anomalies are isolated or exculpatory');
  else if (cache.signals.length === 0) clauses.push('the Redis search completed without causal evidence');
  else clauses.push('Redis evidence does not form a stronger complete chain than the selected deploy chain');
  if (providerWeak) clauses.push('provider evidence is isolated or negative');
  else if (provider.signals.length === 0) clauses.push('the provider search completed without causal evidence');
  else clauses.push('provider evidence requires attention rather than dismissal as a red herring');
  return `${clauses.join('; ')}.`;
}

function cacheDeployClause(assessments: readonly HypothesisAssessment[]): string {
  const deploy = assessmentFor(assessments, 'bad-deploy');
  if (deploy === undefined) return 'deploy exclusion is limited because the deploy search did not conclude';
  const positiveEnablement = deploy.signals.some((signal) => signal.kind === 'deploy-enabled' && signal.polarity === 'supporting');
  if (positiveEnablement) return 'the payments deployment remains a live alternative rather than an excluded red herring';
  const flagDisabled = deploy.signals.some((signal) => signal.kind === 'deploy-disabled' && signal.polarity === 'exculpatory');
  const canaryHealthy = deploy.signals.some((signal) => signal.kind === 'deploy-healthy' && signal.polarity === 'exculpatory');
  const rollbackContraindicated = deploy.signals.some((signal) => signal.kind === 'rollback-contraindicated' && signal.polarity === 'exculpatory');
  const facts: string[] = [];
  if (flagDisabled) facts.push('its settlement flag remained disabled');
  if (canaryHealthy) facts.push('canary health stayed clean');
  if (facts.length === 2) return `the payments deployment is exculpatory because ${facts.join(' and ')}`;
  if (facts.length === 1) return `the payments deployment is partly exculpated because ${facts[0]}`;
  if (rollbackContraindicated) return 'rollback is contraindicated, but that evidence alone does not prove the deployment innocent';
  if (deploy.signals.length === 0) return 'the deploy search completed without causal evidence';
  return 'the deploy evidence does not prove a competing causal chain';
}

function cacheAlternatives(assessments: readonly HypothesisAssessment[]): string {
  const provider = assessmentFor(assessments, 'provider-failure');
  const providerWeak = providerEvidenceIsWeak(provider);
  const providerClause = provider === undefined
    ? 'provider exclusion is limited because the provider search did not conclude'
    : providerWeak
      ? 'provider evidence is isolated or negative'
      : provider.signals.length === 0
        ? 'the provider search completed without causal evidence'
        : 'provider evidence requires attention rather than dismissal as a red herring';
  const deployClause = cacheDeployClause(assessments);
  return `${deployClause.charAt(0).toUpperCase()}${deployClause.slice(1)}; ${providerClause}.`;
}

function postgresCacheAlternative(assessments: readonly HypothesisAssessment[]): string {
  const database = assessmentFor(assessments, 'database-saturation');
  if (database === undefined) return 'Postgres exclusion is limited because the database search did not conclude.';
  const exhaustion = database.signals.some((signal) => signal.kind === 'postgres-exhaustion' && signal.polarity === 'supporting');
  if (exhaustion) return 'Postgres exhaustion evidence is present and cannot be dismissed as moderate elevation.';
  const metrics = database.signals.filter((signal) => signal.kind === 'postgres-metric');
  if (metrics.length > 0) return 'Postgres elevation is moderate and lacks pool-exhaustion evidence.';
  return 'Postgres saturation evidence was not retrieved.';
}

function deploymentSummary(evaluation: CausalChainEvaluation, analysis: CausalAnalysis): string {
  const alternatives = deploymentAlternatives(analysis.assessments);
  return evaluation.impactConfirmed
    ? `The strongest evidence-backed causal chain is deploy → feature flag → connection leak → Postgres pool exhaustion → payments timeouts → checkout 5xx. Database saturation is real evidence, but it is the mechanism rather than the initiating cause. ${alternatives}`
    : `The retrieved evidence proves deploy → feature flag → connection leak → Postgres pool exhaustion, but it does not prove the downstream checkout impact; the report therefore stops before claiming user-visible causation. ${alternatives}`;
}

function cacheSummary(evaluation: CausalChainEvaluation, analysis: CausalAnalysis): string {
  const alternatives = cacheAlternatives(analysis.assessments);
  const postgres = postgresCacheAlternative(analysis.assessments);
  return evaluation.impactConfirmed
    ? `The strongest evidence-backed causal chain is prefetch pressure → sustained Redis maxmemory eviction → checkout-session state loss → fail-closed checkout 5xx. ${postgres} ${alternatives}`
    : `The retrieved evidence proves prefetch pressure and sustained Redis checkout-session eviction, but it does not prove the downstream checkout impact; the report therefore stops before claiming user-visible causation. ${alternatives}`;
}

function deploymentRemediation(): readonly RemediationStep[] {
  return [
    {
      order: 1,
      title: 'Disable SETTLEMENT_V2 or roll back payments-service',
      detail: 'Use the documented rollback to v2.17.4; no schema migration is required.',
    },
    {
      order: 2,
      title: 'Drain settlement workers',
      detail: 'Restart or drain workers so borrowed Postgres connections are released safely.',
    },
    {
      order: 3,
      title: 'Verify recovery on the two causal metrics',
      detail: 'Confirm active_connections falls below 120, waiting_clients returns to zero, and checkout 5xx stays down for ten minutes.',
    },
    {
      order: 4,
      title: 'Add the regression guard',
      detail: 'Cover idempotency-hit settlement paths with a connection-release test and alert before pool utilization crosses 80%.',
    },
  ];
}

function cacheRemediation(): readonly RemediationStep[] {
  return [
    {
      order: 1,
      title: 'Pause the recommendations prefetch and protect or scale the Redis checkout-session namespace',
      detail: 'Stop new cache memory pressure, then resize Redis or move checkout-session keys to a protected namespace/instance before reopening traffic.',
    },
    {
      order: 2,
      title: 'Verify cache recovery before reopening checkout',
      detail: 'Confirm evicted_keys returns to zero, checkout-session hit rate recovers, and fail-closed checkout responses stop for ten minutes.',
    },
    {
      order: 3,
      title: 'Do not roll back the innocent payments canary as the primary action',
      detail: 'The cited deploy evidence shows the settlement flag disabled and healthy settlement behavior; keep it under observation rather than treating it as root cause.',
    },
    {
      order: 4,
      title: 'Add eviction and namespace guardrails',
      detail: 'Alert on sustained checkout-session evictions and cap recommendations-prefetch memory before shared-cache maxmemory is reached.',
    },
  ];
}

export function causalVerdictFor(evaluation: CausalChainEvaluation): CausalVerdict {
  return {
    chainConfirmed: evaluation.mechanismConfirmed,
    initiatingCause: evaluation.initiatingCause,
    postgresPoolIsDownstreamMechanism: evaluation.postgresPoolIsDownstreamMechanism,
    checkoutImpactConfirmed: evaluation.impactConfirmed,
    firstAction: evaluation.firstAction,
    redHerringsExcluded: evaluation.expectedRedHerrings,
  };
}

type ReconcilerMode = 'deterministic' | 'gemini' | 'gemini-fallback';

function fallbackConfidence(assessments: readonly HypothesisAssessment[]): number {
  const badDeploy = assessments.find((assessment) => assessment.id === 'bad-deploy');
  const hasPositiveDeploy = badDeploy?.signals.some((signal) => signal.kind === 'deploy-enabled' && signal.polarity === 'supporting') === true;
  const maxScore = Math.max(0, ...assessments.map((assessment) => assessment.score));
  return hasPositiveDeploy
    ? Math.min(0.68, 0.32 + (badDeploy?.score ?? 0) * 0.3)
    : Math.min(0.4, maxScore * 0.35);
}

function fallbackReport(analysis: CausalAnalysis): Pick<IncidentReport, 'rootCause' | 'confidence' | 'summary' | 'timeline' | 'remediation'> {
  const badDeploy = analysis.assessments.find((assessment) => assessment.id === 'bad-deploy');
  const hasPositiveDeploy = badDeploy?.signals.some((signal) => signal.kind === 'deploy-enabled' && signal.polarity === 'supporting') === true;
  return {
    rootCause: hasPositiveDeploy
      ? 'A payments deployment is present, but the evidence bundle does not prove the full causal chain; treat the deploy as a high-priority suspect rather than confirmed root cause.'
      : 'Inconclusive: the evidence bundle does not contain enough coherent, temporally ordered causal evidence to prove a root cause.',
    confidence: Number(fallbackConfidence(analysis.assessments).toFixed(3)),
    summary: 'The agents could not prove a complete causal chain from the available citations. The report therefore stays conservative instead of inventing a root cause.',
    timeline: [],
    remediation: [
      {
        order: 1,
        title: 'Preserve the evidence bundle',
        detail: 'Checkpoint the current state before collecting more evidence or attempting mitigation.',
      },
      {
        order: 2,
        title: 'Collect the missing causal evidence',
        detail: 'Add deploy, service, database, cache, provider and user-visible failure evidence before declaring a root cause.',
      },
    ],
  };
}

export function buildDeterministicIncidentReport(
  run: InvestigationRun,
  analysis: CausalAnalysis,
  reconcilerMode: ReconcilerMode,
): IncidentReport {
  const selected = analysis.selected;
  const base = selected === undefined
    ? fallbackReport(analysis)
    : selected.id === 'payments-settlement-connection-leak'
      ? {
          rootCause: deploymentRootCause(selected),
          confidence: selected.confidence,
          summary: deploymentSummary(selected, analysis),
          timeline: deploymentTimeline(selected),
          remediation: deploymentRemediation(),
        }
      : {
          rootCause: cacheRootCause(selected),
          confidence: selected.confidence,
          summary: cacheSummary(selected, analysis),
          timeline: cacheTimeline(selected),
          remediation: cacheRemediation(),
        };

  const adapterCaveat =
    run.adapterMode === 'mock'
      ? 'Mock mode performs real local file searches and citations; checkpoint/branch/diff rows are simulated in this mode. The separate first live Archil smoke verified the real operations.'
      : 'Archil mode uses real disk object writes, parallel grep, checkpoints, branch artifact mirrors and root checkpoint diff; grep searches read the root evidence because the Archil grep API has no branch selector.';
  const reconcilerCaveat =
    reconcilerMode === 'gemini'
      ? 'Gemini structured causal verdict agreed with the deterministic evidence-backed chain and citation-time ordering; deterministic evidence rules render the published causal facts and remediation. Model free text is not published or treated as independent proof.'
      : reconcilerMode === 'gemini-fallback'
        ? 'Gemini validation was unavailable or returned ungrounded output, so this report uses the deterministic evidence-rule fallback.'
        : 'The reconciler is deterministic evidence-rule logic: confidence, causal selection and timeline citations are derived from the search results.';
  return {
    ...base,
    caveats: [...new Set([
      'This run uses a synthetic incident fixture; it contains no production or customer data.',
      ...(run.hypotheses.some((hypothesis) => hypothesis.status === 'failed')
        ? ['At least one hypothesis agent degraded during search; unaffected agents still completed and the report is based only on evidence that was actually retrieved.']
        : []),
      adapterCaveat,
      reconcilerCaveat,
    ])],
  };
}

export function templateFor(evaluation: CausalChainEvaluation): CausalChainTemplate {
  const found = CAUSAL_CHAIN_TEMPLATES.find((template) => template.id === evaluation.id);
  if (found === undefined) throw new Error(`missing causal chain template: ${evaluation.id}`);
  return found;
}

export function citationEvidenceMatches(citations: readonly EvidenceCitation[], terms: readonly string[]): boolean {
  return citations.some((citation) => {
    const text = `${citation.filePath}\n${citation.excerpt}`.toLowerCase();
    return terms.some((term) => text.includes(term));
  });
}

export function firstEvidenceTime(citations: readonly EvidenceCitation[], terms: readonly string[]): number | null {
  const times = citations
    .filter((citation) => citationEvidenceMatches([citation], terms))
    .map((citation) => citation.observedAt)
    .filter((value): value is string => value !== undefined)
    .map((value) => timestampMs(value))
    .filter((value): value is number => value !== null)
    .sort((left, right) => left - right);
  return times[0] ?? null;
}
