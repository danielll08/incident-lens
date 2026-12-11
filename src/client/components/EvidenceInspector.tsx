import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { EvidenceCitation, EvidenceFileContent } from '../../shared/contract';
import { citationMatchesFileLine, type EvidenceFileLoader, type EvidenceInspectorProps } from './evidenceInspectorContract';
import './EvidenceInspector.css';

type FileResult = {
  readonly loader: EvidenceFileLoader;
  readonly outcome: { readonly file: EvidenceFileContent } | { readonly message: string };
};

const formatNumber = new Intl.NumberFormat('en-US');

function SelectedEvidenceInspector({
  citation,
  loadFile,
  onClose,
}: EvidenceInspectorProps & { readonly citation: EvidenceCitation }) {
  const { id, filePath, line, weight, observedAt, note, excerpt } = citation;
  const headingId = useId();
  const contentsId = useId();
  const paneRef = useRef<HTMLDivElement>(null);
  const citedLineRef = useRef<HTMLLIElement>(null);
  const [result, setResult] = useState<FileResult | null>(null);

  useEffect(() => {
    let active = true;

    async function readFile() {
      let outcome: FileResult['outcome'];
      try {
        const file = await loadFile(filePath);
        outcome = file == null || file.path !== filePath || typeof file.content !== 'string'
          ? { message: 'This evidence file is unavailable.' }
          : { file };
      } catch {
        outcome = { message: 'Could not load the evidence file.' };
      }

      if (active) setResult({ loader: loadFile, outcome });
    }

    void readFile();
    return () => { active = false; };
  }, [filePath, loadFile]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const outcome = result?.loader === loadFile ? result.outcome : null;
  const file = outcome !== null && 'file' in outcome ? outcome.file : null;
  const lines = file?.content ? file.content.split(/\r?\n/) : [];

  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (pane === null) return;

    const target = citedLineRef.current;
    pane.scrollTop = target === null
      ? 0
      : Math.max(0, target.offsetTop - (pane.clientHeight - target.offsetHeight) / 2);
    pane.scrollLeft = 0;
  }, [file, id, line]);

  let status = '';
  if (outcome === null) {
    status = 'Loading evidence file…';
  } else if ('message' in outcome) {
    status = outcome.message;
  } else if (lines.length === 0) {
    status = 'This evidence file is empty.';
  } else if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    status = `Line ${line} is unavailable in this file.`;
  }
  const citedText = line >= 1 && line <= lines.length ? lines[line - 1]?.trim() ?? '' : '';
  if (status === '' && !citationMatchesFileLine(citedText, excerpt)) {
    status = 'The fetched file line does not match the captured citation excerpt; treat this citation as stale or overwritten.';
  }

  return (
    <section className="evidence-inspector" aria-labelledby={headingId}>
      <header className="evidence-inspector__header">
        <h2 id={headingId} className="evidence-inspector__title">Evidence inspector</h2>
        <button className="evidence-inspector__close" type="button" onClick={onClose} aria-label="Close evidence inspector">
          Close
        </button>
      </header>
      <code className="evidence-inspector__path">{filePath}</code>

      <dl className="evidence-inspector__metadata">
        <div>
          <dt>Kind</dt>
          <dd>{file?.kind ?? '—'}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{file === null ? '—' : `${formatNumber.format(file.bytes)} B`}</dd>
        </div>
        <div>
          <dt>Cited line</dt>
          <dd className="evidence-inspector__cited-line">{formatNumber.format(line)}</dd>
        </div>
        <div>
          <dt>Citation weight</dt>
          <dd>{weight}</dd>
        </div>
        {observedAt !== undefined ? (
          <div>
            <dt>Observed at</dt>
            <dd><time dateTime={observedAt}>{observedAt}</time></dd>
          </div>
        ) : null}
      </dl>

      <div className="evidence-inspector__citation">
        <p className="evidence-inspector__note">{note}</p>
        <h3 className="evidence-inspector__label">Citation excerpt</h3>
        <code className="evidence-inspector__excerpt">{excerpt}</code>
      </div>

      <div className="evidence-inspector__source">
        <h3 id={contentsId} className="evidence-inspector__label">File contents</h3>
        <p className="evidence-inspector__status" role="status">{status}</p>
        {lines.length > 0 ? (
          <div
            ref={paneRef}
            className="evidence-inspector__pane"
            role="region"
            aria-labelledby={contentsId}
            tabIndex={0}
          >
            <ol className="evidence-inspector__lines" role="list">
              {lines.map((text, index) => {
                const number = index + 1;
                const cited = number === line;
                return (
                  <li
                    key={number}
                    ref={cited ? citedLineRef : undefined}
                    className="evidence-inspector__line"
                    aria-current={cited ? 'location' : undefined}
                  >
                    <span className="evidence-inspector__line-number">{number}</span>
                    <code>{text}</code>
                  </li>
                );
              })}
            </ol>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function EvidenceInspector({ citation, loadFile, onClose }: EvidenceInspectorProps) {
  if (citation === null) return null;

  return <SelectedEvidenceInspector key={citation.id} citation={citation} loadFile={loadFile} onClose={onClose} />;
}
