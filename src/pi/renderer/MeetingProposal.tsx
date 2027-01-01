import { useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import type { ContactChoice } from '../companion-contacts';
import type { Meeting, MeetingInput, MeetingPartyInput } from '../companion-contract';
import { previewMeeting } from '../companion-meeting';
import { goalDateField, goalWhen } from './goal-proposal';
import { errorText } from './personal-bridge';
import { meetingDraft, type MeetingDraft } from './personal-meeting-draft';
import { sameTarget, watchOptions, watchUnavailable, type WatchRequest } from './personal-watch';
import { useWatchAction, type WatchProposal, type WatchProps } from './PersonalWatch';
import { MeetingSummary } from './MeetingCard';

type Props = WatchProps & {
  request: WatchRequest; close: () => void; settings: ComponentProps<typeof WatchProposal>['settings'];
};
type Party = Pick<MeetingPartyInput, 'name' | 'role' | 'quote'> & { source?: ContactChoice | 'manual' };
type Proposal = { day: string; duration: string; time: string; subject: string; parties: Party[] };
const empty = (): Party => ({ name: '', role: '' });
const contactName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
const sameContact = (a: ContactChoice, b: ContactChoice) => sameTarget(a.target, b.target) && a.sender === b.sender;
const sourceLabel = (source: ContactChoice) => '飞书 · ' + source.label;

function initialForm(draft: MeetingDraft): Proposal {
  return {
    day: draft.day ?? '', duration: draft.duration ? String(draft.duration) : '',
    time: goalDateField(draft.deadline), subject: draft.subject ?? '',
    parties: Array.from({ length: draft.count }, (_, i) => draft.parties[i] ?? empty()),
  };
}

function mergeSupplement(form: Proposal, previous: MeetingDraft, next: MeetingDraft) {
  const after = initialForm(next);
  const parties = [...form.parties];
  for (const person of next.parties) {
    const index = parties.findIndex(party => contactName(party.name) === contactName(person.name));
    const before = previous.parties.find(party => party.name === person.name);
    if (index >= 0) {
      if (person.role !== before?.role) parties[index] = { ...parties[index], role: person.role };
    } else if (!before) {
      const emptyIndex = parties.findIndex(party => !party.name && !party.quote);
      if (emptyIndex >= 0) parties[emptyIndex] = person;
      else if (parties.length < 8) parties.push(person);
    }
  }
  return {
    ...form, parties,
    ...(previous.day !== next.day && { day: after.day }),
    ...(previous.duration !== next.duration && { duration: after.duration }),
    ...(previous.deadline !== next.deadline && { time: after.time }),
    ...(previous.subject !== next.subject && { subject: after.subject }),
  };
}

function contactResolution(party: Party, options: ContactChoice[]) {
  const matches = party.name.trim() ? options.filter(person => contactName(person.name) === contactName(party.name)) : [];
  const selected = party.source === 'manual' ? undefined : party.source;
  const source = selected ? matches.find(match => sameContact(match, selected)) : undefined;
  const stale = !!selected && !source;
  const ambiguous = matches.length > 1 && !source && party.source !== 'manual';
  return { matches, stale, ambiguous, source: source ?? (!party.source && matches.length === 1 ? matches[0] : undefined) };
}

function Participant({ party, index, binding, editing, checked, update, remove }: {
  party: Party; index: number; binding: ReturnType<typeof contactResolution>; editing: boolean; checked: boolean;
  update: (patch: Partial<Party>) => void; remove?: () => void;
}) {
  const group = useId();
  const label = '第' + (index + 1) + '人';
  const { matches, source, stale, ambiguous } = binding;
  const showSource = ambiguous || stale || (editing && matches.length > 0);
  const showName = editing || !party.name.trim();
  const showRole = editing || !party.role.trim();
  const openPaste = !source && (editing || !!party.quote || party.source === 'manual');
  return <li className="meeting-proposal-party">
    <div className="meeting-party-name">
      {showName ? <input aria-label={label + '姓名'} value={party.name} placeholder="姓名" maxLength={60}
        onChange={e => update({ name: e.target.value, source: undefined })}/> : <strong>{party.name}</strong>}
      {showRole ? <input aria-label={label + '角色'} value={party.role} placeholder="角色" maxLength={60}
        onChange={e => update({ role: e.target.value })}/> : <span>{party.role}</span>}
      {editing && remove && <button type="button" className="companion-button is-plain" aria-label={'移除' + label}
        onClick={remove}>移除</button>}
    </div>
    {party.name.trim() && showSource && <fieldset className="meeting-source-picker">
      <legend>{stale ? '来源已失效' : ambiguous ? '哪位' + party.name + '？' : party.name + '的来源'}</legend>
      {matches.map((match, i) => <label key={i}>
        <input type="radio" name={group} checked={source === match} onChange={() => update({ source: match })}/>
        {match.name} · {match.label}
      </label>)}
      <label><input type="radio" name={group} checked={party.source === 'manual'} onChange={() => update({ source: 'manual' })}/>
        手动粘贴</label>
    </fieldset>}
    {party.name.trim() && !showSource && source && <span className="meeting-source-name">{sourceLabel(source)}</span>}
    {checked && party.name.trim() && !matches.length && !showSource && party.source !== 'manual' && <small>来源未核实</small>}
    {party.name.trim() && !openPaste && !source && !showSource && <button type="button" className="companion-button is-link meeting-source-name"
      onClick={() => update({ source: 'manual' })}>粘贴原话</button>}
    {openPaste && <textarea aria-label={label + '原话'} rows={1} value={party.quote ?? ''} maxLength={2000}
      placeholder={party.name.trim() ? '粘贴' + party.name.trim() + '的原话' : '粘贴原话'} onChange={e => update({ quote: e.target.value })}/>}
  </li>;
}

export function MeetingProposal({ view, run, request, close, settings }: Props) {
  const { act, pending, error } = useWatchAction({ view, run });
  const fields = JSON.stringify([request.supplemented, request.voice?.meeting, request.voice?.useLark]);
  const draft = useMemo(() => meetingDraft(request), [request.title, request.created, fields]);
  const previous = useRef(draft);
  const [form, setForm] = useState(() => initialForm(draft));
  const [editing, edit] = useState(false);
  const [review, setReview] = useState<string>();
  const [searched, setSearched] = useState<string>();
  const [preview, setPreview] = useState<Meeting>();
  const [issue, fail] = useState('');
  useLayoutEffect(() => {
    if (previous.current === draft) return;
    const old = previous.current;
    previous.current = draft;
    setForm(current => {
      const merged=mergeSupplement(current,old,draft);
      if (!request.voice?.meeting || old.count===draft.count && old.parties.length===draft.parties.length &&
          old.parties.every((p,i)=>p.name===draft.parties[i].name)) return merged;
      // A correction replaces the participant list. Do not retain a removed
      // recipient, or transfer a manually selected source to someone else.
      const parties=initialForm(draft).parties.map(person=>{
        const prior=current.parties.find(p=>p.name && contactName(p.name)===contactName(person.name));
        return {...prior,...person};
      });
      return {...merged,parties};
    });
    setReview(undefined);
    setPreview(undefined);
  }, [draft]);
  const { day, duration, parties, subject, time } = form;
  const now = Date.now();
  const today = goalDateField(now).slice(0, 10);
  const deadline = Date.parse(time);
  const granted = watchOptions(view);
  const manualOnly = request.voice ? request.voice.useLark === false : /(?:只(?:用|按|看|读)(?:我|手动)?(?:粘贴|贴的|邮箱)|(?:不用|不读|不查|不要(?:看|读|查|用))飞书|全部手动粘贴)/u.test(request.title);
  const sources = manualOnly ? [] : granted.filter(target => target.kind === 'lark' && target.object.startsWith('oc_'));
  const contacts = (view.contactChoices ?? []).filter(contact => sources.some(target => sameTarget(target, contact.target)));
  const bindings = parties.map(party => contactResolution(party, contacts));
  const meeting: MeetingInput = {
    day, duration: Number(duration), parties: parties.map(({ name, role, quote }, index) => {
      const source = bindings[index].source;
      return {
        name: name.trim(), role: role.trim(), ...(quote?.trim() && { quote: quote.trim() }),
        ...(source && { target: { ...source.target, filter: subject.trim() }, sender: source.sender }),
      };
    }),
  };
  const targets = meeting.parties.flatMap(party => party.target ? [party.target] : []);
  const unavailable = targets.length ? watchUnavailable(view) : undefined;
  const validDay = day >= today && goalDateField(Date.parse(day + 'T00:00')).slice(0, 10) === day;
  const validDuration = Number.isInteger(meeting.duration) && meeting.duration >= 1 && meeting.duration <= 1440;
  const validTime = deadline > now && goalDateField(deadline) === time && (!day || time.slice(0, 10) <= day);
  const duplicate = new Set(meeting.parties.map(p => contactName(p.name)).filter(Boolean)).size !== meeting.parties.filter(p => p.name).length;
  const valid = validDay && validDuration && !duplicate && meeting.parties.every(p => p.name && p.role) &&
    !bindings.some(p => p.ambiguous || p.stale);
  const needsSubject = targets.length > 0 && subject.trim().length < 2;
  const reviewKey = JSON.stringify([view.revision, time, meeting, bindings.map(binding => binding.source?.label)]);
  const ready = valid && validTime && !unavailable && !needsSubject;
  const reviewing = ready && review === reviewKey;
  const lookupKey = JSON.stringify([view.prefs.grants.lark?.updatedAt, sources.map(t => t.object), parties.map(party => party.name)]);
  const lookup = !reviewing && sources.length > 0 && searched !== lookupKey &&
    parties.some((party, index) => party.name.trim() && !party.source && !bindings[index].matches.length);
  const direct = !!view.outgoing?.automatic && meeting.parties.every(party => party.target || party.quote);
  const title = subject.trim() || request.title;
  const summary = reviewing || !editing;
  const setField = (patch: Partial<Proposal>) => {
    setForm(current => ({ ...current, ...patch }));
    fail('');
  };
  function submit() {
    if (lookup && !pending) {
      void act({ op: 'contactChoices', objects: sources.map(t => t.object) }, () => {
        setSearched(lookupKey);
        setReview(undefined);
      });
      return;
    }
    if (!ready || pending || deadline <= Date.now()) return;
    if (!reviewing && !direct) return setReview(reviewKey);
    void act({ op: 'watchCreate', title, anchor: request.anchor, proposalVersion: request.voice?.version, meeting, targets, deadline }, next => {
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
  return <section className="watch-panel meeting-card meeting-proposal" aria-label="多方约时间" aria-busy={pending}>
    <header><strong>{subject.trim() || '多方约时间'}</strong>
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={close}>取消</button>
    </header>
    {summary && (validDay || validDuration || validTime) && <div className="meeting-proposal-facts">
      {summary && validDay && <span>{day}</span>}
      {summary && validDuration && <span>{duration} 分钟</span>}
      {summary && validTime && <span>跟进到 {goalWhen(deadline)}</span>}
    </div>}
    {reviewing ? <>
      {targets.length > 0 && <p className="meeting-filter">关键词：{subject.trim()}</p>}
      <ul className="meeting-proposal-people">{meeting.parties.map((p, i) => <li className="meeting-proposal-party" key={i}>
        <div className="meeting-party-name"><strong>{p.name}</strong><span>{p.role}</span></div>
        <span className="meeting-source-name">{bindings[i].source?.label ? '飞书 · ' + bindings[i].source?.label : '手动粘贴'}</span>
        {p.quote && <details><summary>查看原话</summary><blockquote>{p.quote}</blockquote></details>}
      </li>)}</ul>
    </> : <>
      {(editing || needsSubject || !validDay || !validDuration || !validTime) && <div className="meeting-fields meeting-proposal-fields">
        {(editing || needsSubject) && <label>事项<input value={subject} maxLength={80} onChange={e => setField({ subject: e.target.value })}/></label>}
        {(editing || !validDay) && <label>活动日期<input type="date" value={day} min={today} onChange={e => setField({ day: e.target.value })}/></label>}
        {(editing || !validDuration) && <label>时长（分钟）<input type="number" value={duration} min="1" max="1440"
          onChange={e => setField({ duration: e.target.value })}/></label>}
        {(editing || !validTime) && <label>跟进到<input type="datetime-local" value={time} min={goalDateField(now)}
          max={validDay ? day + 'T23:59' : undefined} onChange={e => setField({ time: e.target.value })}/></label>}
      </div>}
      {time && !validTime && <small role="status">截止须晚于现在，且在活动日结束前</small>}
      <ul className="meeting-proposal-people">{parties.map((party, index) => <Participant key={index} party={party} index={index}
        binding={bindings[index]} editing={editing} checked={searched === lookupKey}
        update={patch => setField({ parties: parties.map((p, i) => i === index ? { ...p, ...patch } : p) })}
        remove={parties.length > 2 ? () => setField({ parties: parties.filter((_, i) => i !== index) }) : undefined}/>)}</ul>
      {duplicate && <small role="status">称呼重复</small>}
      {editing && parties.length < 8 && <button type="button" className="companion-button is-link"
        onClick={() => setField({ parties: [...parties, empty()] })}>添加一人</button>}
      {review !== undefined && <small role="status">范围已变更</small>}
      {unavailable && <div role="status">{unavailable.message}
        {settings && <button type="button" className="companion-button is-link"
          onClick={() => settings(unavailable.section)}>查看设置</button>}</div>}
    </>}
    <div className="watch-actions">
      <button type="button" className="companion-button is-primary" disabled={pending || (!lookup && !ready)} onClick={submit}>
        {direct ? '开始跟进' : reviewing ? '允许跟进' : lookup || targets.length ? '核对来源' : '核对范围'}</button>
      <button type="button" className="companion-button" disabled={pending} onClick={() => {
        setReview(undefined);
        edit(reviewing || !editing);
      }}>{!reviewing && editing ? '完成修改' : '修改安排'}</button>
      {!reviewing && !targets.length && meeting.parties.some(party => party.quote) && <button type="button" className="companion-button is-plain"
        disabled={pending || !valid} onClick={() => {
          fail('');
          try { setPreview(previewMeeting(meeting)); } catch (cause) { fail(errorText(cause)); }
        }}>仅查这次</button>}
    </div>
    {(error || issue) && <p role="alert" className="companion-error">{error || issue}</p>}
  </section>;
}
