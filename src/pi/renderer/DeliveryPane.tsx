import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { DeliveryView } from '../delivery-view-contract';
import { PdfSpread, turnPdf } from './PdfReader';
import { rememberDeliveryPage } from './delivery-reading-position';
import { originalPage, previewRequest, useDeliveryPage } from './use-delivery-page';
import { PDF_VERIFICATION_MAX_PAGES } from '../verification-receipt';
import type { ReceiptCard } from './assistant-desk';
import {
  bodyTarget, deliveryVersionLabel, savedOffset, targetLabel, type Body, type ReaderEntry, type Target,
} from './delivery-reader';
import { DeliveryDocumentPage, DeliveryPageControls, fileTarget, positionFor, sheetPreview, sourceTable, type Position } from './DeliveryDocumentPage';
import { DeliveryReworkDialog } from './DeliveryReworkDialog';

import { CopyText, readBody, SourceExcerpts } from './PersonalMaterials';

export function BodyPage({ body, initial, select, previous, documents = [], entry }: {
  documents?: DeliveryView['documents']; entry?: ReaderEntry;
  body: Body; initial?: ReaderEntry['selection']; previous?: Body; select: (selection?: ReaderEntry['selection']) => void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = area.current!;
    const selected = () => select(bodyTarget(body, savedOffset(body.text, node.selectionStart),
      savedOffset(body.text, node.selectionEnd)));
    node.addEventListener('select', selected);
    if (initial) {
      const length = (index: number) => body.text.slice(0, index).replace(/\r\n?/g, '\n').length;
      node.focus();
      node.setSelectionRange(length(initial.start), length(initial.end));
    }
    return () => node.removeEventListener('select', selected);
  }, []);
  return (
    <>
      <div className="fr-body-selection pa-body-paper">
        <header><b>{entry?.material?.superseded ? '原草案 · 未采用' : '交付原文'}</b>
          {entry && !entry.material?.superseded && <CopyText label="复制正文" read={() => readBody(entry, body)}/>}
        </header>
        <textarea aria-label="交付正文选区" rows={1} readOnly ref={area} value={body.text}
          onSelect={({ currentTarget: node }) => {
            if (node.selectionStart === node.selectionEnd) select(undefined);
          }} />
        <SourceExcerpts documents={documents}/>
      </div>
      {previous && <details className="fr-before" data-previous-version={previous.version}>
        <summary>对照上版正文</summary><pre>{previous.text}</pre>
      </details>}
    </>
  );
}

type PaneProps = { voiceBar?:React.ReactNode; onReady?:(visible:boolean)=>void; entry: ReaderEntry; card: ReceiptCard; readOnly: boolean; close: () => void;
  onPreview: (file: ReaderEntry['file']) => void;
  returnToChat?: () => void;
  askAboutFile?: (file: NonNullable<ReaderEntry['file']>) => void;
};

