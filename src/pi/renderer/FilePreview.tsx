import { fileViewport, scrollToRange } from './reveal-search';
import { Icon } from '../../renderer/Icons';
import { CodeSelection, type CodeSource } from './CodeSelection';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { FileSpot } from './ProjectMatches';
import { WorkPdfDialog } from './PdfReader';
import { ResultsTable } from './ResultsTable';
import { sourceRows } from '../delivery-source-rows';
import { Markdown } from '../../renderer/ui';
import type { DesktopPreferences } from '../preferences';
import './file-preview.css';

export const BrowserLinkContext = createContext<
  ((sessionId: string, url: string) => Promise<void>) | undefined
>(undefined);

// A large source normally renders in one text node. Split only the requested
// line out of it so navigation does not need thousands of additional nodes.
function largeSource(text: string, line?: number) {
  if (!line || line < 1 || !Number.isSafeInteger(line)) return text;
  const breaks = /\r\n?|\n/g;
  for (let i = 1; i < line; i++) if (!breaks.exec(text)) return text;
  const start = breaks.lastIndex;
  if (start === text.length) return text;
  const end = breaks.exec(text) ? breaks.lastIndex : text.length;
  return <>{text.slice(0, start)}<span className="pi-code-line" data-n={line}>{text.slice(start, end)}</span>{text.slice(end)}</>;
}

