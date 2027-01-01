import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { outgoingRecipient, outgoingVersion, receiptPending, type OutgoingCardData } from './outgoing-drafts';
import { Icon } from '../../renderer/Icons';
import type { CompanionRun, CompanionView } from '../companion-contract';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, inquiryAnchor, outgoingEmail, outgoingSentScope, type CompanionOutgoingCommand, type CompanionOutgoingDraft,
  type CompanionOutgoingKind, type CompanionOutgoingReceipt,
} from '../companion-outgoing-contract';
import { errorText } from './personal-bridge';
import { OutgoingBody, OutgoingRevision, outgoingBodyChange } from './OutgoingRevision';

const channel: Record<CompanionOutgoingKind, string> = { mail: 'Apple Mail', lark: '飞书' };
const label: Record<CompanionOutgoingReceipt['status'], string> = {
  sending: '正在提交', accepted: '飞书已接收', queued: 'Apple Mail 已接手 · 待核实',
  unknown: '发送待核实', rejected: '未发送',
};
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function Sender({ kind, sender, label, direct }: {
  kind: CompanionOutgoingKind; sender?: string; label: string; direct?: boolean;
}) {
  const name = kind === 'lark' && (label === sender || /^(?:ou|on|oc)_[\w-]+$/u.test(label)) ? '' : label;
  return <>{direct && kind === 'lark' ? '飞书单聊' : channel[kind]}{name && name !== channel[kind] && <> · <bdi>{name}</bdi></>}
    {kind === 'mail' && sender && label !== sender && <> · <bdi>{sender}</bdi></>}</>;
}

function Receipt({ item, mailScope, busy, run, fallback, inquiry }: {
  mailScope?: string;
  fallback?: CompanionOutgoingReceipt['submission'];
  inquiry?: boolean;
  item: CompanionOutgoingReceipt; busy: boolean; run: (command: CompanionOutgoingCommand) => void;
}) {
  const waiting = receiptPending(item);
  const mail = item.kind === 'mail';
  const verified = item.verification === 'missing' || item.verification === 'matching';
  const canVerify = !item.verificationBlocked && !verified && (!mail || outgoingSentScope(mailScope));
  const record = item.submission ?? fallback;
  const draft = record?.draft;
  const subject = draft?.kind === 'mail' ? draft.subject : '飞书消息';
  const version = outgoingVersion(record?.version);
  const to = draft && outgoingRecipient(draft, record?.recipient);
  const firstLine = Array.from(draft?.body.split(/\r?\n/u).find(line => line.trim())?.trim() ?? '');
  const summary = record?.summary || firstLine.slice(0, 120).join('') + (firstLine.length > 120 ? '…' : '');
  const status = item.stopped ? '已停止跟进' : item.verification === 'missing' ? '未找到记录 · 发送未知' :
    item.verification === 'matching' ? '已找到发送记录 · 送达未知' : label[item.status];
  return <article className="companion-outgoing-receipt">
    <header>
      <h3>{draft ? <><bdi>{!mail && record?.recipient ? record.recipient : subject}</bdi>
        {version && <> · {version}</>}</> : channel[item.kind]}</h3>
      <span className="companion-outgoing-state" role="status">{status}</span>
    </header>
    {to && mail && !inquiry && <p className="companion-outgoing-recipient">发给 <bdi>{to}</bdi>{draft?.kind === 'lark' && record?.recipient && ' · 飞书单聊'}</p>}
    {summary && <p className="companion-outgoing-summary">{summary}</p>}
    <div className="companion-outgoing-receipt-meta">
      {record?.senderLabel && <Sender kind={item.kind} sender={record.sender} label={record.senderLabel} />}
      {inquiry && !mail && record?.sender && record.sender !== record.senderLabel && <bdi>{record.sender}</bdi>}
      {draft && <details className="companion-outgoing-origin companion-outgoing-submission">
        <summary>{waiting ? '提交原文' : '发送原文'}</summary>
        <time dateTime={new Date(item.at).toISOString()}>{timestamp.format(item.at)}</time>
        <OutgoingBody text={draft.body} />
      </details>}
      {!draft && <time dateTime={new Date(item.at).toISOString()}>{timestamp.format(item.at)}</time>}
    </div>
    {inquiry && to && draft && <p className="companion-outgoing-recipient">发给 <bdi>{to}</bdi>
      {!mail && draft.to !== to && <> · <bdi>{draft.to}</bdi></>}</p>}
    {item.checkedAt !== undefined && <p>上次核对 <time dateTime={new Date(item.checkedAt).toISOString()}>{timestamp.format(item.checkedAt)}</time></p>}
    {waiting && !item.stopped && item.verificationBlocked && <p>核对权限已变更</p>}
    {waiting && !item.stopped && canVerify && <p>{mail
      ? <>核对范围 <bdi>{mailScope}</bdi></>
      : '核对范围 原会话 · 提交后 2 分钟'}</p>}
    {waiting && !item.stopped && !item.verificationBlocked && mail && !outgoingSentScope(mailScope) &&
      !verified &&
      <p>在「应用与服务」选已发送邮箱</p>}
    {waiting && item.verification === 'unavailable' && <p>核对失败</p>}
    {waiting && !item.stopped && <div className="companion-outgoing-actions">
      {(!verified || (inquiry && item.verificationBlocked)) && <button type="button" className="companion-button is-primary" disabled={busy || !canVerify}
        onClick={() => run({ op: 'outgoingVerify', id: item.id })}>允许核对一次</button>
      }
      <button type="button" className="companion-button is-plain" disabled={busy}
        onClick={() => run({ op: 'outgoingStop', id: item.id })}>停止核对</button>
    </div>}
  </article>;
}

