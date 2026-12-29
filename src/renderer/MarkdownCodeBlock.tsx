import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons';
import { MermaidBlock, isMermaidFence } from './MermaidBlock';
import { codeTokenLines, highlightMarkdownCode, markdownCodeLanguage, type MarkdownCodeToken, type MarkdownFence } from './markdown-code';
import type { CodeLocation } from './markdown-location';

function copyWithSelection(source: string) {
  const origin = document.activeElement;
  const selection = document.getSelection();
  const previous = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
  const buffer = document.createElement('textarea');
  buffer.className = 'markdown-code-clipboard';
  buffer.setAttribute('aria-hidden', 'true');
  buffer.tabIndex = -1;
  buffer.value = source;
  document.body.append(buffer);
  try {
    buffer.focus({ preventScroll: true });
    buffer.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    buffer.remove();
    if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    if (selection && previous?.startContainer.isConnected && previous.endContainer.isConnected) {
      selection.removeAllRanges();
      selection.addRange(previous);
    }
  }
}

async function copyCode(source: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(source);
      return true;
    }
  } catch { /* Use the built-in copy command when clipboard access is unavailable. */ }
  return copyWithSelection(source);
}

const labels = {
  ready: { text: '复制', label: '复制代码' },
  done: { text: '已复制', label: '已复制代码' },
  failed: { text: '复制失败', label: '复制失败，请选择代码后复制' },
} as const;

function renderTokens(tokens: MarkdownCodeToken[]) {
  return tokens.map(({ text, className }, index) => className
    ? <span key={index} className={className}>{text}</span>
    : <Fragment key={index}>{text}</Fragment>);
}

export function MarkdownCodeBlock({
  source, language, closed, numbered, location, onOpenLine,
}: Omit<MarkdownFence, 'kind'> & {
  numbered?: boolean;
  location?: CodeLocation;
  onOpenLine?: (path: string, line: number) => void;
}) {
  const format = isMermaidFence(language, true) ? { label: 'Mermaid' } : markdownCodeLanguage(language);
  const mermaid = isMermaidFence(language, closed);
  const tokens = useMemo(() => highlightMarkdownCode(source, format.filename, closed), [source, format.filename, closed]);
  const rows = useMemo(() => numbered && !mermaid && closed && source.length <= 256 * 1024
    ? codeTokenLines(tokens) : undefined, [numbered, mermaid, closed, source, tokens]);
  const origin = rows && location && (!location.last || location.last - location.first + 1 === rows.length)
    ? location : undefined;
  const first = origin?.first ?? 1;
  const last = first + (rows?.length ?? 1) - 1;
  const focus = origin?.focus && origin.focus <= last ? origin.focus : first;
  const range = '第 ' + first + (first === last ? '' : '–' + last) + ' 行';
  const locate = origin && onOpenLine ? (line: number) => onOpenLine(origin.path, line) : undefined;
  const viewport = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const pre = viewport.current;
    const active = pre?.querySelector<HTMLElement>('[data-current]');
    if (pre && active) pre.scrollTop = active.offsetTop - (pre.clientHeight - active.offsetHeight) / 2;
  }, [focus, first, rows]);
  const [feedback, setFeedback] = useState<keyof typeof labels>('ready');
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    setFeedback('ready');
    return () => {
      attempt.current++;
      clearTimeout(timer.current);
    };
  }, [source]);

  async function copy() {
    const request = ++attempt.current;
    clearTimeout(timer.current);
    const copied = await copyCode(source);
    if (request !== attempt.current) return;
    setFeedback(copied ? 'done' : 'failed');
    timer.current = setTimeout(() => setFeedback('ready'), 2200);
  }

  const code = rows ? (
    <pre ref={viewport} className="pi-snippet"><code>{rows.map((row, index) => {
      const line = first + index;
      const label = '定位原文件第 ' + line + ' 行';
      return <span key={index} className="pi-snippet-row" data-current={origin && focus === line || undefined}>
        {locate ? <button type="button" className="pi-snippet-gutter" data-line={line}
          title={label} aria-label={label} tabIndex={line === focus ? 0 : -1}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            const next = line + (event.key === 'ArrowDown' ? 1 : -1);
            const button = viewport.current?.querySelector<HTMLButtonElement>(`button[data-line="${next}"]`);
            if (!button) return;
            event.preventDefault();
            button.focus();
          }}
          onClick={() => locate(line)} />
          : <span aria-hidden="true" className="pi-snippet-gutter" data-line={line} />}
        {renderTokens(row)}
      </span>;
    })}</code></pre>
  ) : <pre><code>{renderTokens(tokens)}</code></pre>;
  const copyLabel = rows && feedback === 'ready' ? '复制' + range : labels[feedback].label;
  return <figure className={'markdown-code-block' + (mermaid ? ' markdown-mermaid-block' : '')}
    aria-label={(mermaid ? '图表 · ' : '代码块 · ') + format.label}>
    <figcaption className="markdown-code-caption" data-code-language={format.label}>
      {rows && <span className="pi-snippet-file" title={origin?.path}>{origin?.path ?? '代码片段'}</span>}
      {rows && <span className="pi-snippet-range">{range}</span>}
      <button type="button" className="markdown-code-copy" disabled={!source} data-copy-label={rows && feedback === 'ready' ? copyLabel : labels[feedback].text}
        aria-label={copyLabel} title={copyLabel} onClick={() => void copy()}>
        {feedback === 'done' ? <Icon name="check" size={13} /> :
          <svg className="ui-icon" aria-hidden="true" focusable="false" width="13" height="13" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 4H6a2 2 0 0 0-2 2v10" />
          </svg>}
      </button>
    </figcaption>
    {mermaid ? <MermaidBlock source={source} fallback={code} /> : code}
    {locate && <button type="button" className="pi-snippet-origin" onClick={() => locate(focus)}>
      <Icon name="source" size={14} />定位至第 {focus} 行
    </button>}
  </figure>;
}
