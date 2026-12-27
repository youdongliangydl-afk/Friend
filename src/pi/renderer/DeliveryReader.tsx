import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import { parseMarkdownBlocks } from '../../renderer/markdown-blocks';
import { splitMarkdownFences } from '../../renderer/markdown-code';
import type { DeliveryRef } from '../delivery-view-contract';
import type { Message } from '../shared';
import type { ReceiptCard, TaskFile } from './assistant-desk';
import { LinkedNumbers } from './DeliveryNumbers';
import { deliveryFigure, figureEntry, bodyTarget, hasSavedSources, resolveReceipt, summaryRef, type Body, type ReaderEntry } from './delivery-reader';
import { DeliveryPane } from './DeliveryPane';

type Reports = ReadonlyMap<string, ReceiptCard[]>;
type Reader = {
  reports: Reports;
  active?: ReaderEntry;
  open: (entry: ReaderEntry, trigger: HTMLElement) => void;
};

const Reading = createContext<Reader | undefined>(undefined);

/** One reader per main chat, outside its scrolling message list. Dropping a receipt also drops its reader. */
export function DeliveryReader({ reports, readOnly, children }: {
  reports?: Reports; readOnly: boolean; children: ReactNode;
}) {
  const [active, setActive] = useState<ReaderEntry>();
  // Opening a receipt determines its authority. Navigating within that already-bound
  // receipt changes only the highlight in the message list.
  const [preview, setPreview] = useState<ReaderEntry['file']>();
  const sequence = useRef(0);
  const origin = useRef<HTMLElement>(null);
  const receipt = active && resolveReceipt(active, reports);
  useLayoutEffect(() => {
    if (active && !receipt) setActive(undefined);
  }, [active, receipt]);
  const reader = reports ? {
    reports,
    active: active && { ...active, file: preview },
    open(entry: ReaderEntry, trigger: HTMLElement) {
      if (!resolveReceipt(entry, reports)) return;
      origin.current = trigger;
      sequence.current++;
      setPreview(entry.file);
      setActive(entry);
    },
  } : undefined;
  return (
    <Reading.Provider value={reader}>
      {children}
      {active && receipt && (
        <DeliveryPane key={sequence.current} onPreview={setPreview} entry={active} card={receipt} readOnly={readOnly}
          close={() => {
            setActive(undefined);
            requestAnimationFrame(() => origin.current?.focus({ preventScroll: true }));
          }} />
      )}
    </Reading.Provider>
  );
}

export function DeliveryFigure({ message, children }: { message: Message; children: ReactNode }) {
  const reader = useContext(Reading);
  const entry = reader && figureEntry(message, reader.reports.get(message.id));
  if (!entry) return children;
  return <Figure key={JSON.stringify(entry)} entry={entry} reader={reader}>{children}</Figure>;
}

function Figure({ entry, reader, children }: {
  entry: NonNullable<ReturnType<typeof figureEntry>>; reader: Reader; children: ReactNode;
}) {
  const { reportId, taskId, runId, file: { version, path } } = entry;
  const anchor = useRef<HTMLDivElement>(null);
  const [figure, setFigure] = useState<ReturnType<typeof deliveryFigure>>();
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      window.friendPi.deliveryView({ reportId, taskId, runId }).then(view => {
        if (!live || view.limitation || anchor.current?.contains(document.activeElement)) return;
        const selection = document.getSelection();
        if (selection && !selection.isCollapsed && anchor.current?.contains(selection.anchorNode)) return;
        setFigure(deliveryFigure(view, { version, path }));
      }).catch(() => { /* Original message and manual inspection remain available. */ });
    });
    if (anchor.current) observer.observe(anchor.current);
    return () => { live = false; observer.disconnect(); };
  }, [reportId, taskId, runId, version, path]);

  return (
    <div ref={anchor} className="pa-figure">
      {figure && <button type="button" title={path + ' · 查看来源与核对明细'}
        onClick={event => reader.open({ ...entry, number: figure.value }, event.currentTarget)}>
        <strong>{figure.value}</strong>
        <span>{path} · 交付值
          {figure.formula && <small title={figure.formula}>{figure.terms ?? figure.formula}</small>}
        </span>
        <span><Icon name="eye" size={15}/> 核对明细</span>
      </button>}
      {figure?.formula ? <>
        <p>原表合计相同，未逐行核对。</p>
        <details className="pa-original">
          <summary>查看完整汇报</summary>
          {children}
        </details>
      </> : children}
    </div>
  );
}