function ReaderContents({ entry, card, readOnly, close, view, onPreview, returnToChat, askAboutFile, voiceBar, onReady, unavailable, setPdf, pageKeys }:
    PaneProps & { view: DeliveryView; unavailable: () => void; setPdf: (active: boolean) => void;
      pageKeys: React.RefObject<React.KeyboardEventHandler<HTMLDialogElement> | null> }) {
  const { body, documents, previous } = view;
  const file = entry.file;
  const first = entry.source ? documents.findIndex(d => d.role === 'source' && d.path === entry.source?.path &&
    d.version === entry.source.version) :
    file ? documents.findIndex(d => d.path === file.path && d.version === file.version && d.role === 'result') :
    body ? -1 : Math.max(0, documents.findIndex(d => d.role === 'result'));
  const startPosition = (index: number, explicit?: number) => documents[index] ?
    { ...positionFor(documents[index], index), page: explicit ?? originalPage(entry, documents[index]) } : { index, page: 1 };
  const [at, setPosition] = useState<Position>(() => {
    const doc = documents[first];
    const sourceLine = entry.source && entry.sourceLine;
    const row = sourceLine && doc?.role === 'source' && doc.complete && doc.rows.find(r => r.row === sourceLine);
    return row ? positionFor(doc, first, {...row, column:1, path:doc.path, version:doc.version}) :
      startPosition(first, entry.page);
  });
  const [resumed, setResumed] = useState(!entry.page && at.page > 1);
  const [extract, setExtract] = useState(false);
  const [selection, select] = useState(entry.selection);
  const [rework, setRework] = useState<Target>();
  const [sent, setSent] = useState(false);
  const doc = documents[at.index];
  const { pdf, image, loading, fail, denied, thumbnails } = useDeliveryPage(entry, doc, at.page, !voiceBar);
  const withCall = !!voiceBar;
  useLayoutEffect(() => {
    if (denied) unavailable();
    else if (extract && pdf && !loading && doc?.pageCount &&
        doc.rows.some(row => row.page === at.page && row.cells.some(cell => cell.trim())))
      rememberDeliveryPage(entry.reportId, entry.taskId, doc, at.page, doc.pageCount);
  }, [denied, unavailable, extract, pdf, loading, doc, entry, at.page]);
  useLayoutEffect(() => {
    onPreview(doc?.role === 'result' ? { path: doc.path, version: doc.version } : undefined);
  }, [doc, onPreview]);
  const move = (next: Position) => {
    onReady?.(false); // Changing the requested target cancels any pending spoken edit.
    setResumed(next.index !== at.index && next.page > 1);
    if (next.index !== at.index) setExtract(false);
    setPosition(next);
    select(undefined);
  };
  const spread = !!pdf && !withCall && !!doc?.pageCount;
  const turn = (page: number) => move({ index: at.index, page });
  useLayoutEffect(() => {
    setPdf(spread);
    if (spread) pageKeys.current = e => turnPdf(e, at.page, doc!.pageCount!, turn);
    return () => { pageKeys.current = null; };
  }, [at, spread, doc, pageKeys, setPdf]);
  const name = doc?.path ?? (body ? ['交付正文', entry.material?.subject].filter(Boolean).join(' · ') : '交付文件');
  const currentRun = card.task.currentRunId;
  const canEdit = !readOnly && !sent && view.canRework && card.task.status === 'done' &&
    (!currentRun || entry.runId === currentRun) && (doc ? doc.role === 'result' && doc.complete : !!body);
  const target = doc ? fileTarget(doc, at) : selection;
  const table = withCall && !!doc && sourceTable(doc, at);
  const tabs = (
    <nav className="fr-tabs fr-preview-tools" aria-label="交付查看方式">
      {pdf && doc?.pageCount ? <div role="group" aria-label="PDF 显示方式">
        <button type="button" aria-pressed={!extract} onClick={() => setExtract(false)}>原页</button>
        <button type="button" aria-pressed={extract} onClick={() => { onReady?.(false); setExtract(true); }}>提取文字</button>
      </div> : <span>预览</span>}
      {resumed && <small role="status">接着看上次的位置</small>}
      <span>{doc?.role === 'source' ? doc.earlier ? '前轮读取 · 只读' : '来源只读'
        : deliveryVersionLabel(card, doc?.role === 'result' ? doc : entry.file, true)}</span>
    </nav>
  );
  const files = documents.length + (body ? 1 : 0) > 1 && (doc || !body || documents.length > 3 ||
    documents.some(d => d.role !== 'source' || d.earlier || !d.complete || !d.rows.length || d.rows.length > 80 ||
      d.rows.some(row => row.sheet || row.page || row.record || row.cells.length !== 1))) && (
    <div className="fr-files">
      <select aria-label="查看交付及来源" value={at.index} onChange={e => move(startPosition(Number(e.target.value)))}>
        {body && <option value={-1}>交付正文</option>}
        {documents.map((d, i) => (
              <option key={i} value={i}>{table && at.index === i ? d.path :
                (d.earlier ? '前轮读取' : d.role === 'source' ? '来源' : '交付') + ' · ' + d.path}</option>
        ))}
      </select>
    </div>
  );
  const navigation = doc && <DeliveryPageControls doc={doc} at={at} move={move} continuous={!table && sheetPreview(doc)} />;
  const chatReturn = returnToChat && (
    <footer className="fr-footer fr-chat-return">
      <span>{doc?.earlier ? '前轮读取，仅供查看。' : doc?.role === 'source' ? '来源只读。' :
        '可在主对话追问，或明确要求另存新版。'}</span>
      {askAboutFile && doc?.role === 'result' && !doc.earlier &&
        <button type="button" data-ask-version onClick={() => askAboutFile({ path: doc.path, version: doc.version })}>
          <Icon name="reply" size={14} />引用这版追问
        </button>}
      <button type="button" data-delivery-ask onClick={returnToChat}>
        <Icon name="back" size={14} />回到主对话
      </button>
    </footer>
  );
  if (denied) return null;
  const pageBody = (
      <div className="fr-page" key={JSON.stringify([at.index, at.sheet, at.page, extract])}>
        {view.limitation && <p className="fr-warning">{view.limitation}</p>}
        {pdf && loading ? <p role="status">正在读取第 {at.page} 页…</p> :
          pdf && !extract && image ? <img className="pv-pdf-page" src={image} alt={name + ' 第 ' + at.page + ' 页'}
            onLoad={event => {
              if (!event.currentTarget.closest('dialog[open]') || !doc?.pageCount) return;
              rememberDeliveryPage(entry.reportId, entry.taskId, doc, at.page, doc.pageCount);
              onReady?.(true);
            }} onError={() => { fail(); onReady?.(false); }} /> :
          doc ? <>
            {pdf && !extract && <p className="fr-warning" role="status">无法显示这版原页。下方仅为已提取的文字。</p>}
            <DeliveryDocumentPage doc={doc} at={at} move={move} previous={previous} sourceToolbar={table} />
          </> :
            body ? <BodyPage {...{documents, entry}} body={body} initial={selection} select={select} previous={previous?.body} /> :
              <p className="fr-empty">本版没有可读取的正文或文件。</p>}
      </div>
  );
  const closeButton = <button type="button" onClick={close} aria-label="关闭交付预览">×</button>;
  return (
    <>
      {table ? (
        <div className="pv-doc-top pv-source-tools">
          <div className="pv-doc-title">
            <Icon name="file" size={17} />
            {files || <strong title={name}>{name}</strong>}
            <span className="pv-source-role">{doc.earlier ? '前轮读取 · 只读' : '来源只读'}</span>
            {navigation}
          </div>
          <div className="pv-doc-options">
            {chatReturn}
            {closeButton}
          </div>
        </div>
      ) : withCall ? (
        <div className="pv-doc-top">
          <div className="pv-doc-title">
            <Icon name={doc ? 'file' : 'rounds'} size={17} />
            {files || <strong title={name}>{name}</strong>}
            {navigation}
            {closeButton}
          </div>
          <div className="pv-doc-options">{tabs}{chatReturn}</div>
        </div>
      ) : <>
        <header className="fr-title fr-preview-title">
          <Icon name={doc ? 'file' : 'rounds'} size={19} />
          {files || <strong title={name}>{name}</strong>}
          {closeButton}
        </header>
        <div className="fr-preview-row">{tabs}{navigation}</div>
      </>}
      {spread ? <PdfSpread count={doc!.pageCount!} page={at.page} move={turn} thumbnails={thumbnails}
        titles={Array.from({length: Math.min(doc!.pageCount!, PDF_VERIFICATION_MAX_PAGES)}, (_, i) =>
          doc!.rows.find(row => row.page === i + 1 && row.cells[0]?.trim())?.cells[0] ?? '')}>{pageBody}</PdfSpread> : pageBody}
      {!withCall && chatReturn}
      {!returnToChat && (
        <footer className="fr-footer">
          {sent ? <span role="status"><Icon name="check" size={16} />修改已提交。可在任务面板查看进度。</span> :
            canEdit ? (
              <>
                <span>{target ? targetLabel(target) : doc ? '点击行号选择一行' : '请先选中正文'}</span>
                <button type="button" data-propose-rework disabled={!target} onClick={() => setRework(target)}>
                  <Icon name="compose" size={15} /> 指定修改
                </button>
              </>
            ) : <span>{doc?.earlier ? '前轮读取 · 仅供查看' : doc?.role === 'source' ? '来源快照只读' : doc && !doc.complete ?
              '提取不完整，仅供查看' : '此版本只读'}</span>}
        </footer>
      )}
      {canEdit && rework && <DeliveryReworkDialog entry={entry} target={rework} name={name}
        cancel={() => setRework(undefined)} submitted={() => { setRework(undefined); setSent(true); }} />}
    </>
  );
}

