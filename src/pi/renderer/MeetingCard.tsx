import { useState, type ReactNode } from 'react';
import type { MatterWatch, Meeting, MeetingParty, MeetingReply } from '../companion-contract';
import { meetingClock } from '../companion-meeting';
import { companionOutgoingBodyLimit } from '../companion-outgoing-contract';
import { CompanionInquiryOutgoing } from './CompanionOutgoing';
import { goalWhen } from './goal-proposal';
import { sameTarget, watchOptions, watchStates } from './personal-watch';
import { useWatchAction, watchUpdate, type WatchProps } from './PersonalWatch';

type MeetingProps = WatchProps & { watch: MatterWatch; meeting: Meeting };
type Action = ReturnType<typeof useWatchAction>;
const sources = { manual: '手动粘贴', mail: '邮件', lark: '飞书' };
const count = (n: number) => '零一两三四五六七八'[n] ?? String(n);
const period = (start: number, end: number) => meetingClock(start) + ' – ' + meetingClock(end);
const timed = (r?: MeetingReply): r is MeetingReply & { start: number; end: number } =>
  r?.start !== undefined && r.end !== undefined && r.end > r.start;

function Timeline({ meeting }: { meeting: Meeting }) {
  const ranges = meeting.parties.flatMap(p => timed(p.reply) ? [{ ...p, ...p.reply }] : []);
  if (ranges.length < 2) return null;
  const from = Math.min(...ranges.map(r => r.start));
  const to = Math.max(...ranges.map(r => r.end));
  const pct = (n: number) => (n * 100 / (to - from)) + '%';
  return <div className="meeting-timeline" aria-label="各方可用时间">
    <div className="meeting-axis" aria-hidden="true">
      <span>{meetingClock(from)}</span><span>{meetingClock(Math.floor((from + to) / 2))}</span><span>{meetingClock(to)}</span>
    </div>
    {ranges.map(p => <div className="meeting-slot" key={p.id} data-gap={meeting.askId === p.id || undefined}>
      <strong>{p.role}</strong>
      <div>
        <i style={{ left: pct(p.start - from), width: pct(p.end - p.start) }}/>
        <span>{period(p.start, p.end)}</span>
      </div>
    </div>)}
  </div>;
}

function ReplyEditor({ party, watch, action }: { party: MeetingParty; watch: MatterWatch; action: Action }) {
  const [edit, setEdit] = useState<{ text: string; version: number }>();
  const { act, pending } = action;
  const stale = !!edit && edit.version !== watch.version;
  const active = watch.state === 'active' && watch.deadline > Date.now();
  const revocable = !!party.target && !party.revoked;
  return <div className="meeting-update">
    {active && <textarea rows={2} value={edit?.text ?? ''} maxLength={2000} disabled={pending}
      aria-label={party.name + '的新原话'} placeholder="手动粘贴新原话"
      onChange={e => setEdit({ text: e.target.value, version: edit?.version ?? watch.version })}/>}
    {stale && <small role="status">安排已变化，请核对后重新粘贴。</small>}
    <div className="watch-actions">
      {active && <button className="companion-button" type="button"
        disabled={pending || !edit?.text.trim() || stale}
        onClick={() => void act({ ...watchUpdate(watch, 'reply'), partyId: party.id, quote: edit?.text.trim() },
          () => setEdit(undefined))}>更新原话</button>}
      {stale && <button className="companion-button" type="button" onClick={() => setEdit(undefined)}>清空输入</button>}
      {revocable && <button className="companion-button is-plain" type="button" disabled={pending}
        onClick={() => void act({ ...watchUpdate(watch, 'revoke'), partyId: party.id })}>撤回{party.name}的授权</button>}
    </div>
  </div>;
}

