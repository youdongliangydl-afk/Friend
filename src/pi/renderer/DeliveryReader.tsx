import { createContext, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import { parseMarkdownBlocks } from '../../renderer/markdown-blocks';
import { splitMarkdownFences } from '../../renderer/markdown-code';
import type { DeliveryRef } from '../delivery-view-contract';
import { safeReadTargetPath, type Message, type Task } from '../shared';
import type { ReceiptCard, TaskFile } from './assistant-desk';
import { LinkedNumbers } from './DeliveryNumbers';
import {
  deliveryFigure, deliveryVersionLabel, figureEntry, bodyTarget, hasSavedSources, reportFileEntry, resolveReceipt,
  summaryRef, type Body, type ReaderEntry, type Reports,
} from './delivery-reader';
import { DeliveryPane } from './DeliveryPane';
import { PersonalReceiptContext, ReportSources } from './PersonalDeliveryReceipt';
import type { PersonalDeliveryReport } from '../personal-delivery';
import { voiceDocument } from './voice-navigation';
import type { VoiceNavigation, VoiceReference } from '../personal-voice-contract';
import { verificationLinks } from './verification-evidence';

export type DeliveryReaderHandle = {
  voiceNavigate:(target:VoiceNavigation,reference:VoiceReference,valid:()=>boolean)=>Promise<'opened'|'invalid'|'ambiguous'|'missing'>;
  onFile: (task: Task, file: TaskFile, reportId?: string) => boolean;
  close: () => void;
};
type Reader = {
  reports: Reports;
  active?: ReaderEntry;
  open: (entry: ReaderEntry, trigger: HTMLElement | null) => void;
};

const Reading = createContext<Reader | undefined>(undefined);

/** One reader per main chat, outside its scrolling message list. Dropping a receipt also drops its reader. */
export function DeliveryReader({ reports, readOnly, children, readerRef, onAsk, onAskVersion, voiceBar, onVoiceFile }: {
  voiceBar?:ReactNode;
  onVoiceFile?:(entry?:ReaderEntry)=>void;
  reports?: Reports; readOnly: boolean; children: ReactNode;
  readerRef?: Ref<DeliveryReaderHandle>; onAsk?: () => void;
  onAskVersion?: (task: Task, file: TaskFile, reportId: string) => boolean;
}) {
  const [active, setActive] = useState<ReaderEntry>();
  const liveReports=useRef(reports);
  const notify=useRef(onVoiceFile);
  notify.current=onVoiceFile;
  liveReports.current=reports;
  useLayoutEffect(()=>{notify.current?.(active);return ()=>notify.current?.(undefined)},[active]);
  // Opening a receipt determines its authority. Navigating within that already-bound
  // receipt changes only the highlight in the message list.
  const [preview, setPreview] = useState<ReaderEntry['file']>();
  const sequence = useRef(0);
  // A receipt may become unavailable between discovery and the actual pane
  // read. Only the pane for this exact request may release a waiting edit.
  const opening = useRef<{entry:ReaderEntry;complete:(visible:boolean)=>void} | undefined>(undefined);
  useLayoutEffect(()=>()=>opening.current?.complete(false),[]);
  const origin = useRef<HTMLElement>(null);
  const receipt = active && (!preview || resolveReceipt({ ...active, file: preview }, reports)) &&
    resolveReceipt(active, reports);
  useLayoutEffect(() => {
    const waiting=opening.current;
    if(waiting && (waiting.entry!==active || !receipt)) waiting.complete(false);
    if (active && !receipt) setActive(undefined);
  }, [active, receipt]);
  const reader = reports ? {
    reports,
    active: active && { ...active, file: preview },
    open(entry: ReaderEntry, trigger: HTMLElement | null) {
      if (!resolveReceipt(entry, reports)) return;
      origin.current = trigger;
      sequence.current++;
      setPreview(entry.file);
      setActive(entry);
    },
  } : undefined;
  useImperativeHandle(readerRef, (): DeliveryReaderHandle => ({
    onFile(task, file, reportId) {
      const entry = reader && reportFileEntry(reader.reports, task, file, reportId);
      if (!reader || !entry) {
        setActive(undefined);
        return false;
      }
      reader.open(entry, document.activeElement instanceof HTMLElement ? document.activeElement : null);
      return true;
    },
    async voiceNavigate(target,reference,valid) {
      if(!reader||!valid())return 'missing';
      if(target.kind==='back'){sequence.current++;setActive(undefined);return 'opened'}
      const prior=sequence.current;
      const pin=active && {...active,file:preview??active.file};
      try{
        const entry=await voiceDocument(target,reader.reports,reference,pin,request=>window.friendPi.deliveryView(request));
        if(typeof entry==='string')return entry;
        if(!valid()||prior!==sequence.current||!resolveReceipt(entry,liveReports.current))return 'missing';
        opening.current?.complete(false);
        reader.open(entry,document.activeElement instanceof HTMLElement?document.activeElement:null);
        const expected=sequence.current;
        return new Promise<'opened'|'missing'>(resolve=>{
          const timer=window.setTimeout(()=>complete(false),25_000);
          const complete=(visible:boolean)=>{
            window.clearTimeout(timer);
            if(opening.current?.entry!==entry){resolve('missing');return}
            opening.current=undefined;
            resolve(visible && valid() && sequence.current===expected &&
              resolveReceipt(entry,liveReports.current)?'opened':'missing');
          };
          opening.current={entry,complete};
        });
      }catch{return 'missing'}
    },
    close: () => {sequence.current++;setActive(undefined)},
  }));
  const close = (focusChat = false) => {
    const opened = ++sequence.current;
    const trigger = origin.current;
    setActive(undefined);
    requestAnimationFrame(() => {
      if (opened !== sequence.current) return;
      if (focusChat && onAsk) onAsk();
      else if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    });
  };
  return (
    <Reading.Provider value={reader}>
      <PersonalReceiptContext.Provider value={!!reader}>{children}</PersonalReceiptContext.Provider>
      {active && receipt && (
        <DeliveryPane voiceBar={voiceBar} key={sequence.current} onPreview={setPreview} entry={active} card={receipt} readOnly
          onReady={visible=>{if(opening.current?.entry===active)opening.current.complete(visible)}}
          askAboutFile={readOnly || !onAskVersion ? undefined : file => {
            const card = resolveReceipt({ ...active, file }, reports);
            const exact = card?.files.find(saved => saved.path === file.path && saved.version === file.version &&
              saved.sessionId === card.task.sessionId && saved.snapshotAvailable);
            if (card && exact && onAskVersion(card.task, exact, active.reportId)) close(true);
          }}
          close={() => close()} returnToChat={readOnly ? undefined : () => close(true)} />
      )}
    </Reading.Provider>
  );
}

const reviewLabels = {
  verified: '已核对', incomplete: '部分内容待核对', repair: '还需修订', choice: '等你决定', missing: '资料待补充',
};

export function VerificationReceipt({ report }: { report: PersonalDeliveryReport }) {
  const reader = useContext(Reading);
  const check = report.verification;
  if (!check || !reader) return null;
  const { state, conclusion, basis, limitations, nextStep, evidence } = check;
  const archived = reader.reports.get(report.id)?.some(card =>
    card.task.currentRunId && card.task.currentRunId !== card.runId);
  const labels = new Set(evidence.map(pin => pin.label + (pin.page ? ' · 第 ' + pin.page + ' 页' : '')));
  const { materials, bodies } = reportMaterials(report, reader, reader.reports.get(report.id) ?? []);
  const linked = verificationLinks(report, reader.reports, bodies);
  const notes = basis.filter(text => !labels.has(text));
  return <section className="pa-verification" data-verification={state} aria-label="交付核对">
    <div className="pa-review-head">
      <div className="pa-verdict">
        {archived ? '历史汇报 · ' : state === 'verified' && <Icon name="check" size={15} />}{reviewLabels[state]}
      </div>
      {conclusion && <p className="pa-conclusion">{conclusion}</p>}
    </div>
    {!!limitations.length && <div className="pa-review-row">
      <b>{state === 'verified' ? '核对范围' : '待核对'}</b>
      <div>{limitations.map((text, i) => <p key={i}>{text}</p>)}</div>
    </div>}
    {nextStep && <div className="pa-review-row"><b>下一步</b><p>{nextStep}</p></div>}
    {!!(materials.length || notes.length || linked.length) && <VerificationMaterials key={report.id} count={materials.length}>
      {notes.map((text, index) => <p key={index}>{text}</p>)}
      {!!linked.length && <div className="pa-evidence">{linked.map(({ pin, entry }, index) => {
        const label = pin.label + (pin.page ? ' · 第 ' + pin.page + ' 页' : '');
        return entry ? <button type="button" key={index} onClick={e => reader.open(entry, e.currentTarget)}>
          <Icon name={entry.source ? 'folder' : 'file'} size={14} />
          {entry.source && '原表或资料 · '}{label}<Icon name="forward" size={12}/>
        </button> : <small key={index}>{label} · {pin.kind === 'web' ? '网页来源' : '这版依据暂不可查看'}</small>;
      })}</div>}
      {materials}
    </VerificationMaterials>}
  </section>;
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
        <span><Icon name="eye" size={15}/> 核对数字</span>
      </button>}
      {figure?.formula ? <>
        <p>原表合计相同，未逐行核对。</p>
        <details className="pa-original">
          <summary>查看完整汇报</summary>
          {children}
        </details>
      </> : <>
        {figure && <p data-delivery-gap>只显示文件里的数字。现有资料不足以确认它的计算方式。</p>}
        {children}
      </>}
    </div>
  );
}

