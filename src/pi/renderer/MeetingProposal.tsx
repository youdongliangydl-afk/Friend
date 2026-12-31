import { useState, type ComponentProps } from 'react';
import type { Meeting, MeetingInput, MeetingPartyInput, WatchTarget } from '../companion-contract';
import { outgoingSentScope } from '../companion-outgoing-contract';
import { previewMeeting } from '../companion-meeting';
import { goalDateField, goalWhen } from './goal-proposal';
import { errorText } from './personal-bridge';
import { sameTarget, targetName, watchOptions, watchUnavailable, type WatchRequest } from './personal-watch';
import { useWatchAction, type WatchProposal, type WatchProps } from './PersonalWatch';
import { MeetingSummary } from './MeetingCard';

type Props = WatchProps & {
  request: WatchRequest; close: () => void; settings: ComponentProps<typeof WatchProposal>['settings'];
};
const empty = (): MeetingPartyInput => ({ name: '', role: '' });
const keyFor = ({ kind, object }: WatchTarget) => JSON.stringify([kind, object]);

function Participant({ party, index, choices, update, remove }: {
  party: MeetingPartyInput; index: number; choices: WatchTarget[];
  update: (patch: Partial<MeetingPartyInput>) => void; remove?: () => void;
}) {
  const label = '第' + (index + 1) + '人';
  const target = party.target;
  const mail = target?.kind === 'mail';
  const stale = target && !choices.some(t => sameTarget(t, target));
  return <div className="meeting-party" role="group" aria-label={label}>
    <div className="meeting-fields">
      <input aria-label={label + '姓名'} value={party.name} placeholder="姓名" maxLength={60}
        onChange={e => update({ name: e.target.value })}/>
      <input aria-label={label + '角色'} value={party.role} placeholder="角色" maxLength={60}
        onChange={e => update({ role: e.target.value })}/>
      <select aria-label={label + '来源'} value={target ? keyFor(target) : ''}
        onChange={e => update({ target: choices.find(choice => keyFor(choice) === e.target.value), sender: undefined })}>
        <option value="">手动粘贴</option>
        {stale && <option disabled value={keyFor(target)}>授权已变化</option>}
        {choices.map(t => <option key={keyFor(t)} value={keyFor(t)}>{targetName(t)}</option>)}
      </select>
      {remove && <button type="button" className="companion-button is-plain" aria-label={'移除' + label}
        onClick={remove}>移除</button>}
    </div>
    {target && <div className="meeting-fields">
      <input aria-label={label + '发件人'} value={party.sender ?? ''} maxLength={254}
        placeholder={mail ? '发件人邮箱' : '发件人 ID（ou_…）'} onChange={e => update({ sender: e.target.value })}/>
      <input aria-label={label + '事项关键词'} value={target.filter ?? ''} maxLength={80}
        placeholder="事项关键词（至少 2 字）" onChange={e => update({ target: { ...target, filter: e.target.value } })}/>
    </div>}
    <textarea aria-label={label + '原话'} rows={1} value={party.quote ?? ''} maxLength={2000}
      placeholder="粘贴原话，如 14:00 至 16:00 有空（可稍后补）" onChange={e => update({ quote: e.target.value })}/>
  </div>;
}