export function MeetingSummary({ meeting, expanded, editor, sourceName }: {
  meeting: Meeting; expanded: boolean; editor?: (p: MeetingParty) => ReactNode;
  sourceName?: (p: MeetingParty) => string | undefined;
}) {
  const { day, duration, start, end, gap, status, parties, askId } = meeting;
  const ask = parties.find(p => p.id === askId);
  const heading = status === 'aligned' && start !== undefined && end !== undefined
    ? period(start, end) + '，' + count(parties.length) + '方都可以'
    : status === 'pending' ? '还有时间待核对'
    : ask && gap ? (start !== undefined ? meetingClock(start) + ' 开始，' : '') + ask.role + '还差' +
      (gap === 30 ? '半小时' : gap + ' 分钟') : '时间有冲突，暂时凑不满 ' + duration + ' 分钟';
  return <>
    <small>{day} · {duration} 分钟</small>
    <h3 aria-live="polite">{heading}</h3>
    {!expanded ? <Timeline meeting={meeting}/> : <div className="meeting-replies">
      {parties.map(p => {
        const r = p.reply;
        const source = sourceName?.(p);
        const needsCheck = !timed(r);
        const asking = p.id === askId;
        return <details key={p.id}>
          <summary aria-label={p.name + ' · ' + p.role + (r ? '，查看原话' : '，待核对')}>
            <b aria-hidden="true">{Array.from(p.name)[0]}</b>
            <span><strong>{p.name} · {p.role}</strong>
              <small>{r ? sources[r.source] + ' · ' + new Date(r.at).toLocaleTimeString('zh-CN',
                { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : p.revoked ? '已撤权' : p.unavailable ? '读取失败' : '暂无原话'} ›</small>
            </span>
            <span>{timed(r) ? period(r.start, r.end) : r ? '时间不明确' : '—'}</span>
            <span data-warn={needsCheck || asking || undefined}>{needsCheck ? '待核对' : asking ? '需协调'
              : status === 'aligned' || ask ? '可以' : '有空'}</span>
          </summary>
          {source && !p.revoked && <small>{source} · 关注「{p.target?.filter}」</small>}
          {p.revoked && r && <small>自动跟进已撤权</small>}
          {r && <blockquote><small>{sources[r.source]} · {goalWhen(r.at)}</small>{r.quote}</blockquote>}
          {editor?.(p)}
        </details>;
      })}
    </div>}
    {status === 'aligned' && <p>时间可用，尚未预订。</p>}
  </>;
}

export function MeetingCard({ watch, meeting, view, run, onOpen }: MeetingProps & { onOpen: () => void }) {
  const action = useWatchAction({ view, run });
  const { act, pending, error } = action;
  const [expanded, expand] = useState(false);
  const [draftVersion, showDraft] = useState<number>();
  const [edit, setEdit] = useState<{ body: string; version: number; savedVersion: number }>();
  const anchor = 'meeting:' + watch.id;
  const outgoing = view.outgoing;
  const saved = outgoing?.drafts?.find(d => d.anchor === anchor);
  const savedVersion = saved?.version ?? 0;
  const stale = saved && saved.inquiryRevision !== String(watch.version);
  const staleEdit = edit && (edit.version !== watch.version || edit.savedVersion !== savedVersion);
  const current = !stale && saved ? saved.draft.body : meeting.body;
  const editing = !staleEdit && edit;
  const body = editing ? editing.body : current;
  const previous = staleEdit ? edit.body : stale ? saved.draft.body : undefined;
  const state = (watch.state === 'active' || watch.state === 'paused') && watch.deadline <= Date.now()
    ? 'expired' : watch.state;
  const active = state === 'active';
  const open = active || state === 'paused';
  const ask = meeting.parties.find(p => p.id === meeting.askId);
  const receipt = outgoing?.receipts.find(r => r.id === saved?.receipt);
  const submitted = !!saved?.receipt && receipt?.status !== 'rejected';
  const review = outgoing?.preview?.anchor === anchor && active && !stale && !submitted && !!meeting.deliverable;
  const draftAllowed = active && !!ask && !!meeting.body && !submitted && !review;
  const preview = draftAllowed && draftVersion === watch.version;
  const showRows = expanded || meeting.status !== 'conflict';
  const connected = meeting.deliverable && (ask?.target?.kind === 'lark' || ask?.target?.kind === 'mail') &&
    outgoing?.available.includes(ask.target.kind);
  const choices = view.contactChoices?.length ? watchOptions(view) : [];
  function sourceName({ target, sender }: MeetingParty) {
    if (target?.kind === 'mail') return sender ? '邮件 · ' + sender : '邮件';
    if (target?.kind !== 'lark') return;
    const contact = choices.some(choice => sameTarget(target, choice)) && view.contactChoices?.find(choice =>
      sameTarget(target, choice.target) && sender === choice.sender);
    return contact ? '飞书 · ' + contact.label : '飞书会话';
  }
  function change() {
    showDraft(watch.version);
    setEdit({ body: current ?? '', version: watch.version, savedVersion });
  }
  function save(confirm: boolean) {
    if (!preview || !body?.trim() || (confirm && !connected) || watch.deadline <= Date.now()) return;
    void act({ op: 'outgoingInquiry', location: { anchor, version: savedVersion }, revision: String(watch.version),
      body, review: confirm }, next => {
      const stored = next.outgoing?.drafts?.find(d => d.anchor === anchor);
      if (stored?.inquiryRevision !== String(watch.version) || stored.draft.body !== body.trim().replace(/\r\n?/g, '\n'))
        throw Error('这份询问已变化，请重新核对。');
      setEdit(undefined);
    });
  }
  return <section className="watch-panel meeting-card" aria-label="多方时间安排" aria-busy={pending}>
    <header><small>{watchStates[state]} · {goalWhen(watch.deadline)} 截止</small>
      <button className="companion-button is-link" type="button" onClick={onOpen}>查看跟进安排</button>
    </header>
    <MeetingSummary meeting={meeting} expanded={showRows} sourceName={sourceName}
      editor={open ? p => <ReplyEditor watch={watch} action={action} party={p}/> : undefined}/>
    {watch.reason && <small>{watch.reason}</small>}
    {open && !watch.targets.length && <small>仅手动更新原话。</small>}
    {draftAllowed && ask && !preview && <p>可以先问{ask.name}能否调整时间。</p>}
    {previous && !submitted && <details className="watch-history">
      <summary>{meeting.status === 'aligned' ? '时间已对齐，原询问无需发送' : '安排已变化，查看原草稿'}</summary>
      <blockquote>{previous}</blockquote>
    </details>}
    {review || saved?.receipt ? <CompanionInquiryOutgoing view={view} run={run} anchor={anchor}
      onEdit={change} onCancel={() => showDraft(undefined)}/> : null}
    {preview && ask && <section className="meeting-inquiry" aria-label="询问草稿">
      <strong>草稿 · 给{ask.name}（{ask.role}）</strong>
      {editing ? <textarea rows={4} aria-label="询问正文" value={editing.body}
        maxLength={companionOutgoingBodyLimit} disabled={pending}
        onChange={e => setEdit({ ...editing, body: e.target.value })}/> : <blockquote>{body}</blockquote>}
      {!connected && <small>{meeting.deliverable ? '未连接发送渠道，仅保留草稿。' : '未核实单人收件地址，仅保留草稿。'}</small>}
      <div className="watch-actions">
        {connected && <button type="button" className="companion-button is-primary"
          disabled={pending || !body?.trim()} onClick={() => save(true)}>准备发送</button>}
        {editing ? <button type="button" className="companion-button" disabled={pending || !body?.trim()}
          onClick={() => save(false)}>保存修改</button> :
          <button type="button" className="companion-button" disabled={pending} onClick={change}>改一下</button>}
        <button type="button" className="companion-button is-plain" disabled={pending}
          onClick={() => showDraft(undefined)}>暂时不用</button>
      </div>
    </section>}
    <div className="watch-actions">
      {meeting.status === 'conflict' && <button type="button"
        className={'companion-button' + (!showRows ? ' is-primary' : '')} aria-expanded={showRows}
        onClick={() => expand(!showRows)}>{showRows ? '看时间对照' : '看' + count(meeting.parties.length) + '人回复'}</button>}
      {showRows && draftAllowed && !preview && <button type="button" className="companion-button is-primary"
        onClick={() => showDraft(watch.version)}>看询问草稿</button>}
      {open && <>
        <button type="button" className="companion-button" disabled={pending}
          onClick={() => void act(watchUpdate(watch, 'handled'))}>我已处理</button>
        <button type="button" className="companion-button is-plain" disabled={pending}
          onClick={() => void act(watchUpdate(watch, 'stop'))}>停止跟进</button>
      </>}
    </div>
    {error && <p role="alert" className="companion-error">{error}</p>}
  </section>;
}