type Props = {
  view: CompanionView; run: CompanionRun; card?: OutgoingCardData; onEdit?: () => void; onCancel?: () => void;
  reviewDetails?: ReactNode; receiptExtra?: (receiptId: string) => ReactNode;
};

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

function Letter({ draft, recipient }: { draft: CompanionOutgoingDraft; recipient?: string }) {
  return <>
    <dl className="companion-outgoing-fields">
      {draft.kind === 'mail' && draft.from && <><dt>发件地址</dt><dd><bdi>{draft.from}</bdi></dd></>}
      {draft.to && <><dt>收件人</dt><dd><bdi>{outgoingRecipient(draft, recipient)}</bdi></dd></>}
      {draft.kind === 'mail' && draft.subject && <><dt>主题</dt><dd>{draft.subject}</dd></>}
    </dl>
    <OutgoingBody text={draft.body} />
  </>;
}

function originalSubmission(outgoing: NonNullable<CompanionView['outgoing']>, anchor: string) {
  const saved = outgoing.drafts?.find(draft => draft.anchor === anchor);
  return outgoing.receipts.find(item => item.submission?.anchor === anchor || item.id === saved?.receipt);
}

function previousSubmission(outgoing: NonNullable<CompanionView['outgoing']>, id: string): CompanionOutgoingReceipt['submission'] {
  const saved = outgoing.drafts?.find(draft => draft.receipt === id);
  if (saved) return {
    draft: saved.draft, version: saved.displayVersion, recipient: saved.recipient?.label,
    sender: saved.submittedBy?.sender ?? '', senderLabel: saved.submittedBy?.label ?? '',
  };
}

function CorrectionSource({ source }: { source?: CompanionOutgoingReceipt }) {
  if (!source) return null;
  const caption = <>原消息{source.submission?.version ? ` · ${outgoingVersion(source.submission.version)}` : ''} · {label[source.status]}</>;
  return source.submission ? <details className="companion-outgoing-origin companion-outgoing-context">
    <summary>{caption}</summary>
    <OutgoingBody text={source.submission.draft.body} />
  </details> : <p className="companion-outgoing-context">{caption}</p>;
}

function sameDraft(left: CompanionOutgoingDraft, right?: CompanionOutgoingDraft) {
  if (!right || left.kind !== right.kind || left.to !== right.to || left.body !== right.body) return false;
  return left.kind === 'lark' || (right.kind === 'mail' && left.subject === right.subject && left.from === right.from);
}

/** Only the matching reply can show a confirm button. The composer retains
 * access to historical receipts (including receipts with no reply anchor). */