export function DeliveryPreviewButton({ reportId, card, file }: {
  reportId?: string; card: ReceiptCard; file: TaskFile;
}) {
  const reader = useContext(Reading);
  const { version, path } = file;
  const { runId, task, status } = card;
  if (!reader || !reportId || status !== 'done' || !runId || !version || file.snapshotAvailable === false ||
    !card.files.some(saved => saved.version === version && saved.path === path)) return null;
  const open = reader.active?.reportId === reportId && reader.active.taskId === task.id &&
    reader.active.file?.version === version && reader.active.file.path === path;
  return (
    <button type="button" className="fr-preview-button" aria-label={'对照预览 ' + path}
      data-delivery-preview data-file-version={version} aria-expanded={open}
      onClick={e => reader.open({ reportId, taskId: task.id, runId, file: { path, version } }, e.currentTarget)}>
      <Icon name="eye" size={15} />{open ? '预览中' : '对照预览'}
    </button>
  );
}

function ReceiptNumbers({ text, entry }: { text: string; entry: DeliveryRef }) {
  const reader = useContext(Reading);
  if (!reader) return text;
  return <LinkedNumbers text={text} inspect={(number, trigger) => reader.open({ ...entry, number }, trigger)} />;
}

/** Preserve existing task mentions and Markdown links. Never map a number to an arbitrary worker. */
export function deliveryNumbers(message: Message, cards: ReceiptCard[] | undefined, rendered: ReactNode): ReactNode {
  if (!message.personalDelivery) return rendered;
  if (Array.isArray(rendered)) return rendered.map(piece =>
    typeof piece === 'string' ? deliveryNumbers(message, cards, piece) : piece);
  if (typeof rendered !== 'string' || !/[0-9０-９]/.test(rendered)) return rendered;
  const entry = summaryRef(message, cards);
  return entry ? deliveryNumbersForBody(rendered, entry) : rendered;
}

function deliveryNumbersForBody(part: string, entry: DeliveryRef) {
  return /[0-9０-９]/.test(part) ? <ReceiptNumbers key={part} entry={entry} text={part} /> : part;
}

function readSelection(node: HTMLElement, body: Body) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1 || node.textContent !== body.text) return;
  const range = selection.getRangeAt(0);
  if (!node.contains(range.commonAncestorContainer)) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(node);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return bodyTarget(body, start, start + range.toString().length);
}

/** Formatting is optional. Never activate links, run diagrams, or map a rendered
 * selection to the saved text by guessing which delimiters were removed. */
