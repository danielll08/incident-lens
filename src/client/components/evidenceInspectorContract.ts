import type { EvidenceCitation, EvidenceFileContent } from '../../shared/contract.js';

export type EvidenceFileLoader = (path: string) => Promise<EvidenceFileContent>;

export interface EvidenceInspectorProps {
  readonly citation: EvidenceCitation | null;
  readonly loadFile: EvidenceFileLoader;
  readonly onClose: () => void;
}

export function citationExcerptForComparison(excerpt: string): string {
  const trimmed = excerpt.trim();
  if (!trimmed.endsWith('…')) return trimmed;
  return trimmed.slice(0, -1).trimEnd();
}

export function citationMatchesFileLine(lineText: string, excerpt: string): boolean {
  const expected = citationExcerptForComparison(excerpt);
  return expected !== '' && lineText.trim().startsWith(expected);
}