export function DeliveryPane(props: PaneProps) {
  const { entry, close } = props;
  const { reportId, taskId, runId } = entry;
  const node = useRef<HTMLDialogElement>(null);
  const [preview] = useState(() => previewRequest(entry));
  const [asPdf, setPdf] = useState(!!preview);
  const pageKeys = useRef<React.KeyboardEventHandler<HTMLDialogElement>>(null);
  const modalPdf = asPdf && !props.voiceBar;
  const [view, setView] = useState<DeliveryView>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    const dialog = node.current!;
    const host = dialog.parentElement!;
    function fit() {
      // Keep the voice preview in the conversation column so the read-only
      // workbench and its progress stay visible during page turns.
      const narrow = modalPdf || host.getBoundingClientRect().width < (props.voiceBar ? 520 : 830);
      if (dialog.open && narrow === dialog.matches(':modal')) return;
      if (dialog.open) dialog.close();
      if (narrow) dialog.showModal();
      else dialog.show();
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => { observer.disconnect(); dialog.close(); };
  }, [!!props.voiceBar, modalPdf]);
  useEffect(() => {
    let live = true;
    setFailed(false);
    // A spoken edit cannot start before the original preview has arrived.
    // Fetch its first bitmap under the same version check as the text.
    window.friendPi.deliveryView({ reportId, taskId, runId, ...(preview && {preview: {...preview, thumbnails:!props.voiceBar}}) }).then(result => {
      const file = entry.file;
      const source = entry.source;
      const segment = entry.selection;
      if (!live) return;
      const expected = file ?? source;
      const matches = expected ? result.documents.filter(d => d.role === (file ? 'result' : 'source') &&
        !d.earlier && d.version === expected.version && d.path === expected.path) : [];
      if ((expected && matches.length !== 1) ||
          (entry.page !== undefined && (!Number.isSafeInteger(entry.page) || entry.page < 1 ||
            entry.page > PDF_VERIFICATION_MAX_PAGES ||
            (matches[0]?.pageCount ?? 0) < entry.page)) ||
          (entry.bodyVersion && result.body?.version !== entry.bodyVersion) ||
          (segment && (segment.version !== result.body?.version || result.body.text.slice(segment.start, segment.end) !== segment.text))) {
        setFailed(true);
        return;
      }
      setView(result);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [reportId, taskId, runId, attempt, preview]);
  useLayoutEffect(() => {
    if (failed) props.onReady?.(false);
    if (!view) return;
    if (!preview) props.onReady?.(!!node.current?.open);
    else if (!view.documents.some(d => d.path === entry.file?.path && d.version === preview.version &&
        d.role === 'result' && d.pageImage?.page === preview.page && d.pageImage.data.startsWith('data:image/png;base64,')))
      props.onReady?.(false);
    // For PDF, only the expected image's load event can release a pending edit.
  }, [view, failed, entry, preview, props.onReady]);
  return (
    <dialog className="fr-reader" data-pdf-reader={modalPdf || undefined} data-voice-reader={props.voiceBar ? true : undefined} data-delivery-reader aria-label="交付预览" ref={node}
      onCancel={e => { e.preventDefault(); if (e.target === e.currentTarget) close(); }}
      onKeyDown={e => {
        e.stopPropagation();
        pageKeys.current?.(e);
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !(e.target as HTMLElement).closest('.fr-rework')) {
          e.preventDefault();
          close();
        }
      }}>
      {view ? <ReaderContents {...props} view={view} setPdf={setPdf} pageKeys={pageKeys} unavailable={() => { setView(undefined); setFailed(true); }} /> : (
        <>
          <header className="fr-title">
            <strong>交付预览</strong>
            <button type="button" onClick={close} aria-label="关闭交付预览">×</button>
          </header>
          <div className="fr-page">
            {failed ? <div className="fr-empty" role="alert">
              <p>暂时无法查看这版交付。请核对版本和查看权限。</p>
              <button type="button" onClick={() => retry(attempt + 1)}>重新读取</button>
            </div> : props.voiceBar && (entry.file || entry.source) ? (
              <section className="pv-opening" role="status">
                <header>
                  <Icon name="file" size={18}/>
                  <strong>正在打开{(entry.file ?? entry.source)?.path}{entry.page ? ' 的第 ' + entry.page + ' 页' : ''}</strong>
                  <button type="button" onClick={close}>取消打开</button>
                </header>
                <div aria-hidden="true"><i/><i/><i/></div>
                <small>正在读取这版交付快照。</small>
              </section>
            ) : <p role="status">正在读取交付快照…</p>}
          </div>
        </>
      )}
      <div data-freefall-reader="" />
      {props.voiceBar}
    </dialog>
  );
}
