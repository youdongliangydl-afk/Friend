import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { DeliveryView } from '../delivery-view-contract';
import type { SourceFocus, SourceHit } from '../delivery-source';
import type { ReceiptCard } from './assistant-desk';
import { bodyTarget, savedOffset, targetLabel, type Body, type ReaderEntry, type Target } from './delivery-reader';
import { DeliveryAudit } from './DeliveryAudit';
import { DeliveryDocumentPage, DeliveryPageControls, fileTarget, positionFor, type Position } from './DeliveryDocumentPage';
import { DeliveryReworkDialog } from './DeliveryReworkDialog';

function BodyPage({ body, initial, select, previous }: {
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
      <label className="fr-body-selection">
        <span>选择要修改的一段文字</span>
        <textarea aria-label="交付正文选区" readOnly ref={area} value={body.text}
          onSelect={({ currentTarget: node }) => {
            if (node.selectionStart === node.selectionEnd) select(undefined);
          }} />
      </label>
      {previous && <details className="fr-before" data-previous-version={previous.version}>
        <summary>对照上版正文</summary><pre>{previous.text}</pre>
      </details>}
    </>
  );
}

type PaneProps = { entry: ReaderEntry; card: ReceiptCard; readOnly: boolean; close: () => void;
  onPreview: (file: ReaderEntry['file']) => void;
};

function ReaderContents({ entry, card, readOnly, close, view, onPreview }: PaneProps & { view: DeliveryView }) {
  const { body, documents, previous } = view;
  const file = entry.file;
  const first = file ? documents.findIndex(d => d.path === file.path && d.version === file.version && d.role === 'result') :
    body ? -1 : Math.max(0, documents.findIndex(d => d.role === 'result'));
  const [at, setPosition] = useState<Position>(() => documents[first] ? positionFor(documents[first], first) : { index: -1, page: 1 });
  const [number, setNumber] = useState(entry.number ?? '');
  const [focus, setFocus] = useState<SourceFocus>();
  const [audit, showAudit] = useState(!!entry.number);
  const [selection, select] = useState(entry.selection);
  const [rework, setRework] = useState<Target>();
  const [sent, setSent] = useState(false);
  const doc = documents[at.index];
  useLayoutEffect(() => {
    onPreview(doc?.role === 'result' ? { path: doc.path, version: doc.version } : undefined);
  }, [doc, onPreview]);
  const move = (next: Position) => {
    setPosition(next);
    setFocus(undefined);
    setNumber('');
    showAudit(false);
    select(undefined);
  };
  const name = doc?.path ?? (body ? '交付正文' : card.task.title);
  const currentRun = card.task.currentRunId;
  const canEdit = !readOnly && !sent && view.canRework && card.task.status === 'done' &&
    (!currentRun || entry.runId === currentRun) && (doc ? doc.role === 'result' && doc.complete : !!body);
  const target = doc ? fileTarget(doc, at) : selection;
  const inspect = (value: string, point?: SourceFocus) => {
    setNumber(value);
    setFocus(point);
    showAudit(true);
  };
  const changeFile = (index: number, hit?: SourceHit) => {
    move(index < 0 ? { index, page: 1 } : positionFor(documents[index], index, hit));
  };
  const locate = (hit: SourceHit) => {
    const index = documents.findIndex(d => d.path === hit.path && d.version === hit.version);
    if (index !== -1) changeFile(index, hit);
  };
  return (
    <>
      <header className="fr-title">
        <Icon name={doc ? 'file' : 'rounds'} size={19} />
        <strong title={name}>{name}</strong>
        <button type="button" onClick={close} aria-label="关闭交付预览">×</button>
      </header>
      <nav className="fr-tabs" aria-label="交付查看方式">
        <button type="button" aria-pressed={!audit} onClick={() => showAudit(false)}>预览</button>
        <button type="button" aria-pressed={audit} onClick={() => showAudit(true)}>核对数字</button>
        <span>{card.deliveryVersion ? '第 ' + card.deliveryVersion + ' 版' : '本次交付'}</span>
      </nav>
      {documents.length + (body ? 1 : 0) > 1 && (
        <div className="fr-files">
          <select aria-label="查看交付及来源" value={at.index} onChange={e => changeFile(Number(e.target.value))}>
            {body && <option value={-1}>交付正文</option>}
            {documents.map((d, i) => (
              <option key={i} value={i}>{d.earlier ? '前轮读取' : d.role === 'source' ? '来源' : '交付'} · {d.path}</option>
            ))}
          </select>
        </div>
      )}
      {!audit && doc && <DeliveryPageControls doc={doc} at={at} move={move} />}
      <div className="fr-page" key={JSON.stringify([audit, at.index, at.sheet, at.page, number])}>
        {view.limitation && <p className="fr-warning">{view.limitation}</p>}
        {audit ? <DeliveryAudit documents={documents.filter(d => !d.earlier)} number={number} focus={focus} search={inspect} locate={locate} /> :
          doc ? <DeliveryDocumentPage doc={doc} at={at} move={move} inspect={inspect} previous={previous} /> :
            body ? <BodyPage body={body} initial={selection} select={select} previous={previous?.body} /> :
              <p className="fr-empty">本版没有可读取的正文或文件。</p>}
      </div>
      {!audit && (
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
  const [view, setView] = useState<DeliveryView>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    const dialog = node.current!;
    const host = dialog.parentElement!;
    function fit() {
      const narrow = host.getBoundingClientRect().width < 830;
      if (dialog.open && narrow === dialog.matches(':modal')) return;
      if (dialog.open) dialog.close();
      if (narrow) dialog.showModal();
      else dialog.show();
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => { observer.disconnect(); dialog.close(); };
  }, []);
  useEffect(() => {
    let live = true;
    setFailed(false);
    window.friendPi.deliveryView({ reportId, taskId, runId }).then(result => {
      const file = entry.file;
      const segment = entry.selection;
      if (!live) return;
      if ((file && !result.documents.some(d => d.role === 'result' && d.version === file.version && d.path === file.path)) ||
          (entry.bodyVersion && result.body?.version !== entry.bodyVersion) ||
          (segment && (segment.version !== result.body?.version || result.body.text.slice(segment.start, segment.end) !== segment.text))) {
        setFailed(true);
        return;
      }
      setView(result);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [reportId, taskId, runId, attempt]);
  return (
    <dialog className="fr-reader" data-delivery-reader aria-label="交付预览与核对" ref={node}
      onCancel={e => { e.preventDefault(); if (e.target === e.currentTarget) close(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !(e.target as HTMLElement).closest('.fr-rework')) {
          e.preventDefault();
          close();
        }
      }}>
      {view ? <ReaderContents {...props} view={view} /> : (
        <>
          <header className="fr-title">
            <strong>交付预览</strong>
            <button type="button" onClick={close} aria-label="关闭交付预览">×</button>
          </header>
          <div className="fr-page">
            {failed ? <div className="fr-empty" role="alert">
              <p>无法读取本版快照。请核对版本和查看权限，或从原交付打开文件。</p>
              <button type="button" onClick={() => retry(attempt + 1)}>重新读取</button>
            </div> : <p role="status">正在读取交付快照…</p>}
          </div>
        </>
      )}
    </dialog>
  );
}