export function CompanionOutgoing({ view, run, card, onEdit, onCancel, reviewDetails, receiptExtra }: Props) {
  const [local, setEdits] = useState<{ draft: CompanionOutgoingDraft; version: number }>();
  const edits = local && !sameDraft(local.draft, card?.draft) ? local.draft : undefined;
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
  const conflict = candidate?.fromDialogue && (edits || instruction !== undefined) ? candidate.id : undefined;
  const preview = conflict ? undefined : candidate;
  const notice = outgoing?.reviewNotice?.anchor === card?.id ? outgoing?.reviewNotice : undefined;
  const focus = preview?.fromDialogue ? preview.id : notice?.id;
  const lastRevision = useRef(card?.revisionId);
  const surface = useRef<HTMLElement>(null);
  const expires = preview?.expires;
  const cardVersion = card?.saved?.version ?? 0;
  const verified = card?.saved?.requiresVerifiedRecipient || card?.requiresVerifiedRecipient;
  const options = outgoing?.recipientChoices?.anchor === card?.id ? outgoing?.recipientChoices?.options : undefined;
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
    setError('先保存当前修改');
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
      if (alive.current) done?.(next);
      parentDone?.();
    }).catch(cause => {
      if (alive.current) setError(errorText(cause));
    }).finally(() => {
      inFlight.current = false;
      if (alive.current) setPending(undefined);
    });
  }

  const issue = error && !(card?.saved?.privacy?.blocked && error.includes('入场码')) &&
    <p className="companion-outgoing-error" role="alert">{error}</p>;
  const reminder = notice && !card?.receipt && !preview && <p role="status" className="companion-outgoing-error">{notice.text}</p>;
  const correctionOf = card?.saved?.correctionOf;
  const correction = correctionOf ? originalSubmission(outgoing, correctionOf) : undefined;
  if (preview) {
    const version = outgoingVersion(preview.displayVersion);
    const revision = preview.revision ?? card?.saved?.revision;
    const canRestore = !!revision?.canRestore && revision.previous.body !== preview.draft.body;
    const privacy = preview.privacy;
    const reviewState = expired ? '预览已过期' : privacy?.blocked ? version : [version, '待确认'].filter(Boolean).join(' · ');
    const previous = revision?.previous;
    const legacyTarget = !verified && preview.draft.kind === 'lark' ?
      (view.contactChoices?.find(choice => choice.target.object === preview.draft.to)?.label || preview.draft.to) : undefined;
    const recipient = outgoingRecipient(preview.draft, preview.addressee || legacyTarget);
    const change = previous && !privacy?.blocked ? outgoingBodyChange(previous.body, preview.draft.body) : undefined;
    const location = card && { anchor: card.id, version: cardVersion };
    return <section ref={surface} className="companion-outgoing" aria-label="核对发送内容" aria-busy={busy}>
    <div className={`companion-outgoing-card companion-outgoing-review${correctionOf ? " companion-outgoing-correction" : ""}`} id={region}>
      <header>
        <h3>{correctionOf ? '更正发给' : '发送给'} <bdi>{preview.addressee || recipient}</bdi></h3>
        {correctionOf ? <span className="companion-outgoing-state">
          <Sender kind={preview.draft.kind} label={preview.senderLabel} sender={preview.sender} direct/>
        </span> : reviewState && <span className="companion-outgoing-state">{reviewState}</span>}
      </header>
      <CorrectionSource source={correction} />
      <dl className="companion-outgoing-fields">
        {preview.addressee && preview.draft.kind === 'mail' && <><dt>收件地址</dt><dd><bdi>{recipient}</bdi></dd></>}
        {!correctionOf && preview.addressee && verified && preview.draft.kind === 'lark' && <><dt>收件方式</dt><dd>飞书单聊</dd></>}
        {!correctionOf && <><dt>发送账号</dt><dd><Sender kind={preview.draft.kind} label={preview.senderLabel} sender={preview.sender} /></dd></>}
        {correctionOf && expired && <><dt>状态</dt><dd>{reviewState}</dd></>}
        {preview.draft.kind === 'mail' && <><dt>主题</dt><dd>{preview.draft.subject}</dd></>}
      </dl>
      {!privacy?.blocked && (reviewDetails ?? (previous && <OutgoingRevision previous={previous} draft={preview.draft}
        currentName={preview.addressee} body={change} />))}
      <OutgoingBody text={preview.draft.body} change={change} />
      <footer>
        <span>{privacy?.blocked ? <strong className="companion-outgoing-error" role="status">入场码待核对</strong> :
          (privacy ? '纯文字 · 不含入场码' : correctionOf ? '不附带文件' : '纯文字')}{!expired && <> · <time dateTime={new Date(preview.expires).toISOString()}>
          {timestamp.format(preview.expires)} 截止</time></>}</span>
        <div className="companion-outgoing-actions">
          {card && <button className="companion-button is-plain" type="button" disabled={busy} onClick={() =>
            execute({ op: 'outgoingCancel', id: preview.id }, undefined, onCancel)}>取消</button>}
          {canRestore && location && <button className="companion-button is-plain" type="button" disabled={busy}
            onClick={() => execute({ op: 'outgoingRestore', location }, () => { setEdits(undefined); setUndo(undefined); })}>找回旧文字</button>}
          <button className="companion-button" type="button" disabled={busy} onClick={() =>
            execute({ op: 'outgoingCancel', id: preview.id }, () => {
              setEdits(undefined);
            }, onEdit)}>{card ? '返回修改' : '取消'}</button>
          {!privacy?.blocked && <button className="companion-button is-primary" type="button" disabled={busy || expired} onClick={() =>
            execute({ op: 'outgoingConfirm', id: preview.id }, () => { setEdits(undefined); })}>
            {pending === 'outgoingConfirm' ? '处理中…' : correctionOf ? '确认发送更正' : '确认发送这一次'}
          </button>}
        </div>
      </footer>
      {reminder}{issue}
    </div>
  </section>;
  }

  if (!card) {
    const unsettled = outgoing.receipts.filter(item => !item.stopped && receiptPending(item));
    const priority = unsettled[0];
    if (!outgoing.receipts.length) return reminder || null;
    return <section className="companion-outgoing" aria-label="外发回执" aria-busy={busy}>
      {reminder}
      {priority && <Receipt item={priority} fallback={previousSubmission(outgoing, priority.id)} mailScope={outgoing.mailScope} busy={busy} run={execute} />}
      {(!priority || outgoing.receipts.length > 1) && <button className="companion-button is-plain" type="button" aria-controls={region}
        aria-expanded={showReceipts} disabled={busy} onClick={() => { setError(''); setShowReceipts(!showReceipts); }}>
        {unsettled.length > 1 ? `外发回执 · ${unsettled.length} 条待核实` : '外发回执'}
      </button>}
      {showReceipts && <div className="companion-outgoing-ledger" id={region} aria-live="polite">
        {outgoing.receipts.filter(item => item.id !== priority?.id).map(item =>
          <Receipt key={item.id} item={item} fallback={previousSubmission(outgoing, item.id)} mailScope={outgoing.mailScope} busy={busy} run={execute} />)}
      </div>}
      {issue}
    </section>;
  }

  const { receipt, saved } = card;
  const location = { anchor: card.id, version: saved?.version ?? 0 };
  const concurrentEdit = edits && local?.version !== location.version;
  const draft = edits ?? card.draft;
  const available = outgoing.available.includes(draft.kind);
  const selectedName = saved && draft.to === saved.draft.to ? saved.recipient?.label : undefined;
  const recipientName = selectedName || (!verified && draft.kind === 'lark' ?
    view.contactChoices?.find(choice => choice.target.object === draft.to)?.label : undefined);

  const legacyLark = draft.kind === 'lark' && !verified && !!draft.to;
  const validTo = draft.kind === 'lark' ? outgoing.larkChats.includes(draft.to) && (!verified || !!recipientName) : !!outgoingEmail(draft.to.trim());
  const badAddress = draft.kind === 'mail' && !!draft.to.trim() && !validTo;
  const badFrom = draft.kind === 'mail' && !!draft.from?.trim() && !outgoingEmail(draft.from.trim());
  const missing = !validTo || (draft.kind === 'mail' && !draft.subject.trim());
  const title = correctionOf ? (recipientName ? `给${recipientName}的更正` : '更正草稿') :
    (draft.kind === 'mail' && draft.subject) || (draft.kind === 'mail' ? '邮件草稿' : '飞书消息草稿');
  const version = outgoingVersion(saved?.displayVersion);
  const blockedPrivacy = saved?.privacy?.blocked;
  const rejected = receipt?.status === 'rejected';
  const canRestore = !!saved?.revision?.canRestore && saved.revision.previous.body !== draft.body;
  const blocked = busy || !!concurrentEdit || !draft.body.trim();
  const save = () => execute({ op: 'outgoingSave', draft, location }, () => {
    setEdits(undefined);
    setShowAddress(false);
  });
  const tracking = receipt && <Receipt item={receipt} fallback={previousSubmission(outgoing, receipt.id)}
    mailScope={outgoing.mailScope} busy={busy} run={execute} inquiry={!!saved?.inquiryRevision} />;
  if (saved?.inquiryRevision && rejected) return tracking;
  if (receipt && !rejected) return <section ref={surface} className="companion-outgoing" aria-label="本次发送回执" aria-busy={busy}>
    {tracking}{issue}
    {!saved?.inquiryRevision && receiptExtra?.(receipt.id)}
  </section>;
  function edit(next: CompanionOutgoingDraft) {
    setEdits({ draft: next, version: concurrentEdit && local ? local.version : location.version });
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
      <h3>{card.addressee && !validTo ? `给${card.addressee}` : title}{version && ` · ${version}`}</h3>
      <div className="companion-outgoing-actions">
        <span className="companion-outgoing-state" role="status">{rejected ? `${channel[draft.kind]}未发出` : state}</span>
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
    <CorrectionSource source={correction} />
    {available && !missing && !saved?.needsUpdate && reminder}
    {saved?.needsUpdate && <p role="status">旧确认已失效</p>}
    {blockedPrivacy && <p className="companion-outgoing-error" role="status">入场码待核对</p>}
    {concurrentEdit && <div className="companion-outgoing-conflict">
      <details>
        <summary>查看新版</summary>
        <Letter draft={card.draft} recipient={saved?.recipient?.label} />
        <div className="companion-outgoing-actions">
          <button type="button" className="companion-button" disabled={busy}
            onClick={() => { setEdits(undefined); setUndo(undefined); setInstruction(undefined); }}>使用新版</button>
          <button type="button" className="companion-button" disabled={busy}
            onClick={() => setEdits({ draft, version: location.version })}>保留我的修改</button>
        </div>
      </details>
    </div>}
    {!concurrentEdit && edits && card.revisionId && <p role="status">对话中有新版</p>}
    <div className="companion-outgoing-contact">
      {!showAddress && <span>{channel[draft.kind]}
        {draft.kind === 'mail' && draft.from && <> · <bdi>{draft.from}</bdi></>}
        {validTo && <> · <bdi>{outgoingRecipient(draft, recipientName || (legacyLark ? draft.to : undefined))}</bdi></>}</span>}
      <button className="companion-button is-link" type="button" disabled={busy}
        onClick={() => setShowAddress(!showAddress)}>{showAddress ? '收起' : validTo && draft.kind === 'lark' ? '换人' : '修改收件方式'}</button>
    </div>
    {!blockedPrivacy && !edits && (reviewDetails ?? (saved?.revision && <OutgoingRevision previous={saved.revision.previous}
      draft={draft} currentName={recipientName} body={outgoingBodyChange(saved.revision.previous.body, draft.body)} />))}
    <div className="companion-outgoing-form">
      {showAddress && !verified && !correctionOf && <label>发送渠道
        <select value={draft.kind} disabled={busy} onChange={event => edit(event.target.value === 'mail'
          ? { kind: 'mail', to: '', subject: '', body: draft.body } : { kind: 'lark', to: '', body: draft.body })}>
          <option value="mail">Apple Mail</option><option value="lark">飞书</option>
        </select>
      </label>}
      {draft.kind === 'mail' && <>
        {showAddress && <label>发件地址<input type="email" aria-invalid={badFrom} maxLength={254}
          value={draft.from ?? ''} disabled={busy} onChange={event => edit({ ...draft, from: event.target.value || undefined })} /></label>}
        {(showAddress || !card.draft.to || !validTo) && <label>收件人邮箱<input type="email" aria-invalid={badAddress} maxLength={254} value={draft.to} disabled={busy}
          onChange={event => edit({ ...draft, to: event.target.value })} /></label>}
        {(showAddress || card.draft.kind !== 'mail' || !card.draft.subject || !draft.subject) && <label>主题<input maxLength={companionOutgoingSubjectLimit}
          value={draft.subject} disabled={busy} onChange={event => edit({ ...draft, subject: event.target.value })} /></label>}
      </>}
      {draft.kind === 'lark' && !legacyLark && (showAddress || !validTo) && <fieldset className="companion-outgoing-contacts">
        <legend>{card.addressee ? `选择${card.addressee}` : '收件人'}</legend>
        {options?.length ? options.map(option => <button type="button" className="companion-button" key={option.id}
          disabled={busy || !!concurrentEdit || !draft.body.trim()} onClick={() => {
            execute({ op: 'outgoingChooseRecipient', location, id: option.id, draft }, () => {
              setShowAddress(false); setEdits(undefined);
            });
          }}><bdi>{option.label}</bdi>{option.detail && <small>{option.detail}</small>}</button>) :
          options && <p role="status">未找到单聊</p>}
        {!options?.length && available && <button type="button" className="companion-button is-link" disabled={busy}
          onClick={() => execute({ op: 'outgoingFindRecipients', location })}>{pending === 'outgoingFindRecipients' ? '正在查找…' : '查找收件人'}</button>}
      </fieldset>}
      {legacyLark && (showAddress || !validTo) && <label>收件会话
        <select value={validTo ? draft.to : ''} disabled={busy} onChange={event => edit({ ...draft, to: event.target.value })}>
          <option value="" disabled>请选择收件会话</option>
          {outgoing.larkChats.map(chat => <option value={chat} key={chat}>{view.contactChoices?.find(choice => choice.target.object === chat)?.label || chat}</option>)}
        </select>
      </label>}
      <textarea className="companion-outgoing-text" aria-label={draft.kind === 'mail' ? '邮件正文' : '消息正文'}
        rows={3} autoFocus={!!panel} value={draft.body} maxLength={companionOutgoingBodyLimit} disabled={busy}
        onChange={event => edit({ ...draft, body: event.target.value })} />
    </div>
    {(badAddress || badFrom) && <p className="companion-outgoing-error" role="alert">
      {badAddress ? '收件人邮箱无效' : '发件地址无效'}</p>}
    {instruction !== undefined && <div className="companion-outgoing-revise">
      <label>修改要求<input autoFocus maxLength={1000} value={instruction} disabled={busy}
        onChange={event => setInstruction(event.target.value)} /></label>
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
    {!available && <p>{channel[draft.kind]}未连接</p>}
    <footer>
      {instruction === undefined && <button type="button" className="companion-button is-link" disabled={blocked}
        onClick={() => undo ? edit({ ...draft, body: undo }) : setInstruction('改得更简洁，保留重要细节。')}>
        {undo ? '撤回改写' : '让助理改'}</button>}
      <div className="companion-outgoing-actions">
        {canRestore && <button className="companion-button is-plain" type="button" disabled={blocked || !!edits}
          onClick={() => execute({ op: 'outgoingRestore', location })}>找回旧文字</button>}
        {correctionOf && <button className="companion-button is-plain" type="button" disabled={busy}
          onClick={() => execute({ op: 'outgoingDiscardCorrection', location })}>放弃更正</button>}
        <button className="companion-button" type="button" disabled={blocked || badAddress || badFrom}
          onClick={save}>{missing || rejected ? '只存草稿' : '保存'}</button>
        {(!rejected || available) && <button className="companion-button is-primary" type="button"
          disabled={blocked || !available || missing || badFrom || instruction !== undefined || ((!!saved?.needsUpdate || blockedPrivacy) && !edits && !card.revisionId)}
          onClick={() => execute({ op: 'outgoingPreview', location, draft }, () => {
            setPanel(undefined); setEdits(undefined); setUndo(undefined);
          })}>{pending === 'outgoingPreview' ? '正在打开…' : rejected && !edits ? `重新核对${version}` : '核对发送内容'}</button>}
      </div>
    </footer>
    {issue}
  </div>;
  return <section ref={surface} className="companion-outgoing" aria-label="消息草稿" aria-busy={busy}>
    {panel ? <>
      <div className="companion-outgoing-card">
        <header><h3>正在编辑</h3></header>
        <Letter draft={draft} recipient={recipientName} />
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
    {children && <details className="companion-outgoing-origin"><summary>查看助理原文</summary>{children}</details>}
    <CompanionOutgoing key={context.view.owner + ':' + id} card={card} view={context.view} run={context.run} receiptExtra={context.receiptExtra} />
  </>;
}
