import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { remainingTokens } from '../companion-budget';
import type {
  CompanionCommand, CompanionRun, CompanionView, MatterWatch, WatchCommand, WatchTarget,
} from '../companion-contract';
import { goalDateField, goalWhen } from './goal-proposal';
import { FriendMark } from './FriendMark';
import { errorText } from './personal-bridge';
import { firstCount, validWatchCondition, watchConditionSource, type WatchCondition } from '../companion-watch-rules';
import { PersonalMatterPauseButton } from './PersonalMatterPause';
import { isReplyWatchAnchor } from '../companion-reply-intent';
import {
  sameTarget, suggestedWatchTargets, targetName, watchOptions, watchStates, watchUnavailable, type WatchRequest,
} from './personal-watch';

export type WatchProps = { view: CompanionView; run: CompanionRun };
type Settings = (section: '主动工作' | '应用与服务' | '外部模型') => void;
type Update = Extract<WatchCommand, { op: 'watchUpdate' }>;

export function useWatchAction({ view, run }: WatchProps) {
  const [pending, setPending] = useState(false);
  const [error, fail] = useState('');
  const locked = useRef(false);
  async function act(command: CompanionCommand, done?: (next: CompanionView) => void) {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    fail('');
    try {
      const next = await run(command);
      if (next.owner !== view.owner) throw Error('当前助理已切换。');
      done?.(next);
    } catch (cause) {
      fail(errorText(cause));
    } finally {
      locked.current = false;
      setPending(false);
    }
  }
  return { act, pending, error };
}

export function watchUpdate(watch: MatterWatch, action: Update['action']): Update {
  return { op: 'watchUpdate', id: watch.id, version: watch.version, action };
}

