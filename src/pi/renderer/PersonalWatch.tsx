import { useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { remainingTokens } from '../companion-budget';
import type {
  CompanionCommand, CompanionRun, CompanionView, MatterWatch, WatchCommand, WatchTarget,
} from '../companion-contract';
import { goalDateField, goalWhen } from './goal-proposal';
import { FriendMark } from './FriendMark';
import { errorText } from './personal-bridge';
import {
  sameTarget, targetName, watchOptions, watchStates, watchUnavailable, type WatchRequest,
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

function ScopeRows({ targets }: { targets: WatchTarget[] }) {
  return <ul className="watch-sources">{targets.map(t => <li key={JSON.stringify([t.kind, t.object])}>
    <span>{targetName(t)}</span>{t.filter && <small>只关注含「{t.filter}」的内容</small>}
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
  const choices = watchOptions(view);
  // Only an unambiguous scope can be prefilled. Choosing more sources always
  // requires a second, explicit review of the exact set.
  const [chosen, select] = useState<WatchTarget[]>(() =>
    changing ? request.targets : choices.length === 1 ? choices : []);
  const [time, setTime] = useState(() => goalDateField(request.deadline));
  const [editing, edit] = useState(changing || !time || !chosen.length);
  const [review, pin] = useState(view.revision);
  const unavailable = watchUnavailable(view);
  const stale = chosen.some(t => !choices.some(choice => sameTarget(t, choice)));
  const targets = chosen.filter(t => choices.some(choice => sameTarget(t, choice)));
  const normalized = targets.map(({ kind, object, filter }) =>
    ({ kind, object, ...(filter?.trim() && { filter: filter.trim() }) }));
  const deadline = Date.parse(time);
  const valid = deadline > Date.now() && goalDateField(deadline) === time;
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
    void act(changing ? { ...watchUpdate(request, 'change'), deadline, targets }
      : { op: 'watchCreate', anchor: request.anchor, title: request.title, deadline, targets }, next => {
        const saved = next.watches?.find(w => w.anchor === request.anchor);
        if (!saved || (changing && saved.version <= request.version))
          throw Error('跟进范围已变化，请重新核对。');
        close();
      });
  }
  return <section className="watch-panel watch-proposal" aria-label="核对跟进范围" aria-busy={pending}>
    <header>
      <strong>{picking ? '跟进范围' : '持续跟进'}</strong>
      <button type="button" className="companion-button is-plain" onClick={close} disabled={pending}>
        {changing ? '取消修改' : '取消'}</button>
    </header>
    {picking ? <>
      {!!choices.length && <div className="watch-choices">{choices.map(choice => {
        const target = chosen.find(item => sameTarget(item, choice));
        const name = targetName(choice);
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
      {stale && <p role="status">资料授权已变化，请重新核对范围。</p>}
      {!!choices.length && <label className="watch-end">跟进到
        <input type="datetime-local" aria-label="跟进到" value={time} min={goalDateField(Date.now())}
          disabled={pending} onChange={event => setTime(event.target.value)}/>
      </label>}
      {time && !valid && <p role="status">请选择将来的截止时间。</p>}
    </> : <>
      <div className="watch-proposal-source">
        <span>来源</span><ScopeRows targets={targets}/>
      </div>
      <p className="watch-proposal-end"><span>跟进到</span>{goalWhen(deadline)}</p>
      <p className="watch-permissions">仅整理资料和起草 · 发送、预订、付费需确认</p>
    </>}
    {unavailable && <div className="watch-actions" role="status"><span>{unavailable.message}</span>
      {settings && <button type="button" className="companion-button is-link"
        onClick={() => settings(unavailable.section)}>查看设置</button>}
    </div>}
    <div className="watch-actions">
      {!unavailable && <button type="button" className="companion-button is-primary"
        disabled={pending || !valid || !targets.length} onClick={submit}>
        {picking ? '核对范围' : changing ? '确认修改' : '允许持续跟进'}
      </button>}
      {!picking && <button type="button" className="companion-button" disabled={pending}
        onClick={() => edit(true)}>修改范围</button>}
      {oneShot}
    </div>
    {error && <p className="companion-error" role="alert">{error}</p>}
  </section>;
}

export function WatchScope({ watch, onOpen }: { watch: MatterWatch; onOpen: () => void }) {
  return <div className="watch-receipt">
    <Icon name="schedule" size={16}/>
    <span>{watchStates[watch.state]} · {goalWhen(watch.deadline)} 截止</span>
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
                  ? targetName(p.target) + ' · ' + p.sender + ' · 只关注「' + p.target.filter + '」' : '手动粘贴'}</small>
              </li>)}</ul></dd>
          </> : <><dt>范围</dt><dd><ScopeRows targets={watch.targets}/></dd></>}
          <dt>期限</dt><dd>{goalWhen(watch.deadline)}</dd>
          <dt>允许做的事</dt><dd>整理资料、准备草稿</dd>
        </dl>
        {open && <div className="watch-actions">
          <button type="button" className="companion-button is-primary"
            disabled={pending || watch.deadline <= Date.now()}
            onClick={() => void act(watchUpdate(watch, watch.state === 'active' ? 'pause' : 'resume'))}>
            {watch.state === 'active' ? '暂停这件事' : '核对后恢复'}</button>
          {!watch.meeting && <button type="button" className="companion-button" disabled={pending || watch.deadline <= Date.now()}
            onClick={() => edit(true)}>修改范围</button>}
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
