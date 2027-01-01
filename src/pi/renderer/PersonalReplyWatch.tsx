import { useState } from 'react';
import type { CompanionCommand, CompanionRun, CompanionView } from '../companion-contract';
import type { ReplyWatchCommand, ReplyWatchView } from '../companion-reply-watches';
import { companionOutgoingBodyLimit } from '../companion-outgoing-contract';
import { localDate } from '../companion-reply-intent';
import { CompanionInquiryOutgoing } from './CompanionOutgoing';
import './PersonalReplyWatch.css';

type Props = {
  view: CompanionView;
  run: CompanionRun;
  receiptId: string;
};
const time = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const localInput = (at?: number) => at ? localDate(at) + 'T' + clock.format(at) : '';
const channel = { mail: '邮件', lark: '飞书单聊' };
const pauseReason = new Map([
  ['资料范围或授权已变化，请重新确认跟进范围。', '资料范围或授权已变更'],
  ['本机已锁定，请解锁后恢复。', '本机已锁定'],
  ['你已暂停这件事。', ''],
]);

const button = 'companion-button';
const primary = button + ' is-primary';
const plain = button + ' is-plain';

function Followup({ item, view, run }: Omit<Props, 'receiptId'> & { item: ReplyWatchView }) {
  const [editDeadline, setEditDeadline] = useState<string>();
  const [draft, setDraft] = useState<{ revision: string; body: string; edit: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { deadline, recipient, correction, inquiryAnchor, inquiryRevision } = item;
  const saved = view.outgoing?.drafts?.find(value => value.anchor === inquiryAnchor);
  const receipt = saved?.receipt ? view.outgoing?.receipts.find(value => value.id === saved.receipt) : undefined;
  const submitted = !!saved?.receipt && receipt?.status !== 'rejected';
  const obsolete = !submitted && !!(saved?.needsUpdate || saved?.inquiryRevision && saved.inquiryRevision !== inquiryRevision ||
    draft && draft.revision !== inquiryRevision);
  const reviewing = inquiryAnchor && inquiryAnchor === view.outgoing?.preview?.anchor;
  const editing = draft?.revision === inquiryRevision ? draft : undefined;
  const proposed = !obsolete && saved?.draft.body || correction?.body;
  const cutoff = correction?.cutoff;
  const currentDeadline = editDeadline === undefined ? deadline : new Date(editDeadline).getTime();
  const expired = !!deadline && deadline <= Date.now();
  const state = expired && ['waiting', 'received', 'reschedule', 'paused'].includes(item.state) ? 'expired' : item.state;
  const open = ['waiting', 'received', 'reschedule', 'paused'].includes(state);
  const canCorrect = state === 'reschedule' && !!inquiryAnchor && !!inquiryRevision && !submitted && !reviewing;
  async function perform(command: CompanionCommand, done?: () => void) {
    setBusy(true);
    setError('');
    try { await run(command); done?.(); }
    catch (issue) { setError(issue instanceof Error ? issue.message : '无法更新跟进。'); }
    finally { setBusy(false); }
  }
  function act(action: ReplyWatchCommand['action']) {
    const entry = { op: 'replyWatch' as const, id: item.id, version: item.version };
    if (action === 'allow') {
      if (currentDeadline && currentDeadline > Date.now())
        void perform({ ...entry, action, deadline: currentDeadline }, () => setEditDeadline(undefined));
    } else {
      void perform({ ...entry, action }, () => setEditDeadline(undefined));
    }
  }
  function showDraft(edit: boolean) {
    if (proposed && inquiryRevision) setDraft({ revision: inquiryRevision, body: proposed, edit });
  }
  function review() {
    if (!editing || !inquiryAnchor || !inquiryRevision || !canCorrect) return;
    void perform({
      op: 'outgoingInquiry', location: { anchor: inquiryAnchor, version: saved?.version ?? 0 },
      revision: inquiryRevision, body: editing.body, review: true,
    });
  }
  const isAgreed = state === 'agreed';
  const showActions = canCorrect && !editing;
  const stop = open && <button type="button" className={plain} disabled={busy} onClick={() => act('stop')}>停止跟进</button>;
  const reason = item.reason && (pauseReason.get(item.reason) ?? item.reason);
  return <section className="personal-reply-watch" aria-label="邀约跟进" aria-busy={busy}>
    {state === 'offer' ? <>
      <h3>跟进本次邀约</h3>
      <dl className="personal-reply-watch__scope">
        <dt>收件人</dt><dd>{recipient}{recipient === channel[item.kind] ? '' : ' · ' + channel[item.kind]}</dd>
        <dt>截止</dt><dd>
          {editDeadline !== undefined || !deadline ? <input type="datetime-local" aria-label="截止"
            value={editDeadline ?? ''} disabled={busy} onChange={event => setEditDeadline(event.currentTarget.value)}/>
            : <time dateTime={new Date(deadline).toISOString()}>{time.format(deadline)}</time>}
        </dd>
      </dl>
      <div className="personal-reply-watch__actions">
        <button type="button" className={primary} disabled={busy || !currentDeadline || currentDeadline <= Date.now()} onClick={() => act('allow')}>{view.outgoing?.automatic ? '开始跟进' : '允许跟进'}</button>
        {editDeadline === undefined && !!deadline && <button type="button" className={button} disabled={busy}
          onClick={() => setEditDeadline(localInput(deadline))}>修改时间</button>}
        <button type="button" className={plain} disabled={busy} onClick={() => act('decline')}>不用了</button>
      </div>
    </> : state === 'declined' ? <p>未开启跟进</p> : <>
      <header className="personal-reply-watch__header"><h3>{state === 'expired' ? item.title + ' · 尚未约好' : state === 'stopped' ? '已停止跟进' :
        state === 'paused' ? '已暂停跟进' : state === 'reschedule' && correction ? '改约 ' + correction.time :
        isAgreed ? '已约好' : state === 'received' ? '已回复 · 待确认' : '等' + recipient + '确认'}</h3>
        {state === 'reschedule' && cutoff && <span>{cutoff.label} {cutoff.action}</span>}
      </header>
      {isAgreed && item.appointment && <p role="status">{item.appointment}</p>}
      {state === 'expired' && deadline && <p>{time.format(deadline)} 截止</p>}
      {state === 'paused' && reason && <p>{reason}</p>}
      {state === 'reschedule' && (cutoff || item.quote) && <div className="personal-reply-watch__facts">
        {cutoff && <strong>{cutoff.gap > 0 ? '间隔 ' + cutoff.gap + ' 分钟' :
          cutoff.gap === 0 ? '没有余量' : '晚 ' + Math.abs(cutoff.gap) + ' 分钟'}</strong>}
        {item.quote && <details className="personal-reply-watch__quote">
          <summary>对方原话</summary>
          <blockquote>{item.quote}</blockquote>
        </details>}
      </div>}
      {item.quote && state !== 'paused' && state !== 'reschedule' && <blockquote>{item.quote}</blockquote>}
      {(obsolete || item.oldDraftStopped) && (!showActions || !correction) && <p role="status">旧稿已失效</p>}
      {open && state !== 'paused' && !item.quote && deadline && <time dateTime={new Date(deadline).toISOString()}>{time.format(deadline)} 截止</time>}
      {showActions && <div className="personal-reply-watch__actions personal-reply-watch__actions--reschedule">
        <button type="button" className={primary} disabled={busy} onClick={() => showDraft(false)}>看新草稿</button>
        <button type="button" className={button} disabled={busy} onClick={() => showDraft(true)}>换个时间</button>
        <button type="button" className={plain} disabled={busy} onClick={() => act('skip')}>暂不回复</button>
        {stop}
      </div>}
      {canCorrect && editing && <div className="personal-reply-watch__draft">
        <strong>给{recipient}</strong>
        {editing.edit ? <textarea rows={3} value={editing.body} aria-label="改约消息" disabled={busy}
          maxLength={companionOutgoingBodyLimit}
          onChange={event => setDraft({ ...editing, body: event.currentTarget.value })}/> : <p>{editing.body}</p>}
        <div className="personal-reply-watch__actions">
          <button type="button" className={primary} disabled={busy || !editing.body.trim()} onClick={review}>{view.outgoing?.automatic ? '发送' : '核对发送'}</button>
          {!editing.edit && <button type="button" className={button} disabled={busy}
            onClick={() => setDraft({ ...editing, edit: true })}>修改</button>}
          <button type="button" className={plain} disabled={busy} onClick={() => { setDraft(undefined); act('skip'); }}>暂不回复</button>
        </div>
      </div>}
      {inquiryAnchor && (reviewing || receipt) && <CompanionInquiryOutgoing view={view} run={run} anchor={inquiryAnchor}
        onEdit={() => setDraft(inquiryRevision && saved ? { revision: inquiryRevision, body: saved.draft.body, edit: true } : undefined)}
        onCancel={() => setDraft(undefined)}/>}
      <div className="personal-reply-watch__actions">
        {state === 'paused' && <button type="button" className={primary} disabled={busy} onClick={() => act('resume')}>恢复跟进</button>}
        {!showActions && stop}
        {state === 'expired' && <button type="button" className={button} disabled={busy} onClick={() => act('renew')}>继续跟进</button>}
      </div>
    </>}
    {error && <p className="companion-error" role="alert">{error}</p>}
  </section>;
}

export function PersonalReplyWatch({ view, run, receiptId }: Props) {
  const item = view.replyWatches?.find(watch => watch.receiptId === receiptId);
  return item ? <Followup key={view.owner + ':' + item.id} item={item} view={view} run={run}/> : null;
}