export function WatchAuthor({ at }: { at: number }) {
  return <div className="pi-reply-heading">
    <FriendMark size={27}/><strong>Friend</strong><span className="pi-message-author">个人助理</span>
    <time>{new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</time>
  </div>;
}

function ScopeRows({ targets, view }: { targets: WatchTarget[]; view: CompanionView }) {
  return <ul className="watch-sources">{targets.map(t => <li key={JSON.stringify([t.kind, t.object])}>
    <span>{targetName(t, view)}</span>{t.filter && <small>关键词：{t.filter}</small>}
  </li>)}</ul>;
}

type ProposalProps = WatchProps & {
  request: WatchRequest | MatterWatch;
  close: () => void;
  settings?: Settings;
  once?: (targets: WatchTarget[]) => void;
};

export function WatchProposal({ view, run, request, close, settings, once }: ProposalProps) {
  const { act, pending, error } = useWatchAction({ view, run });
  const changing = 'version' in request;
  const requiresCondition = !!request.condition || !changing && !!request.askCondition;
  const choices = watchOptions(view).filter(target => !requiresCondition || watchConditionSource(target.kind));
  // Only an unambiguous scope can be prefilled. Choosing more sources always
  // requires a second, explicit review of the exact set.
  const [chosen, select] = useState<WatchTarget[]>(() =>
    changing ? request.targets : suggestedWatchTargets(choices, request.title, request.voice));
  const [time, setTime] = useState(() => goalDateField(request.deadline));
  const [operator, setOperator] = useState<WatchCondition['operator']>(request.condition?.operator ?? 'atLeast');
  const [quantity, setQuantity] = useState(request.condition ? String(request.condition.threshold) : '');
  const [editing, edit] = useState(changing || !time || !chosen.length || (!changing && !!request.askCondition));
  const voiceScope = !changing && request.voice ? JSON.stringify([request.voice.source, request.voice.topic]) : '';
  const previousScope = useRef(voiceScope);
  useLayoutEffect(() => {
    if (changing || !voiceScope || previousScope.current === voiceScope) return;
    previousScope.current = voiceScope;
    select(suggestedWatchTargets(choices, request.title, request.voice));
    edit(true);
  }, [voiceScope]);
  const condition = requiresCondition && /^\d+$/u.test(quantity) ?
    { kind: 'attendeeCount' as const, operator, threshold: Number(quantity) } : undefined;
  const validCondition = !requiresCondition || validWatchCondition(condition);
  useEffect(() => {
    if ('version' in request) return;
    if (request.condition) {
      setOperator(request.condition.operator);
      setQuantity(String(request.condition.threshold));
    }
    if (request.voice && request.askCondition) setQuantity('');
    if (request.deadline !== undefined) setTime(goalDateField(request.deadline));
    if (request.supplemented?.length && request.condition && request.deadline !== undefined && chosen.length === 1) edit(false);
  }, [request.condition?.threshold, request.condition?.operator, request.deadline, !changing && request.askCondition]);
  const [review, pin] = useState(view.revision);
  const unavailable = watchUnavailable(view) ?? (!choices.length ?
    { message: '待授权 · 报名资料', section: '应用与服务' as const } : undefined);
  const stale = chosen.some(t => !choices.some(choice => sameTarget(t, choice)));
  const targets = chosen.filter(t => choices.some(choice => sameTarget(t, choice)));
  const normalized = targets.map(({ kind, object, filter }) =>
    ({ kind, object, ...(filter?.trim() && { filter: filter.trim() }) }));
  const deadline = Date.parse(time);
  const validTime = deadline > Date.now() && goalDateField(deadline) === time;
  const valid = validTime && validCondition;
  const picking = editing || !valid || stale || review !== view.revision;
  const oneShot = !changing && once && <button type="button" className="companion-button is-plain"
    disabled={pending || stale || (!!choices.length && !targets.length)}
    onClick={() => once(normalized)}>仅查这次</button>;

  function submit() {
    if (pending || unavailable || !valid || !targets.length || deadline <= Date.now()) return;
    if (picking) {
      select(normalized);
      pin(view.revision);
      edit(false);
      return;
    }
    const scope = { deadline, targets: normalized, ...(condition && { condition }) };
    void act(changing ? { ...watchUpdate(request, 'change'), ...scope }
      : { op: 'watchCreate', anchor: request.anchor, proposalVersion: request.voice?.version, title: request.title, ...scope }, next => {
        const saved = next.watches?.find(w => w.anchor === request.anchor);
        if (!saved || (changing && saved.version <= request.version))
          throw Error('跟进范围已变化，请重新核对。');
        close();
      });
  }
  const heading = requiresCondition
    ? picking || !condition ? '跟进条件' : `报名满 ${firstCount(condition)} 人提醒一次`
    : picking ? '跟进范围' : '持续跟进';
  return <section className={'watch-panel watch-proposal' + (requiresCondition ? ' watch-proposal--registration' : '')}
    aria-label="核对跟进范围" aria-busy={pending}>
    <header>
      <strong>{heading}</strong>
      <button type="button" className="companion-button is-plain" onClick={close} disabled={pending}>
        {changing ? '取消修改' : '取消'}</button>
    </header>
    {picking ? <>
      {!!choices.length && <div className="watch-choices">{choices.map(choice => {
        const target = chosen.find(item => sameTarget(item, choice));
        const name = targetName(choice, view);
        return <div key={JSON.stringify([choice.kind, choice.object])}>
          <label><input type="checkbox" checked={!!target} disabled={pending || (!target && targets.length >= 8)}
            onChange={() => select(target ? targets.filter(item => item !== target) : [...targets, choice])}/>
            <span>{name}</span></label>
          {target && <input type="text" maxLength={80} value={target.filter ?? ''} disabled={pending}
            placeholder="关键词（选填）" aria-label={name + ' 的关键词'}
            onChange={event => {
              const filter = event.target.value;
              select(targets.map(item => item === target ? { ...choice, ...(filter && { filter }) } : item));
            }}/>}
        </div>;
      })}</div>}
      {stale && <p role="status">资料授权已变更</p>}
      {!!choices.length && <label className="watch-end">跟进到
        <input type="datetime-local" aria-label="跟进到" value={time} min={goalDateField(Date.now())}
          disabled={pending} onChange={event => setTime(event.target.value)}/>
      </label>}
      {time && !validTime && <p role="status">截止时间须晚于现在</p>}
      {requiresCondition && <div className="watch-condition-fields">
        {!request.condition && !quantity && <label htmlFor={'condition-' + request.anchor}>到多少人再提醒你？</label>}
        <select aria-label="提醒条件" value={operator} disabled={pending}
          onChange={event => setOperator(event.target.value === 'above' ? 'above' : 'atLeast')}>
          <option value="atLeast">达到</option><option value="above">超过</option></select>
        <input id={'condition-' + request.anchor} aria-label="提醒人数" type="text" inputMode="numeric"
          maxLength={15} value={quantity} disabled={pending}
          onChange={event => setQuantity(event.target.value)}/><span>人</span>
      </div>}
    </> : <>
      <div className="watch-proposal-source">
        <span>来源</span><ScopeRows targets={targets} view={view}/>
      </div>
      <p className="watch-proposal-end"><span>{requiresCondition ? '截止' : '跟进到'}</span>{goalWhen(deadline)}</p>
    </>}
    {unavailable && <div className="watch-actions" role="status"><span>{unavailable.message}</span>
      {settings && <button type="button" className="companion-button is-link"
        onClick={() => settings(unavailable.section)}>查看设置</button>}
    </div>}
    <div className="watch-actions">
      {!unavailable && <button type="button" className="companion-button is-primary"
        disabled={pending || !valid || !targets.length} onClick={submit}>
        {picking ? (requiresCondition ? '核对' : '核对范围') : changing ? '确认修改' :
          requiresCondition ? '允许跟进' : '允许持续跟进'}
      </button>}
      {!picking && <button type="button" className="companion-button" disabled={pending}
        onClick={() => edit(true)}>{requiresCondition ? '修改条件' : '修改范围'}</button>}
      {oneShot}
    </div>
    {error && <p className="companion-error" role="alert">{error}</p>}
  </section>;
}

export function WatchScope({ watch, onOpen }: { watch: MatterWatch; onOpen: () => void }) {
  return <div className="watch-receipt">
    <Icon name="schedule" size={16}/>
    <span>{watchStates[watch.state]} · {goalWhen(watch.deadline)} 截止</span>
    {watch.condition && <span className="watch-progress-line">
      {watch.progress && <>最新报名 {watch.progress.count} 人<span aria-hidden="true"> · </span></>}
      {watch.condition.operator === 'above' ? '超过' : '达到'} {watch.condition.threshold} 人提醒
    </span>}
    <button className="companion-button is-link" type="button" onClick={onOpen}>查看跟进安排<Icon name="forward" size={13}/></button>
  </div>;
}

export function WatchMatter({ watch, view, run, onSettings }: WatchProps & {
  watch: MatterWatch; onSettings?: () => void;
}) {
  const [editing, edit] = useState(false);
  const { act, pending, error } = useWatchAction({ view, run });
  const open = watch.state === 'paused' || watch.state === 'active';
  const limit = view.prefs.monthlyLimit;
  const left = remainingTokens(limit, view);
  const saved = [...(watch.result?.drafts ?? []).filter(d => d.state === 'adopted'), ...(watch.archived ?? [])];
  return <div className="watch-matter">
    {editing && open ? <WatchProposal view={view} run={run} request={watch}
      close={() => edit(false)}/> :
      <section className="watch-panel" aria-label="跟进安排" aria-busy={pending}>
        {watch.reason && <header><strong>这件事{watchStates[watch.state]}</strong><small>{watch.reason}</small></header>}
        {watch.lastChecked && <p>最后核对时间　{goalWhen(watch.lastChecked)}</p>}
        <dl>
          {watch.meeting ? <>
            <dt>活动</dt><dd>{watch.meeting.day} · {watch.meeting.duration} 分钟</dd>
            <dt>范围</dt><dd><ul className="watch-sources">{watch.meeting.parties.map(p =>
              <li key={p.id}><span>{p.name} · {p.role}</span>
                <small>{p.revoked ? '已撤权' : p.target
                  ? [targetName(p.target, view), p.target.filter].filter(Boolean).join(' · ') : '手动粘贴'}</small>
              </li>)}</ul></dd>
          </> : <><dt>范围</dt><dd><ScopeRows targets={watch.targets} view={view}/></dd></>}
          <dt>期限</dt><dd>{goalWhen(watch.deadline)}</dd>
          {watch.condition && <><dt>提醒条件</dt><dd>达到 {firstCount(watch.condition)} 人时提醒一次</dd></>}
          {watch.progress && <><dt>最新报名</dt><dd>{watch.progress.count} 人</dd></>}
        </dl>
        {open && <div className="watch-actions">
          <PersonalMatterPauseButton target={{ kind: 'watch', id: watch.id }} paused={watch.state === 'paused'}
            view={view} run={run} disabled={pending || watch.deadline <= Date.now()}/>
          {!watch.meeting && !isReplyWatchAnchor(watch.anchor) && <button type="button" className="companion-button" disabled={pending || watch.deadline <= Date.now()}
            onClick={() => edit(true)}>{watch.condition ? '修改条件' : '修改范围'}</button>}
          <button type="button" className="companion-button is-plain" disabled={pending}
            onClick={() => void act(watchUpdate(watch, 'stop'))}>结束跟进</button>
        </div>}
        {error && <p className="companion-error" role="alert">{error}</p>}
      </section>}
    {open && <div className="watch-actions">
      {limit !== undefined && <small>主动准备月预算　剩余 {limit ? Math.floor(100 * left / limit) : 0}%</small>}
      {onSettings && <button type="button" className="companion-button is-link"
        onClick={onSettings}>查看用量<Icon name="forward" size={12}/></button>}
    </div>}
    {saved.map(d => <details key={d.id + ':' + d.version} className="watch-history">
      <summary>{d.title} · 第 {d.version} 版{d.state === 'adopted' ? ' · 已采用' : ''}</summary>
      <p>{d.body}</p><small>{d.source}</small>
    </details>)}
  </div>;
}
