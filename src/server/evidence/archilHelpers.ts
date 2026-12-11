import type { HypothesisId } from '../../shared/contract.js';

export const SUPPORTED_ARCHIL_REGIONS = ['aws-us-east-1', 'aws-us-west-2', 'aws-eu-west-1'] as const;

export interface RemoteGrepMatchLike {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export function requireSupportedArchilRegion(region: string | null): string {
  if (region !== null && (SUPPORTED_ARCHIL_REGIONS as readonly string[]).includes(region)) return region;
  throw new Error('archil-config-invalid: ARCHIL_REGION must be aws-us-east-1, aws-us-west-2, or aws-eu-west-1');
}

export function archilRegionHostPart(region: string): string {
  return region.replace(/^aws-/, '');
}

export function archilControlPlaneBaseUrl(region: string): string {
  return `https://control.green.${archilRegionHostPart(region)}.aws.prod.archil.com`;
}

export function archilS3BaseUrl(region: string): string {
  return `https://s3.green.${archilRegionHostPart(region)}.aws.prod.archil.com`;
}

export function safeLifecycleSuffix(runId: string): string {
  const normalized = runId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const suffix = normalized.slice(-18).replace(/^[-_]+/, '');
  if (suffix.length === 0) throw new Error('archil-lifecycle-name-invalid: run id has no safe characters');
  return suffix;
}

export function checkpointName(prefix: 'cp-base' | 'cp-final', runId: string): string {
  return `${prefix}-${safeLifecycleSuffix(runId)}`;
}

export function hypothesisBranchName(runId: string, hypothesisId: HypothesisId): string {
  const safeHypothesis = hypothesisId.replace(/[^a-zA-Z0-9_-]/g, '-');
  return `hyp-${safeHypothesis}-${safeLifecycleSuffix(runId)}`;
}

export function grepGlobsForDirectory(
  directory: string | undefined,
  corpusPaths: readonly string[],
): readonly string[] | undefined {
  if (directory === undefined || directory === '' || directory === '/') return [...corpusPaths].sort();
  const normalized = directory.replace(/^\/+|\/+$/g, '');
  if (normalized === '') return [...corpusPaths].sort();
  const exact = corpusPaths.filter((path) => path === normalized);
  if (exact.length > 0) return exact;
  const nested = corpusPaths.filter((path) => path.startsWith(`${normalized}/`)).sort();
  return nested;
}

export function sortRemoteMatches<T extends RemoteGrepMatchLike>(matches: readonly T[], maxResults: number): readonly T[] {
  return [...matches]
    .sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line)
    .slice(0, maxResults);
}

export function encodeS3Key(key: string): string {
  return key.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

export function nonEmptyLines(text: string): readonly string[] {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}
