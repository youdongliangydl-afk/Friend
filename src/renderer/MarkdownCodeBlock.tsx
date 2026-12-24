import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons';
import { MermaidBlock, isMermaidFence } from './MermaidBlock';
import { highlightMarkdownCode, markdownCodeLanguage, type MarkdownFence } from './markdown-code';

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

export function MarkdownCodeBlock({ source, language, closed }: Omit<MarkdownFence, 'kind'>) {
  const format = isMermaidFence(language, true) ? { label: 'Mermaid' } : markdownCodeLanguage(language);
  const mermaid = isMermaidFence(language, closed);
  const tokens = useMemo(() => highlightMarkdownCode(source, format.filename, closed), [source, format.filename, closed]);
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

  const code = <pre><code>{tokens.map(({ text, className }, index) => className
    ? <span key={index} className={className}>{text}</span>
    : <Fragment key={index}>{text}</Fragment>)}</code></pre>;

  return <figure className={'markdown-code-block' + (mermaid ? ' markdown-mermaid-block' : '')}
    aria-label={(mermaid ? '图表 · ' : '代码块 · ') + format.label}>
    <figcaption className="markdown-code-caption" data-code-language={format.label}>
      <button type="button" className="markdown-code-copy" disabled={!source} data-copy-label={labels[feedback].text}
        aria-label={labels[feedback].label} title={labels[feedback].label} onClick={() => void copy()}>
        {feedback === 'done' ? <Icon name="check" size={13} /> :
          <svg className="ui-icon" aria-hidden="true" focusable="false" width="13" height="13" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 4H6a2 2 0 0 0-2 2v10" />
          </svg>}
      </button>
    </figcaption>
    {mermaid ? <MermaidBlock source={source} fallback={code} /> : code}
  </figure>;
}
