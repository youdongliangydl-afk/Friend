import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { OutgoingCardData } from './outgoing-drafts';
import { Icon } from '../../renderer/Icons';
import type { CompanionRun, CompanionView } from '../companion-contract';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, inquiryAnchor, outgoingEmail, outgoingSentScope, type CompanionOutgoingCommand, type CompanionOutgoingDraft,
  type CompanionOutgoingKind, type CompanionOutgoingReceipt,
} from '../companion-outgoing-contract';
import { errorText } from './personal-bridge';

const channel: Record<CompanionOutgoingKind, string> = { mail: 'Apple Mail', lark: '飞书' };
const label: Record<CompanionOutgoingReceipt['status'], string> = {
  sending: '正在提交', accepted: '飞书已接收', queued: 'Apple Mail 已接手，发送待核实',
  unknown: '结果待核实', rejected: '未发送',
};
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function ReceiptHeader({ item }: { item: CompanionOutgoingReceipt }) {
  return <header>
    <strong>{label[item.status]}</strong>
    <time dateTime={new Date(item.at).toISOString()}>{timestamp.format(item.at)}</time>
  </header>;
}

function Receipt({ item, mailScope, busy, run, inline }: {
  mailScope?: string;
  inline?: boolean;
  item: CompanionOutgoingReceipt; busy: boolean; run: (command: CompanionOutgoingCommand) => void;
}) {
  const waiting = item.status === 'queued' || item.status === 'unknown';
  const mail = item.kind === 'mail';
  const canVerify = !item.verificationBlocked && (!mail || outgoingSentScope(mailScope));
  if (inline && !waiting && !item.verification && item.checkedAt === undefined) return null;
  return <article className="companion-outgoing-receipt">
    {!inline && <ReceiptHeader item={item} />}
    {item.status === 'rejected' && <p>请检查发送账号、收件人和连接后重新核对。</p>}
    {item.checkedAt !== undefined && <p>上次核对 <time dateTime={new Date(item.checkedAt).toISOString()}>{timestamp.format(item.checkedAt)}</time></p>}
    {item.verification === 'matching' && <p>已找到匹配记录，送达情况未知。</p>}
    {item.verification === 'missing' && <p>未找到匹配记录，发送结果未知。</p>}
    {item.verification === 'unavailable' && <p>核对失败，请在{channel[item.kind]}中查看。</p>}
    {waiting && !item.stopped && <p>{item.verificationBlocked ? '授权或跟进已变更，请自行查看发送记录。' : mail
      ? canVerify ? <>仅核对原账号的「<bdi>{mailScope}</bdi>」</>
        : '请在「应用与服务」选择原账号的已发送邮箱。'
      : '仅核对原账号在原会话发送后两分钟内的记录。'}</p>}
    {waiting && (item.stopped ? <p>已停止跟进</p> : <div className="companion-outgoing-actions">
      <button type="button" className="companion-button is-primary" disabled={busy || !canVerify}
        onClick={() => run({ op: 'outgoingVerify', id: item.id })}>允许核对一次</button>
      <button type="button" className="companion-button is-plain" disabled={busy}
        onClick={() => run({ op: 'outgoingStop', id: item.id })}>我自己查看</button>
    </div>)}
  </article>;
}

type Props = { view: CompanionView; run: CompanionRun; card?: OutgoingCardData; onEdit?: () => void; onCancel?: () => void };

/** An inquiry uses the existing single-use confirmation and receipt only.
 * Its editor lives on the original matter and has no recipient picker. */
export function CompanionInquiryOutgoing({ view, run, anchor, onEdit, onCancel }: Omit<Props, 'card'> & { anchor: string }) {
  const saved = view.outgoing?.drafts?.find(item => item.anchor === anchor);
  if (!inquiryAnchor(anchor) || !saved?.inquiryRevision) return null;
  const receipt = view.outgoing?.receipts.find(item => item.id === saved.receipt);
  if (!receipt && view.outgoing?.preview?.anchor !== anchor) return null;
  return <CompanionOutgoing key={view.owner + ':' + anchor} view={view} run={run} onEdit={onEdit} onCancel={onCancel}
    card={{ id: anchor, at: saved.updated, saved, draft: saved.draft, receipt }} />;
}