export function DeliveryPreviewButton({ reportId, card, file }: {
  reportId?: string; card: ReceiptCard; file: TaskFile;
}) {
  const reader = useContext(Reading);
  const { version, path } = file;
  const { runId, task, status } = card;
  if (!reader || !reportId || status !== 'done' || !runId || !version ||
      !reportFileEntry(reader.reports, task, file, reportId)) return null;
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

/** Report and rail clicks share a single immutable, permission-checked reader.
 * There are no execution, task-quote, or live workspace links in this view. */
export function PersonalReportFiles({ reportId, items, openSource }: {
  reportId?: string; items: readonly ReceiptCard[]; openSource: (url: string) => void;
}) {
  const reader = useContext(Reading);
  if (!reader || !items.length) return null;
  if (!reportId) return items.some(c => c.files.length)
    ? <p className="fr-file-gap">没有可定位的原汇报，暂时无法查看这版文件。</p> : null;
  const cards = reader.reports.get(reportId);
  if (!cards || cards.length !== items.length || !items.every(item => cards.includes(item)) ||
      cards.some(({ task }) => task.projectParticipation && (task.projectParticipation.withdrawn || task.takeover))) return null;
  const pair = cards[0].presentation;
  function files(card: ReceiptCard, list: TaskFile[]) {
    return list.map((file, i) => {
      const entry = reader && reportFileEntry(reader.reports, card.task, file, reportId);
      if (!entry?.file || !reader) return (
        <p className="fr-file-gap" data-delivery-gap key={i}>
          {safeReadTargetPath(file.path) ? file.path : '文件'} · 本版快照不可用
        </p>
      );
      const { path, version } = entry.file;
      const active = reader.active;
      const open = !!active && active.reportId === entry.reportId && active.taskId === entry.taskId &&
        active.runId === entry.runId && active.file?.version === version && active.file.path === path;
      const meta = [deliveryVersionLabel(card, entry.file),
        file.lines !== undefined && file.lines + ' 行',
        file.characters !== undefined && file.characters + ' 字符'].filter(Boolean).join(' · ');
      return (
        <button type="button" className="fr-result-file" key={i} title={path + ' · ' + meta}
          aria-label={'对照预览 ' + path} aria-expanded={open}
          data-delivery-preview data-file-version={version} data-file-path={path}
          onClick={e => reader.open(entry, e.currentTarget)}>
          <Icon name="file" size={19} />
          <span><strong>{path}</strong><small>{meta}</small></span>
          <span>{open ? '预览中' : '查看文件'}<Icon name="forward" size={13}/></span>
        </button>
      );
    });
  }
  const visible = pair ? [pair.build] : cards.filter(card => card.status === 'done' &&
    (card.files.length || card.readSources?.length || card.differences?.length));
  if (!visible.length) return null;
  return (
    <div className="pia-report-links fr-results" aria-label="本次交付文件">
      {visible.map(card => (
        <div className="pia-report-item" key={card.task.id} data-delivery-files={card.deliveryVersion}>
          {card.differences?.map((difference, i) => (
            <p className="fr-file-gap" key={i} data-delivery-gap>
              {difference.path} · {difference.metric === 'lines' ? '行数' : '字符数'}有差异，汇报为 {difference.reported}，文件为 {difference.actual}。
            </p>
          ))}
          {files(card, pair?.files ?? card.files)}
          {!!pair?.supportFiles.length && <details className="pia-delivery-disclosure" data-delivery-support>
            <summary>相关文件 · {pair.supportFiles.length} 份</summary>
            {files(card, pair.supportFiles)}
          </details>}
          {!pair && !!card.readSources?.length && <details className="pia-source-receipt">
            <summary><Icon name="globe" size={14}/>参考来源 · {card.readSources.length}</summary>
            <ReportSources card={card} openSource={openSource} />
          </details>}
        </div>
      ))}
    </div>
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
    <section className="fr-body" data-delivery-body={body.version} ref={root} aria-label={title}
      data-short-body={!canFormat && expanded && !selection && !/[\r\n]/u.test(body.text) && body.text.length <= 60 || undefined}>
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
          formatted ? '按原文复制' : '交付原文'}</span>
        <button type="button" data-preview-body onClick={e => reader.open({
          ...entry, bodyVersion: body.version, selection,
        }, e.currentTarget)}>
          <Icon name="eye" size={15} />{selection ? '查看选段' : '查看正文与来源'}
        </button>
      </footer>
      {copy === 'failed' && <p role="alert">复制失败。请确认仍有权查看本版正文，并检查剪贴板访问权限。</p>}
    </section>
  );
}