function canFormatBody(text: string) {
  if (!/[|`*#]/.test(text) || /^\s*~~~/m.test(text) || splitMarkdownFences(text).some(block => block.kind === 'code')) return false;
  const blocks = parseMarkdownBlocks(text);
  if (blocks.some(block => block.kind === 'table' && (block.header.length !== block.alignment.length ||
      block.rows.some(row => row.length !== block.header.length)))) return false;
  return blocks.some(block => block.kind === 'table' || block.kind === 'heading') ||
    /\*\*[^*\n]+\*\*|`[^`\n]+`/.test(text);
}

function PublishedBody({ body, title, entry, repeated }: {
  body: Body; title: string; entry: DeliveryRef; repeated: boolean;
}) {
  const reader = useContext(Reading);
  const [selection, select] = useState<ReaderEntry['selection']>();
  const [copy, setCopy] = useState<'working' | 'done' | 'failed'>();
  const [expanded, expand] = useState(!repeated);
  const canFormat = useMemo(() => canFormatBody(body.text), [body.text]);
  const [raw, setRaw] = useState(false);
  const formatted = canFormat && !raw;
  const root = useRef<HTMLElement>(null);
  const timer = useRef<number>(undefined);
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);
  async function copyBody() {
    setCopy('working');
    window.clearTimeout(timer.current);
    try {
      const fresh = (await window.friendPi.deliveryView(entry)).body;
      if (!root.current || !fresh || fresh.version !== body.version || fresh.text !== body.text) throw Error();
      await navigator.clipboard.writeText(fresh.text);
      setCopy('done');
      timer.current = window.setTimeout(() => setCopy(undefined), 2400);
    } catch {
      setCopy('failed');
    }
  }
  if (!reader) return null;
  return (
    <section className="fr-body" data-delivery-body={body.version} ref={root} aria-label={title}>
      <header>
        <button type="button" aria-expanded={expanded} onClick={() => { expand(!expanded); select(undefined); }}>
          <Icon name="rounds" size={16} /> <strong>{title}</strong>
          <span>{expanded ? '收起' : '展开'}</span>
        </button>
        {canFormat && expanded && (
          <div className="fr-format" role="group" aria-label="正文显示方式">
            <button type="button" data-body-format="formatted" aria-pressed={formatted}
              onClick={() => { setRaw(false); select(undefined); }}>排版</button>
            <button type="button" data-body-format="raw" aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
          </div>
        )}
        <button type="button" data-copy-body onClick={() => void copyBody()} disabled={copy === 'working'}>
          <Icon name={copy === 'done' ? 'check' : 'copy'} size={15} />
          <span aria-live="polite">{copy === 'done' ? '已复制' : copy === 'working' ? '正在核对版本…' : '复制正文'}</span>
        </button>
      </header>
      {expanded && (formatted ? (
        <div className="fr-formatted" tabIndex={0}>
          <Markdown text={body.text} renderText={part => deliveryNumbersForBody(part, entry)} />
        </div>
      ) : (
        <pre tabIndex={0} onMouseUp={e => select(readSelection(e.currentTarget, body))}
          onKeyUp={e => select(readSelection(e.currentTarget, body))}>
          <ReceiptNumbers text={body.text} entry={entry} />
        </pre>
      ))}
      <footer>
        <span>{selection ? '已选中 ' + Array.from(selection.text).length + ' 个字符' :
          formatted ? '按原文复制与修改' : '交付原文'}</span>
        <button type="button" data-preview-body onClick={e => reader.open({
          ...entry, bodyVersion: body.version, selection,
        }, e.currentTarget)}>
          <Icon name="compose" size={15} />{selection ? '修改选段' : '预览与指定修改'}
        </button>
      </footer>
      {copy === 'failed' && <p role="alert">复制失败。请确认仍有权查看本版正文，并检查剪贴板访问权限。</p>}
    </section>
  );
}

export function DeliveryBodies({ message, cards }: { message: Message; cards: ReceiptCard[] }) {
  const reader = useContext(Reading);
  const report = message.personalDelivery;
  if (!reader || !report || report.id !== message.id) return null;
  return report.items.map(item => {
    const card = cards.find(card =>
      card.task.id === item.taskId && card.runId === item.runId && card.status === 'done');
    if (!card) return null;
    const body = item.body;
    const entry = { reportId: report.id, taskId: item.taskId, runId: item.runId };
    if (!body?.version || !body.text) {
      if (!hasSavedSources(item) || card.files.some(f => f.version && f.snapshotAvailable !== false)) return null;
      return <button type="button" key={item.taskId} data-preview-sources className="fr-source-button"
        onClick={e => reader.open(entry, e.currentTarget)}>
        <Icon name="eye" size={15} />查看来源{report.items.length > 1 && ' · ' + item.title}
      </button>;
    }
    return <PublishedBody key={JSON.stringify([item.taskId, item.runId, body.version])}
      title={report.items.length > 1 ? item.title + ' · 正文' : '交付正文'}
      body={body} entry={entry}
      repeated={body.text.trim() === item.summary.trim()} />;
  });
}