function Letter({ draft, sender, senderLabel, recipientInTitle }: {
  draft: CompanionOutgoingDraft; sender?: string; senderLabel?: string; recipientInTitle?: boolean;
}) {
  return <>
    <dl className="companion-outgoing-fields">
      {sender ? <><dt>发送账号</dt><dd>{channel[draft.kind]} · {senderLabel && senderLabel !== sender &&
        <><bdi>{senderLabel}</bdi> · </>}<bdi>{sender}</bdi></dd></> :
        draft.kind === 'mail' && draft.from && <><dt>发件地址</dt><dd><bdi>{draft.from}</bdi></dd></>}
      {!recipientInTitle && draft.to && <><dt>{draft.kind === 'mail' ? '收件人' : '收件会话'}</dt><dd><bdi>{draft.to}</bdi></dd></>}
      {draft.kind === 'mail' && draft.subject && <><dt>主题</dt><dd>{draft.subject}</dd></>}
    </dl>
    <div className="companion-outgoing-body" role="region" aria-label="完整正文" tabIndex={0}>{draft.body}</div>
  </>;
}

/** Only the matching reply can show a confirm button. The composer retains
 * access to historical receipts (including receipts with no reply anchor). */
export function CompanionOutgoing({ view, run, card, onEdit, onCancel }: Props) {
  const [local, setEdits] = useState<{ draft: CompanionOutgoingDraft; version: number }>();
  const edits = local?.draft;
  const [instruction, setInstruction] = useState<string>();
  const [undo, setUndo] = useState<string>();
  const [showAddress, setShowAddress] = useState(false);
  const [showReceipts, setShowReceipts] = useState(false);
  const [panel, setPanel] = useState<HTMLElement>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<CompanionOutgoingCommand['op']>();
  const [now, setNow] = useState(Date.now);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const region = useId();
  const outgoing = view.outgoing;
  const candidate = outgoing?.preview?.anchor === card?.id ? outgoing?.preview : undefined;
  // An oral command cannot see uncommitted keystrokes. Keep the local editor,
  // revoke the preview of the older version and require an explicit new review.
  const conflict = candidate?.fromDialogue && (edits || instruction !== undefined) ? candidate.id : undefined;
  const preview = conflict ? undefined : candidate;
  const notice = outgoing?.reviewNotice?.anchor === card?.id ? outgoing?.reviewNotice : undefined;
  const focus = preview?.fromDialogue ? preview.id : notice?.id;
  const lastRevision = useRef(card?.revisionId);
  const surface = useRef<HTMLElement>(null);
  const expires = preview?.expires;
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (expires === undefined) return;
    setNow(Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires]);
  useEffect(() => {
    if (!panel) return;
    function shrink() { setPanel(undefined); }
    document.addEventListener('friend:collapse-outgoing', shrink);
    return () => document.removeEventListener('friend:collapse-outgoing', shrink);
  }, [panel]);

  useEffect(() => {
    const revision = card?.revisionId;
    if (focus || (revision && revision !== lastRevision.current)) surface.current?.scrollIntoView({ block: 'nearest' });
    lastRevision.current = revision;
  }, [focus, card?.revisionId]);
  useEffect(() => {
    if (!conflict) return;
    setError('请先完成修改，再核对发送内容。');
    void run({ op: 'outgoingCancel', id: conflict }).catch(() => {});
  }, [conflict, run]);

  if (!outgoing || (!card && !preview && !notice && !outgoing.receipts.length)) return null;
  const expired = expires !== undefined && now >= expires;
  const busy = !!pending;
  function execute(command: CompanionOutgoingCommand, done?: (next: CompanionView) => void, parentDone?: () => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(command.op);
    setError('');
    void run(command).then(next => {
      if (next.owner !== view.owner) return;
      // Cancelling an inquiry unmounts this preview before the owner's
      // editor receives the successful response. Only local state needs the guard.
      if (alive.current) done?.(next);
      parentDone?.();
    }).catch(cause => {
      if (alive.current) setError(errorText(cause));
    }).finally(() => {
      inFlight.current = false;
      if (alive.current) setPending(undefined);
    });
  }

  const issue = error && <p className="companion-outgoing-error" role="alert">{error}</p>;
  const reminder = notice && <p role="status" className="companion-outgoing-error">{notice.text}</p>;
  if (preview) return <section ref={surface} className="companion-outgoing" aria-label="核对发送内容" aria-busy={busy}>
    <div className="companion-outgoing-card companion-outgoing-review" id={region}>
      <header>
        <h3>发送给 <bdi>{preview.addressee || preview.draft.to}</bdi></h3>
        <span className="companion-outgoing-chip">{expired ? '预览已过期' : '待确认'}</span>
      </header>
      <Letter draft={preview.draft} sender={preview.sender} senderLabel={preview.senderLabel} recipientInTitle={!preview.addressee} />
      <footer>
        <span>仅文字，无附件{!expired && <> · <time dateTime={new Date(preview.expires).toISOString()}>
          {timestamp.format(preview.expires)} 截止</time></>}</span>
        <div className="companion-outgoing-actions">
          {card && <button className="companion-button is-plain" type="button" disabled={busy} onClick={() =>
            execute({ op: 'outgoingCancel', id: preview.id }, undefined, onCancel)}>取消</button>}
          <button className="companion-button" type="button" disabled={busy} onClick={() =>
            execute({ op: 'outgoingCancel', id: preview.id }, () => {
              setShowAddress(true);
              setEdits(undefined);
            }, onEdit)}>{card ? '返回修改' : '取消'}</button>
          <button className="companion-button is-primary" type="button" disabled={busy || expired} onClick={() =>
            execute({ op: 'outgoingConfirm', id: preview.id }, () => { setEdits(undefined); setShowReceipts(true); })}>
            {pending === 'outgoingConfirm' ? '处理中…' : '确认发送这一次'}
          </button>
        </div>
      </footer>
      {reminder}{issue}
    </div>
  </section>;

  if (!card) {
    const unsettled = outgoing.receipts.filter(item => !item.stopped && (item.status === 'unknown' || item.status === 'queued')).length;
    if (!outgoing.receipts.length) return reminder || null;
    return <section className="companion-outgoing" aria-label="外发回执" aria-busy={busy}>
      {reminder}
      <button className="companion-button is-plain" type="button" aria-controls={region}
        aria-expanded={showReceipts} disabled={busy} onClick={() => { setError(''); setShowReceipts(!showReceipts); }}>
        {unsettled ? `外发回执 · ${unsettled} 条待核实` : '外发回执'}
      </button>
      {showReceipts && <div className="companion-outgoing-ledger" id={region} aria-live="polite">
        {outgoing.receipts.map(item => <Receipt key={item.id} item={item} mailScope={outgoing.mailScope} busy={busy} run={execute} />)}
      </div>}
      {issue}
    </section>;
  }

  const { receipt, saved } = card;
  const location = { anchor: card.id, version: saved?.version ?? 0 };
  const concurrentEdit = local && local.version !== location.version;
  const draft = edits ?? card.draft;
  const available = outgoing.available.includes(draft.kind);
  const validTo = draft.kind === 'lark' ? outgoing.larkChats.includes(draft.to) : !!outgoingEmail(draft.to.trim());
  const badAddress = draft.kind === 'mail' && !!draft.to.trim() && !validTo;
  const badFrom = draft.kind === 'mail' && !!draft.from?.trim() && !outgoingEmail(draft.from.trim());
  const missing = !validTo || (draft.kind === 'mail' && !draft.subject.trim());
  const title = (draft.kind === 'mail' && draft.subject) || (draft.kind === 'mail' ? '邮件草稿' : '飞书消息草稿');
  const blocked = busy || !!concurrentEdit || !draft.body.trim();
  const save = () => execute({ op: 'outgoingSave', draft, location }, () => {
    setEdits(undefined);
    setShowAddress(false);
  });
  const tracking = receipt && <Receipt inline={receipt.status !== 'rejected'} item={receipt} mailScope={outgoing.mailScope} busy={busy} run={execute} />;
  if (saved?.inquiryRevision && receipt?.status === 'rejected') return tracking;
  if (receipt && receipt.status !== 'rejected') return <section ref={surface} className="companion-outgoing" aria-label="本次发送回执">
    <div className="companion-outgoing-card" aria-live="polite">
      <ReceiptHeader item={receipt} />
      <Letter draft={card.draft} sender={saved?.submittedBy?.sender} senderLabel={saved?.submittedBy?.label} />
      {tracking}{issue}
    </div>
  </section>;
  function edit(next: CompanionOutgoingDraft) {
    setEdits({ draft: next, version: local?.version ?? location.version });
    setUndo(undefined);
    setError('');
  }
  function shrink() {
    setPanel(undefined);
    window.requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }

  const state = concurrentEdit ? '草稿冲突' : missing ? (!edits && saved && !card.revisionId ? '已保存 · 待补充' : '待补充') :
    !edits && card.revisionId ? '新版待核对' : !edits && saved ? '草稿已保存' : '未发送';
  const editor = <div className="companion-outgoing-card">
    <header>
      <h3>{card.addressee && !validTo ? '给' + card.addressee : title}</h3>
      <div className="companion-outgoing-actions">
        <span className="companion-outgoing-state" role="status">{state}</span>
        {panel ? <button className="companion-button is-link" type="button" onClick={shrink}>收回主对话</button> :
          <button className="companion-button is-link" type="button" ref={trigger}
            aria-label="在右侧展开编辑" title="在右侧展开编辑" onClick={event => {
              const parent = event.currentTarget.closest<HTMLElement>('.pi-manager-chat');
              if (!parent) return;
              document.dispatchEvent(new Event('friend:collapse-outgoing'));
              setPanel(parent);
            }}><Icon name="workbench" size={16} />展开</button>}
      </div>
    </header>
    {available && !missing && !saved?.needsUpdate && reminder}
    {saved?.needsUpdate && <p role="status">旧确认已失效，请更新草稿。</p>}
    {concurrentEdit && <div className="companion-outgoing-conflict">
      <details>
        <summary>另一处已更新草稿，查看新版</summary>
        <Letter draft={card.draft} />
        <div className="companion-outgoing-actions">
          <button type="button" className="companion-button" disabled={busy}
            onClick={() => { setEdits(undefined); setUndo(undefined); setInstruction(undefined); }}>使用新版</button>
          <button type="button" className="companion-button" disabled={busy}
            onClick={() => setEdits({ draft, version: location.version })}>保留我的修改</button>
        </div>
      </details>
    </div>}
    {!concurrentEdit && edits && card.revisionId && <p role="status">对话中有新改稿。</p>}
    <div className="companion-outgoing-contact">
      {!showAddress && <span>{channel[draft.kind]}
        {draft.kind === 'mail' && draft.from && <> · <bdi>{draft.from}</bdi></>}
        {validTo && <> · {draft.kind === 'mail' ? '收件人' : '收件会话'} <bdi>{draft.to}</bdi></>}</span>}
      <button className="companion-button is-link" type="button" disabled={busy}
        onClick={() => setShowAddress(!showAddress)}>{showAddress ? '收起' : '修改'}</button>
    </div>
    <div className="companion-outgoing-form">
      {showAddress && <label>发送渠道
        <select value={draft.kind} disabled={busy} onChange={event => edit(event.target.value === 'mail'
          ? { kind: 'mail', to: '', subject: '', body: draft.body } : { kind: 'lark', to: '', body: draft.body })}>
          <option value="mail">Apple Mail</option><option value="lark">飞书</option>
        </select>
      </label>}
      {draft.kind === 'mail' ? <>
        {showAddress && <label>发件地址（多个地址时填写）<input type="email" aria-invalid={badFrom} maxLength={254}
          value={draft.from ?? ''} disabled={busy} onChange={event => edit({ ...draft, from: event.target.value || undefined })} /></label>}
        {(showAddress || !card.draft.to || !validTo) && <label>收件人邮箱<input type="email" aria-invalid={badAddress} maxLength={254} value={draft.to} disabled={busy}
          onChange={event => edit({ ...draft, to: event.target.value })} /></label>}
        {(showAddress || card.draft.kind !== 'mail' || !card.draft.subject || !draft.subject) && <label>主题<input maxLength={companionOutgoingSubjectLimit}
          value={draft.subject} disabled={busy} onChange={event => edit({ ...draft, subject: event.target.value })} /></label>}
      </> : (showAddress || !validTo || !outgoing.larkChats.includes(card.draft.to)) && <label>收件会话
        <select value={validTo ? draft.to : ''} disabled={busy} onChange={event => edit({ ...draft, to: event.target.value })}>
          <option value="" disabled>请选择收件会话</option>
          {outgoing.larkChats.map(chat => <option value={chat} key={chat}>{chat}</option>)}
        </select>
      </label>}
      <textarea className="companion-outgoing-text" aria-label={draft.kind === 'mail' ? '邮件正文' : '消息正文'}
        rows={3} autoFocus={!!panel} value={draft.body} maxLength={companionOutgoingBodyLimit} disabled={busy}
        onChange={event => edit({ ...draft, body: event.target.value })} />
    </div>
    {(badAddress || badFrom) && <p className="companion-outgoing-error" role="alert">
      {badAddress ? '请填写一个完整的收件人邮箱。' : '请检查发件地址或留空。'}</p>}
    {instruction !== undefined && <div className="companion-outgoing-revise">
      <label>想怎么改？<input autoFocus maxLength={1000} value={instruction} disabled={busy}
        onChange={event => setInstruction(event.target.value)} /></label>
      <p>仅向当前主对话模型发送正文和修改要求。</p>
      <div className="companion-outgoing-actions">
        <button type="button" className="companion-button" disabled={busy} onClick={() => setInstruction(undefined)}>取消</button>
        <button type="button" className="companion-button is-primary" disabled={blocked || !instruction.trim()}
          onClick={() => execute({ op: 'outgoingRevise', body: draft.body, instruction, location }, next => {
            const body = next.outgoing?.revisionText;
            if (!body) throw Error('暂未收到改稿。');
            setUndo(draft.body);
            setEdits({ draft: { ...draft, body }, version: location.version });
            setInstruction(undefined);
          })}>{pending === 'outgoingRevise' ? '正在改写…' : '请助理改写'}</button>
      </div>
    </div>}
    {!available && <p>{channel[draft.kind]} 未连接，请在「应用与服务」中授权。</p>}
    <footer>
      {instruction === undefined && <button type="button" className="companion-button is-link" disabled={blocked}
        onClick={() => undo ? edit({ ...draft, body: undo }) : setInstruction('改得更简洁，保留重要细节。')}>
        {undo ? '撤回改写' : '让助理改'}</button>}
      <div className="companion-outgoing-actions">
        <button className="companion-button" type="button" disabled={blocked || badAddress || badFrom}
          onClick={save}>{missing ? '先存草稿' : !card.draft.to && draft.kind === 'mail' ? '补充地址' : '保存'}</button>
        <button className="companion-button is-primary" type="button"
          disabled={blocked || !available || missing || badFrom || instruction !== undefined || (!!saved?.needsUpdate && !edits && !card.revisionId)}
          onClick={() => execute({ op: 'outgoingPreview', location, draft }, () => {
            setPanel(undefined); setEdits(undefined); setUndo(undefined);
          })}>{pending === 'outgoingPreview' ? '核对发件账户…' : '核对发送内容'}</button>
      </div>
    </footer>
    {issue}
  </div>;
  return <section ref={surface} className="companion-outgoing" aria-label="消息草稿" aria-busy={busy}>
    {tracking}
    {panel ? <>
      <div className="companion-outgoing-card">
        <header><h3>正在编辑</h3></header>
        <Letter draft={draft} />
        <button className="companion-button is-link" type="button" onClick={shrink}>收回主对话</button>
      </div>
      {createPortal(<aside className="companion-outgoing companion-outgoing-panel" aria-label="右侧编辑消息草稿"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); shrink(); }
        }}>{editor}</aside>, panel)}
    </> : editor}
  </section>;
}

export const OutgoingContext = createContext<(Props & { cards: Map<string, OutgoingCardData> }) | undefined>(undefined);

/** Keep the original transcript available for quotation and review. Local
 * changes do not rewrite the chat log, become a prompt, or change a report. */
export function OutgoingReply({ id, children }: { id: string; children?: ReactNode }) {
  const context = useContext(OutgoingContext);
  const card = context?.cards.get(id);
  if (!context || !card) return children;
  return <>
    {card.introduction && <p className="companion-outgoing-intro">{card.introduction}</p>}
    {children && <details className="companion-outgoing-origin"><summary>查看助理原文</summary>{children}</details>}
    <CompanionOutgoing key={context.view.owner + ':' + id} card={card} view={context.view} run={context.run} />
  </>;
}