function VerificationMaterials({ children, count }: { children: ReactNode; count: number }) {
  const [open, setOpen] = useState(false);
  return <details className="pa-materials" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>核对依据与材料{count > 0 && <small>{count} 份</small>}</summary>
    {open && children}
  </details>;
}

export function DeliveryBodies({ message, cards }: { message: Message; cards: ReceiptCard[] }) {
  const reader = useContext(Reading);
  const report = message.personalDelivery;
  if (!reader || !report || report.id !== message.id || report.verification) return null;
  return reportMaterials(report, reader, cards).materials;
}

/** Only the consolidated receipt owns its originals. Never borrow a body
 * from the current run or an adjacent report when a version is missing. */
function reportMaterials(report: PersonalDeliveryReport, reader: Reader, cards: readonly ReceiptCard[]) {
  const bodies: ReaderEntry[] = [];
  const materials = report.items.map((item, index) => {
    const entry = { reportId: report.id, taskId: item.taskId, runId: item.runId };
    const card = resolveReceipt(entry, reader.reports);
    if (!card || !cards.includes(card) || card.task.sessionId !== item.sessionId || item.status === 'failed') return null;
    if (report.verification && card.task.matterId !== item.matterId) return null;
    const body = item.body;
    if (report.verification && body && (body.sessionId !== item.sessionId || body.runId !== item.runId)) return null;
    if (!body?.version || !body.text) {
      if (!hasSavedSources(item) || card.files.some(f => f.version && f.snapshotAvailable)) return null;
      return <button type="button" key={item.taskId} data-preview-sources className="fr-source-button"
        onClick={e => reader.open(entry, e.currentTarget)}>
        <Icon name="eye" size={15} />查看来源{report.items.length > 1 && ' · 第 ' + (index + 1) + ' 项'}
      </button>;
    }
    bodies.push({ ...entry, bodyVersion: body.version });
    return <PublishedBody key={JSON.stringify([item.taskId, item.runId, body.version])}
      title={report.items.length > 1 ? '交付正文 · 第 ' + (index + 1) + ' 项' : '交付正文'}
      body={body} entry={entry}
      repeated={!report.verification && body.text.trim() === item.summary.trim()} />;
  }).filter(part => part !== null);
  return { materials, bodies };
}