export function MeetingProposal({ view, run, request, close, settings }: Props) {
  const { act, pending, error } = useWatchAction({ view, run });
  const [parties, setParties] = useState(() => [empty(), empty(), empty()]);
  const [day, setDay] = useState('');
  const [duration, setDuration] = useState('');
  const [time, setTime] = useState(() => goalDateField(request.deadline));
  const [review, setReview] = useState<number>();
  const [preview, setPreview] = useState<Meeting>();
  const [issue, fail] = useState('');
  const choices = watchOptions(view).filter(t =>
    (t.kind === 'mail' && !outgoingSentScope(t.object)) || (t.kind === 'lark' && t.object.startsWith('oc_')));
  const meeting: MeetingInput = { day, duration: Number(duration), parties: parties.map(({ name, role, sender, target, quote }) => ({
    name: name.trim(), role: role.trim(), ...(quote?.trim() && { quote: quote.trim() }),
    ...(target && { target: { ...target, filter: target.filter?.trim() }, sender: sender?.trim() }),
  })) };
  const targets = meeting.parties.flatMap(p => p.target ? [p.target] : []);
  const stale = targets.some(t => !choices.some(c => sameTarget(t, c)));
  const unavailable = targets.length ? watchUnavailable(view) : undefined;
  const deadline = Date.parse(time);
  const valid = day >= goalDateField(Date.now()).slice(0, 10) && meeting.duration >= 1 && meeting.duration <= 1440 &&
    Number.isInteger(meeting.duration) && meeting.parties.every(p => p.name && p.role &&
      (!p.target || (p.sender && (p.target.filter?.length ?? 0) >= 2)));
  const validTime = deadline > Date.now() && goalDateField(deadline) === time && time.slice(0, 10) <= day;
  const reviewing = review !== undefined && review === view.revision && !stale && !unavailable;
  function submit() {
    if (!valid || !validTime || pending || stale || unavailable || deadline <= Date.now()) return;
    if (!reviewing) return setReview(view.revision);
    void act({ op: 'watchCreate', title: request.title, anchor: request.anchor, meeting, targets, deadline }, next => {
      if (!next.watches?.some(w => w.anchor === request.anchor && w.meeting)) throw Error('未找到这次安排，请重新核对。');
      close();
    });
  }
  if (preview) return <section className="watch-panel meeting-card" aria-label="仅查这次">
    <MeetingSummary meeting={preview} expanded/>
    <div className="watch-actions">
      <button type="button" className="companion-button" onClick={() => setPreview(undefined)}>返回修改</button>
      <button type="button" className="companion-button is-plain" onClick={close}>关闭</button>
    </div>
  </section>;
  return <section className="watch-panel meeting-card" aria-label="多方约时间" aria-busy={pending}>
    <header><strong>{reviewing ? parties.length + ' 人的相关回复' : '多方约时间'}</strong>
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={close}>取消</button>
    </header>
    {reviewing ? <>
      <p>{day} · {duration} 分钟</p>
      <ul className="watch-sources">{meeting.parties.map((p, i) => <li key={i}>
        <strong>{p.name} · {p.role}</strong>
        <small>{p.target ? targetName(p.target) + ' · ' + p.sender + ' · 只关注「' + p.target.filter + '」' : '手动粘贴'}</small>
        {p.quote && <details><summary>查看粘贴原话</summary><blockquote>{p.quote}</blockquote></details>}
      </li>)}</ul>
      <p>跟进到 {goalWhen(deadline)}。{targets.length ? '发送前单独确认。' : '仅使用你粘贴的原话，不自动读取消息。'}</p>
    </> : <>
      <div className="meeting-fields">
        <label>活动日期<input type="date" value={day} min={goalDateField(Date.now()).slice(0, 10)}
          onChange={e => setDay(e.target.value)}/></label>
        <label>时长（分钟）<input type="number" value={duration} min="1" max="1440"
          onChange={e => setDuration(e.target.value)}/></label>
        <label>跟进到<input type="datetime-local" value={time} min={goalDateField(Date.now())}
          max={day ? day + 'T23:59' : undefined} onChange={e => setTime(e.target.value)}/></label>
      </div>
      {day && time && !validTime && <small role="status">请选择将来的截止时间，最晚到活动当天。</small>}
      {!choices.length && <small>暂无已授权的会话或邮箱，可手动粘贴。</small>}
      {parties.map((party, index) => <Participant key={index} party={party} index={index} choices={choices}
        update={patch => setParties(parties.map(p => p === party ? { ...p, ...patch } : p))}
        remove={parties.length > 2 ? () => setParties(parties.filter(p => p !== party)) : undefined}/>)}
      {parties.length < 8 && <button type="button" className="companion-button is-link"
        onClick={() => setParties([...parties, empty()])}>添加一人</button>}
      {(stale || review !== undefined) && <small role="status">资料或授权已变化，请重新核对。</small>}
      {unavailable && <div role="status">{unavailable.message}
        {settings && <button type="button" className="companion-button is-link"
          onClick={() => settings(unavailable.section)}>查看设置</button>}</div>}
    </>}
    <div className="watch-actions">
      <button type="button" className="companion-button is-primary"
        disabled={pending || stale || !!unavailable || !valid || !validTime} onClick={submit}>
        {reviewing ? '允许跟进到' + goalWhen(deadline) : '核对范围'}</button>
      {reviewing && <button type="button" className="companion-button" disabled={pending}
        onClick={() => setReview(undefined)}>修改范围</button>}
      {!targets.length && <button type="button" className="companion-button is-plain" disabled={pending || !valid}
        onClick={() => {
          fail('');
          try { setPreview(previewMeeting(meeting)); } catch (cause) { fail(errorText(cause)); }
        }}>仅查这次</button>}
    </div>
    {(error || issue) && <p role="alert" className="companion-error">{error || issue}</p>}
  </section>;
}
