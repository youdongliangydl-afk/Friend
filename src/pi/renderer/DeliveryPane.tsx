import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { DeliveryView } from '../delivery-view-contract';
import type { SourceFocus, SourceHit } from '../delivery-source';
import type { ReceiptCard } from './assistant-desk';
import {
  bodyTarget, deliveryVersionLabel, savedOffset, singleResultValue, targetLabel, type Body, type ReaderEntry, type Target,
} from './delivery-reader';
import { DeliveryAudit } from './DeliveryAudit';
import { DeliveryDocumentPage, DeliveryPageControls, fileTarget, positionFor, sourceTable, type Position } from './DeliveryDocumentPage';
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
        <span>交付原文</span>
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

type PaneProps = { voiceBar?:React.ReactNode; onReady?:(visible:boolean)=>void; entry: ReaderEntry; card: ReceiptCard; readOnly: boolean; close: () => void;
  onPreview: (file: ReaderEntry['file']) => void;
  returnToChat?: () => void;
  askAboutFile?: (file: NonNullable<ReaderEntry['file']>) => void;
};

function ReaderContents({ entry, card, readOnly, close, view, onPreview, returnToChat, askAboutFile, voiceBar }: PaneProps & { view: DeliveryView }) {
  const { body, documents, previous } = view;
  const file = entry.file;
  const first = entry.source ? documents.findIndex(d => d.role === 'source' && d.path === entry.source?.path &&
    d.version === entry.source.version) :
    file ? documents.findIndex(d => d.path === file.path && d.version === file.version && d.role === 'result') :
    body ? -1 : Math.max(0, documents.findIndex(d => d.role === 'result'));
  const [at, setPosition] = useState<Position>(() => documents[first] ?
    { ...positionFor(documents[first], first), page: entry.page ?? 1 } : { index: -1, page: 1 });
  const [number, setNumber] = useState(entry.number ?? '');
  const [focus, setFocus] = useState<SourceFocus | undefined>(entry.number ? file : undefined);
  const [audit, showAudit] = useState(!!entry.number);
  const [back, setBack] = useState<{ at: Position; number: string; focus?: SourceFocus }>();
  const [selection, select] = useState(entry.selection);
  const [rework, setRework] = useState<Target>();
  const [sent, setSent] = useState(false);
  const doc = documents[at.index];
  const [fetched,setImage]=useState<{version:string;page:number;data:string}>();
  const initial = doc?.pageImage;
  const image = initial?.page===at.page && doc?.version && initial.data.startsWith('data:image/png;base64,')
    ? {...initial,version:doc.version} : fetched;
  const withCall=!!voiceBar;
  useEffect(()=>{
    if(!withCall||!doc?.pageCount||doc.role!=='result'||!doc.version||audit||initial?.page===at.page)return;
    let active=true;
    const {reportId,runId,taskId}=entry;
    const page=at.page,version=doc.version;
    window.friendPi.deliveryView({reportId,taskId,runId,preview:{version,page}}).then(next=>{
      const result=next.documents.find(d=>d.path===doc.path&&d.role==='result'&&d.version===version);
      if(active&&result?.pageImage?.page===page&&result.pageImage.data.startsWith('data:image/png;base64,'))
        setImage({version,page,data:result.pageImage.data});
    }).catch(()=>{ /* The existing verified text reader remains available. */ });
    return ()=>{active=false};
  },[withCall,doc,at.page,entry,audit,initial]);
  useLayoutEffect(() => {
    onPreview(doc?.role === 'result' ? { path: doc.path, version: doc.version } : undefined);
  }, [doc, onPreview]);
  const move = (next: Position) => {
    setBack(undefined);
    setPosition(next);
    setFocus(undefined);
    setNumber('');
    showAudit(false);
    select(undefined);
  };
  const name = doc?.path ?? (body ? '交付正文' : '交付文件');
  const currentRun = card.task.currentRunId;
  const canEdit = !readOnly && !sent && view.canRework && card.task.status === 'done' &&
    (!currentRun || entry.runId === currentRun) && (doc ? doc.role === 'result' && doc.complete : !!body);
  const target = doc ? fileTarget(doc, at) : selection;
  const inspect = (value: string, point?: SourceFocus) => {
    setBack(undefined);
    setNumber(value);
    setFocus(point);
    showAudit(true);
  };
  const openAudit = () => {
    const value = singleResultValue(doc);
    if (!number && value) inspect(value, { path: doc.path, version: doc.version });
    else showAudit(true);
  };
  const changeFile = (index: number, hit?: SourceHit) => {
    move(index < 0 ? { index, page: 1 } : positionFor(documents[index], index, hit));
  };
  const locate = (hit: SourceHit) => {
    const matches = documents.filter(d => !d.earlier && d.path === hit.path && d.version === hit.version);
    if (matches.length !== 1) return;
    changeFile(documents.indexOf(matches[0]), hit);
    if (matches[0].role === 'source') setBack({ at, number, focus });
  };
  const table = withCall && !audit && !!doc && sourceTable(doc, at);
  const backToAudit = back && !audit && <button type="button" data-return-to-audit onClick={() => {
    setPosition(back.at);
    inspect(back.number, back.focus);
  }}><Icon name="back" size={13}/> 返回核对</button>;
  const tabs = (
    <nav className="fr-tabs" aria-label="交付查看方式">
      <button type="button" aria-pressed={!audit} onClick={() => showAudit(false)}>预览</button>
      <button type="button" aria-pressed={audit} onClick={openAudit}>核对数字</button>
      {backToAudit}
      <span>{withCall && doc?.role === 'source' ? doc.earlier ? '前轮读取 · 只读' : '来源只读'
        : deliveryVersionLabel(card, doc?.role === 'result' ? doc : entry.file)}</span>
    </nav>
  );
  const files = documents.length + (body ? 1 : 0) > 1 && (
    <div className="fr-files">
      <select aria-label="查看交付及来源" value={at.index} onChange={e => changeFile(Number(e.target.value))}>
        {body && <option value={-1}>交付正文</option>}
        {documents.map((d, i) => (
              <option key={i} value={i}>{table && at.index === i ? d.path :
                (d.earlier ? '前轮读取' : d.role === 'source' ? '来源' : '交付') + ' · ' + d.path}</option>
        ))}
      </select>
    </div>
  );
  const navigation = !audit && doc && <DeliveryPageControls doc={doc} at={at} move={move} />;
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
            {backToAudit || <button type="button" onClick={openAudit}><Icon name="eye" size={15} />核对数字</button>}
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
        <header className="fr-title">
          <Icon name={doc ? 'file' : 'rounds'} size={19} />
          <strong title={name}>{name}</strong>
          {closeButton}
        </header>
        {tabs}
        {files}
        {navigation}
      </>}
      <div className="fr-page" key={JSON.stringify([audit, at.index, at.sheet, at.page, number])}>
        {withCall&&!audit&&doc?.pageCount&&image?.version===doc.version&&image?.page===at.page&&
          <img className="pv-pdf-page" src={image.data} alt={'简报第 '+at.page+' 页'}/>}
        {view.limitation && <p className="fr-warning">{view.limitation}</p>}
        {audit ? <DeliveryAudit documents={documents} number={number} focus={focus} search={value =>
          inspect(value, doc?.role === 'result' ? { path: doc.path, version: doc.version } : undefined)} locate={locate} /> :
          doc ? withCall&&image?.version===doc.version&&image?.page===at.page ?
            <details className="pv-extract"><summary>查看本页提取文字</summary>
              <DeliveryDocumentPage doc={doc} at={at} move={move} inspect={inspect} previous={previous}/>
            </details> : <DeliveryDocumentPage doc={doc} at={at} move={move} inspect={inspect} previous={previous} sourceToolbar={table} /> :
            body ? <BodyPage body={body} initial={selection} select={select} previous={previous?.body} /> :
              <p className="fr-empty">本版没有可读取的正文或文件。</p>}
      </div>
      {!withCall && chatReturn}
      {!returnToChat && !audit && (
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
      // Keep the voice preview in the conversation column so the read-only
      // workbench and its progress stay visible during page turns.
      const narrow = host.getBoundingClientRect().width < (props.voiceBar ? 520 : 830);
      if (dialog.open && narrow === dialog.matches(':modal')) return;
      if (dialog.open) dialog.close();
      if (narrow) dialog.showModal();
      else dialog.show();
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => { observer.disconnect(); dialog.close(); };
  }, [!!props.voiceBar]);
  useEffect(() => {
    let live = true;
    setFailed(false);
    // A spoken edit cannot start before the original preview has arrived.
    // Fetch its first bitmap under the same version check as the text.
    const preview = props.voiceBar && entry.file && /\.pdf$/iu.test(entry.file.path)
      ? {version:entry.file.version,page:entry.page??1} : undefined;
    window.friendPi.deliveryView({ reportId, taskId, runId, ...(preview&&{preview}) }).then(result => {
      const file = entry.file;
      const source = entry.source;
      const segment = entry.selection;
      if (!live) return;
      const expected = file ?? source;
      const matches = expected ? result.documents.filter(d => d.role === (file ? 'result' : 'source') &&
        !d.earlier && d.version === expected.version && d.path === expected.path) : [];
      if ((expected && matches.length !== 1) ||
          (entry.page !== undefined && (!Number.isSafeInteger(entry.page) || entry.page < 1 ||
            (matches[0]?.pageCount ?? 0) < entry.page)) ||
          (entry.bodyVersion && result.body?.version !== entry.bodyVersion) ||
          (segment && (segment.version !== result.body?.version || result.body.text.slice(segment.start, segment.end) !== segment.text))) {
        setFailed(true);
        return;
      }
      setView(result);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [reportId, taskId, runId, attempt]);
  useLayoutEffect(() => {
    if (view || failed) props.onReady?.(!!view && !!node.current?.open);
  }, [view,failed,props.onReady]);
  return (
    <dialog className="fr-reader" data-voice-reader={props.voiceBar ? true : undefined} data-delivery-reader aria-label="交付预览与核对" ref={node}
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
              <p>暂时无法查看这版交付。请核对版本和查看权限。</p>
              <button type="button" onClick={() => retry(attempt + 1)}>重新读取</button>
            </div> : <p role="status">正在读取交付快照…</p>}
          </div>
        </>
      )}
      <div data-freefall-reader="" />
      {props.voiceBar}
    </dialog>
  );
}
