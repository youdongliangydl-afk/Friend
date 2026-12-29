import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { WorkPdfDialog } from './PdfReader';
import { PDF_VERIFICATION_MAX_PAGES } from '../verification-receipt';
import { ResultsTable } from './ResultsTable';
import { Icon } from '../../renderer/Icons';
import type { DocumentBlock, DocumentPreviewResult } from '../shared';
import './document-preview.css';

function errorText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
}

function countMatches(text: string, needle: string): number {
  if (!needle) return 0;
  const lower = text.toLowerCase();
  let count = 0;
  let from = 0;
  while ((from = lower.indexOf(needle, from)) >= 0) {
    count++;
    from += needle.length;
  }
  return count;
}

function highlight(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: ReactNode[] = [];
  let start = 0;
  let at = 0;
  let key = 0;
  while ((at = lower.indexOf(needle, start)) >= 0) {
    if (at > start) parts.push(text.slice(start, at));
    parts.push(<mark key={key++}>{text.slice(at, at + query.length)}</mark>);
    start = at + query.length;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

function Blocks({ blocks, query, sheet, partial }: { blocks: DocumentBlock[]; query: string; sheet?: string; partial?: boolean }) {
  if (!blocks.length) return <p className="dp-empty">此段没有可提取的文字。</p>;
  return (
    <>
      {blocks.map((block, index) =>
        block.kind === 'paragraph' ? (
          <p className="dp-paragraph" key={index}>
            {highlight(block.text, query)}
          </p>
        ) : sheet ? (
          <ResultsTable name={sheet} key={index} partial={partial}
            rows={block.rows.map((cells, i) => ({cells, row: i + 1}))} render={cell => highlight(cell, query)} />
        ) : (
          <div className="dp-table-wrap" key={index}>
            <table className="dp-table">
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>{cell ? highlight(cell, query) : '\u00a0'}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ),
      )}
    </>
  );
}

// Binary documents stay on their own IPC path; FilePreview remains for text files and frozen versions.
export function DocumentPreview({
  sessionId,
  path,
  location,
  treeButton,
}: {
  sessionId: string;
  path: string;
  location?: ReactNode;
  treeButton?: ReactNode;
}) {
  const [result, setResult] = useState<DocumentPreviewResult>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [section, setSection] = useState(0);
  const [query, setQuery] = useState('');
  const [jumpedFor, setJumpedFor] = useState('');
  const [openPdf, setOpenPdf] = useState(false);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let live = true;
    setLoading(true);
    setOpenPdf(false);
    setError('');
    setActionError('');
    setResult(undefined);
    setSection(0);
    setQuery('');
    setJumpedFor('');
    window.friendPi
      .documentPreview(sessionId, path)
      .then((next) => {
        if (live) setResult(next);
      })
      .catch((reason) => {
        if (live) setError(errorText(reason));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [sessionId, path]);

  const needle = query.trim().toLowerCase();
  const perSection = useMemo(() => {
    if (!result || !needle) return [] as number[];
    return result.sections.map((item) =>
      item.blocks.reduce((total, block) => {
        if (block.kind === 'paragraph') return total + countMatches(block.text, needle);
        return (
          total +
          block.rows.reduce(
            (rowTotal, row) =>
              rowTotal + row.reduce((cellTotal, cell) => cellTotal + countMatches(cell, needle), 0),
            0,
          )
        );
      }, 0),
    );
  }, [result, needle]);
  const totalMatches = perSection.reduce((total, count) => total + count, 0);
  const current = result?.sections[section];

  useEffect(() => {
    if (!needle) {
      setJumpedFor('');
      return;
    }
    if (!result || jumpedFor === needle) return;
    setJumpedFor(needle);
    const first = perSection.findIndex((count) => count > 0);
    if (first >= 0) setSection(first);
  }, [result, needle, perSection, jumpedFor]);

  useEffect(() => {
    if (result && section >= result.sections.length) setSection(0);
  }, [result, section]);

  async function openSystem() {
    setActionError('');
    try {
      await window.friendPi.open(sessionId, path);
    } catch (reason) {
      setActionError(errorText(reason));
    }
  }

  const name = result?.name ?? path.replace(/\\/g, '/').split('/').pop() ?? path;
  return (
    <div className="dp-root" data-document-preview={path}>
      <div className="file-reading-tools dp-tools">
        {location}
        <span className="dp-tools-spacer" />
        {/\.pdf$/iu.test(path) && !loading && <button type="button" onClick={() => {
          if (section >= PDF_VERIFICATION_MAX_PAGES) {
            setActionError('仅支持在前 ' + PDF_VERIFICATION_MAX_PAGES + ' 页查看原页，当前页仍可阅读提取文字。');
            return;
          }
          setActionError('');
          setOpenPdf(true);
        }}>
          <Icon name="eye" size={16} /> 阅读原页
        </button>}
        {openPdf && <WorkPdfDialog key={path} sessionId={sessionId} path={path} hash={result?.hash}
          initial={section > 0 ? section + 1 : undefined} close={() => setOpenPdf(false)} />}
        {result && (
          <input
            className="dp-search"
            type="search"
            aria-label="搜索文档正文"
            placeholder="搜索正文"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        <button
          type="button"
          className="dp-open"
          title="在系统中显示此文件"
          aria-label="在系统中显示此文件"
          onClick={() => void openSystem()}
        >
          <Icon name="folder" size={16} /> 在系统中显示
        </button>
        {treeButton}
      </div>
      {actionError && (
        <div className="dp-error" role="alert">
          {actionError}
        </div>
      )}
      {loading ? (
        <p className="dp-status" role="status">
          正在读取 {name}…
        </p>
      ) : error ? (
        <div className="dp-error" role="alert">
          <strong>{name}</strong>
          <span>{error}</span>
        </div>
      ) : result ? (
        <>
          <div className="dp-head">
            <strong className="dp-name">{result.name}</strong>
            <span className="dp-kind">{result.label}</span>
            <small className="dp-summary">{result.summary}</small>
          </div>
          <div className="dp-notice" role="note">
            {result.notice}
          </div>
          {result.truncated && (
            <div className="dp-truncated" role="status">
              内容较长，已截断，仅显示前面部分正文。
            </div>
          )}
          <nav className="dp-sections" aria-label="文档分段">
            {result.sections.map((item, index) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={index === section}
                className={index === section ? 'dp-section-tab dp-active' : 'dp-section-tab'}
                onClick={() => {setSection(index); setActionError('');}}
              >
                {item.title}
                {needle && perSection[index] > 0 && <small>{perSection[index]}</small>}
              </button>
            ))}
          </nav>
          {needle && (
            <div className="dp-search-status" role="status">
              {totalMatches ? `找到 ${totalMatches} 处匹配` : '当前文档中没有匹配的文字'}
            </div>
          )}
          {current && (
            <section className="dp-section" data-document-section={current.id} aria-label={current.title}>
              <h4>{current.title}</h4>
              <Blocks key={current.id} blocks={current.blocks} query={needle}
                sheet={result.kind === 'xlsx' ? current.title : undefined} partial={result.truncated} />
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