// The caller supplies exactly one frozen version. Copy never reopens a newer disk file.
export function FilePreview({
  sessionId,
  path,
  text,
  prefs,
  className,
  memory,
  location,
  reveal,
  treeButton,
  onMemoryChange,
  spot,
  issueLine,
  version,
  staleMatch,
  codeSource,
}: {
  codeSource?: CodeSource;
  spot?: FileSpot;
  issueLine?: number;
  version?: string;
  staleMatch?: boolean;
  location?: ReactNode;
  reveal?: () => void;
  treeButton?: ReactNode;
  sessionId: string;
  path: string;
  text: string;
  prefs: DesktopPreferences;
  className?: string;
  memory?: { source?: boolean };
  onMemoryChange?: () => void;
}) {
  const followLink = useContext(BrowserLinkContext);
  const [source, setMode] = useState(spot || issueLine ? true : (memory?.source ?? !prefs.markdownPreview));
  const raw = useRef<HTMLPreElement>(null);
  const fileKey = JSON.stringify([sessionId, path, version]);
  useLayoutEffect(() => {
    if (spot || issueLine) setMode(true);
  }, [spot, issueLine]);
  useLayoutEffect(() => {
    const pre = raw.current;
    if (!pre || !spot) return;
    let offset = spot.column - 1;
    const breaks = /\r\n?|\n/g;
    for (let n = 1; n < spot.line; n++) {
      if (!breaks.exec(text)) return;
      offset = breaks.lastIndex + spot.column - 1;
    }
    // Workbench lines may be individual spans or a single large text node.
    const nodes = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    let node = nodes.nextNode() as Text | null;
    while (node && offset >= node.length) {
      offset -= node.length;
      node = nodes.nextNode() as Text | null;
    }
    if (!node || offset + spot.length > node.length) return;
    const match = document.createRange();
    match.setStart(node, offset);
    match.setEnd(node, offset + spot.length);
    if (match.toString() !== spot.text.slice(spot.start, spot.start + spot.length)) return;
    CSS.highlights.set('pi-project-current', new Highlight(match));
    const frame = requestAnimationFrame(() => scrollToRange(fileViewport(pre), match));
    return () => {
      cancelAnimationFrame(frame);
      CSS.highlights.delete('pi-project-current');
    };
  }, [spot, source, text]);
  function setSource(value: boolean) {
    if (memory) memory.source = value;
    setMode(value);
    onMemoryChange?.();
  }
  const [locationHint, setLocationHint] = useState('');
  useLayoutEffect(() => {
    if (!issueLine || spot || !source || !Number.isSafeInteger(issueLine) || !raw.current) {
      setLocationHint('');
      return;
    }
    const mark = raw.current.querySelector<HTMLElement>(`.pi-code-line[data-n="${issueLine}"]`);
    setLocationHint(mark ? `已定位到第 ${issueLine} 行 · ${version ? '本次编辑快照' : '当前磁盘内容'}` : `当前文件无法定位第 ${issueLine} 行`);
    if (!mark) return;
    mark.classList.add('work-issue-line');
    const frame = requestAnimationFrame(() => mark.scrollIntoView({ block: 'center' }));
    return () => {
      cancelAnimationFrame(frame);
      mark.classList.remove('work-issue-line');
    };
  }, [text, issueLine, source, spot, version]);
  const [notice, tell] = useState('');
  const csv = useMemo(() => /\.(csv|tsv)$/i.test(path) ? sourceRows(path, text) : undefined, [path, text]);
  const rich = /\.(?:md|markdown|mdown)$/i.test(path) && text.length <= 180000;
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => tell(''), 2300);
      return () => clearTimeout(timer);
    }
  }, [notice]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      tell('已复制');
    } catch {
      tell('复制失败，可手动选取');
    }
  }
  const [openPdf, setOpenPdf] = useState(false);
  if (version && /\.pdf$/iu.test(path)) return <div className="file-reading-tools">
    {location}
    <button type="button" onClick={() => setOpenPdf(true)}><Icon name="eye" size={16} /> 阅读这版 PDF</button>
    {treeButton}
    {openPdf && <WorkPdfDialog sessionId={sessionId} path={path} version={version} close={() => setOpenPdf(false)} />}
  </div>;
  return (
    <>
      <div className="file-reading-tools">
        {location}
        <span className="file-preview-status" role="status">{notice}</span>
        {(rich || csv?.complete) && (
          <div role="group" aria-label="阅读方式">
            <button title="预览" aria-label="预览" aria-pressed={!source} onClick={() => setSource(false)}>
              <Icon name="eye" size={17} />
            </button>
            <button title="源码" aria-label="源码" aria-pressed={source} onClick={() => setSource(true)}>
              <Icon name="source" size={17} />
            </button>
          </div>
        )}
        <button aria-label="复制全文" onClick={() => void copy()} title="复制当前版本的原文">
          <Icon name="copy" size={17} />
        </button>
        {reveal && (
          <button
            className="pwb-reveal"
            title="在 Finder 中显示当前磁盘文件"
            aria-label="在 Finder 中显示当前磁盘文件"
            onClick={reveal}
          >
            <Icon name="folder" size={16} /> Finder
          </button>
        )}
        {treeButton}
      </div>
      {locationHint && source && !spot && <span role="status" className="work-issue-hint">{locationHint}</span>}
      {staleMatch && (
        <span className="pi-search-stale" role="status">
          文件已更新，显示当前内容。请刷新搜索结果后重新定位。
        </span>
      )}
      {csv && !csv.complete && <small role="status">{csv.reason} 已切换至原文。</small>}
      {csv?.complete && !source ? (
        <div data-read-file={fileKey} className="rt-file">
          <ResultsTable key={fileKey} name={path} rows={csv.rows} />
        </div>
      ) : rich && !source ? (
        <div data-read-file={fileKey} className={'file-reading ' + (className ?? '')}>
          {text ? (
            <Markdown
              text={text}
              onOpenUrl={(url) =>
                void (followLink ? followLink(sessionId, url) : window.friendPi.open(sessionId, url)).catch(
                  () => tell('无法打开这个链接'),
                )
              }
            />
          ) : (
            '文件为空'
          )}
        </div>
      ) : (
        <>
          <pre
            data-read-file={fileKey}
            ref={raw}
            className={'file-source ' + (className ?? '')}
            data-wrap={prefs.wrapFiles}
          >
            {text && text.length < 180000 && text.split(/\r\n?|\n/, 2001).length <= 2000
              ? text.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g)?.map((line, i) => (
                  <span className="pi-code-line" key={i} data-n={i + 1}>
                    {line}
                  </span>
                ))
              : text ? largeSource(text, issueLine) : '文件为空'}
          </pre>
          {codeSource && codeSource.owner === sessionId && !version && text &&
            <CodeSelection key={fileKey + codeSource.revision} source={codeSource} path={path}
              raw={raw} text={text} error={tell} />}
        </>
      )}
    </>
  );
}
