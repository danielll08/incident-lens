import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { EvidenceFileSummary } from '../../shared/contract.js';
import type { EvidenceBundleSummary, EvidenceStore, GrepMatch, GrepOptions } from './store.js';
import { evidenceKindForPath } from './store.js';

function toPosixPath(path: string): string {
  return path.split(sep).join('/');
}

async function listFilesRecursive(rootDir: string, currentDir = rootDir): Promise<readonly string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const absolute = join(currentDir, entry.name);
      if (entry.isDirectory()) return listFilesRecursive(rootDir, absolute);
      if (entry.isFile()) return [toPosixPath(relative(rootDir, absolute))];
      return [];
    }),
  );
  return nested.flat().sort();
}

async function listEvidencePaths(rootDir: string): Promise<readonly string[]> {
  try {
    const manifestRaw = await readFile(join(rootDir, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(manifestRaw) as unknown;
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')) {
      return [...parsed].sort();
    }
  } catch {
    return listFilesRecursive(rootDir);
  }
  return listFilesRecursive(rootDir);
}

function directoryMatches(path: string, directory: string | undefined): boolean {
  if (directory === undefined || directory === '') return true;
  const normalized = directory.replace(/^\/+|\/+$/g, '');
  if (normalized === '') return true;
  return path === normalized || path.startsWith(`${normalized}/`);
}

/** Deterministic local evidence store used for account-free development and tests. */
export class MockEvidenceStore implements EvidenceStore {
  readonly mode = 'mock' as const;

  constructor(private readonly rootDir: string) {}

  async prepareBundle(): Promise<EvidenceBundleSummary> {
    const paths = await listEvidencePaths(this.rootDir);
    const files: EvidenceFileSummary[] = [];
    for (const path of paths) {
      const info = await stat(join(this.rootDir, path));
      files.push({ path, bytes: info.size, kind: evidenceKindForPath(path) });
    }
    return {
      files,
      totalBytes: files.reduce((total, file) => total + file.bytes, 0),
    };
  }

  async grep(options: GrepOptions): Promise<readonly GrepMatch[]> {
    const maxResults = options.maxResults ?? 50;
    const contextBefore = Math.max(0, options.contextBefore ?? 0);
    const contextAfter = Math.max(0, options.contextAfter ?? 0);
    const expression = new RegExp(options.pattern, options.ignoreCase === true ? 'i' : '');
    const paths = (await listEvidencePaths(this.rootDir)).filter((path) =>
      directoryMatches(path, options.directory),
    );
    const matches: GrepMatch[] = [];

    outer: for (const path of paths) {
      const text = await readFile(join(this.rootDir, path), 'utf8');
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const lineText = lines[index];
        if (lineText === undefined || !expression.test(lineText)) continue;
        const before = lines.slice(Math.max(0, index - contextBefore), index);
        const after = lines.slice(index + 1, index + 1 + contextAfter);
        matches.push({
          filePath: path,
          line: index + 1,
          text: lineText,
          before,
          after,
        });
        if (matches.length >= maxResults) break outer;
      }
    }
    return matches;
  }
}
