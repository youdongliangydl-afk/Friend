import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { CompanionProps, CompanionView, Goal, GoalCommand, GoalFollowup, PortableMatter, Preparation } from '../companion-contract';
import { CompanionOutgoing } from './CompanionOutgoing';
import { errorText } from './personal-bridge';
import { personalMatches } from './personal-matter-view';
import { coverFor, day, usePreparationGallery, visiblePreparations } from './preparation-gallery';

type PreparedProps = CompanionProps & {
  onMatters?: () => void;
  gallery?: ReturnType<typeof usePreparationGallery>;
  focusedId?: string;
};
type MattersProps = CompanionProps & { query?: string; onSettings?: () => void; focusedId?: string; hideUsage?: boolean };
type ChatProps = CompanionProps & { materials?: ReactNode; item?: Preparation | Goal; createGoal?: boolean; onDismiss: () => void };
type GoalUpdate = Extract<GoalCommand, { op: 'goalUpdate' }>;
type GoalEdit = Omit<GoalUpdate, 'op' | 'id' | 'version'>;
type GoalDraft = Extract<GoalCommand, { op: 'goalCreate' }>;

const goalLabels: Record<Goal['state'], string> = {
  active: '推进中', paused: '已暂停', cancelled: '已取消', completed: '已实现',
};
const archivedLabels = { todo: '待开始', doing: '进行中', done: '已完成' };
const goalTones = { active: 'blue', paused: 'amber', cancelled: 'muted', completed: 'green' } as const;
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tokenCount = new Intl.NumberFormat('zh-CN');

function when(at: number | undefined) {
  return at && Number.isFinite(new Date(at).getTime()) ? dateTime.format(at) : '';
}

function shortWhen(at: number, now: number) {
  const day = new Date(at).toDateString();
  const today = new Date(now);
  if (day === today.toDateString()) return '今天 ' + timeOfDay.format(at);
  today.setDate(today.getDate() - 1);
  if (day === today.toDateString()) return '昨天 ' + timeOfDay.format(at);
  today.setDate(today.getDate() + 2);
  if (day === today.toDateString()) return '明天 ' + timeOfDay.format(at);
  return when(at);
}

function deadlineField(at: number | undefined) {
  if (at === undefined || !when(at)) return '';
  const date = new Date(at);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function parseDeadline(value: string) {
  if (!value) return undefined;
  const date = new Date(value).getTime();
  if (date <= 0 || deadlineField(date) !== value) throw new Error('请输入有效的截止时间。');
  return date;
}

function atLimit({ prefs, used }: CompanionView) {
  return prefs.dailyLimit !== undefined && prefs.dailyLimit > 0 && used >= prefs.dailyLimit;
}

function underway(goal: Goal) {
  return goal.state === 'active' || goal.state === 'paused';
}

function currentStage(goal: Goal) {
  return underway(goal) ? goal.stages.find(stage => !stage.done) : undefined;
}

function useAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const inFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function submit<T>(request: () => Promise<T>, finish: (result: T) => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const result = await request();
      if (mounted.current) finish(result);
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  }

  return { pending, error, setError, submit };
}

function Message({ error }: { error: string }) {
  return error ? <p className="companion-error" role="alert">{error}</p> : null;
}

function Badge({ children, tone = 'muted' }: { children: ReactNode; tone?: string }) {
  return <span className="companion-badge" data-tone={tone}>{children}</span>;
}

function Art({ icon, tone }: { icon: IconName; tone?: string }) {
  return <span className="companion-art" data-tone={tone}><Icon name={icon} size={22} /></span>;
}

function EmptyArt() {
  return <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9h13v8a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V9Zm13 0h1a3.5 3.5 0 0 1 0 7h-1M7 6V4m3.5 2V4M14 6V4" />
  </svg>;
}

function PreparationBody({ item }: { item: Preparation }) {
  return <div className="companion-doc">
    {item.body.trim() ? <Markdown text={item.body} /> : <p role="status">这份成果的正文暂不可用。</p>}
    {item.source && <p className="companion-doc-source"><strong>依据</strong><span>{item.source}</span></p>}
  </div>;
}

function LimitNotice() {
  return <p className="companion-limit" role="status">已达到今日主动工作上限。已准备的成果仍可查看，明确交办的工作独立处理。</p>;
}

export function CompanionPrepared(props: PreparedProps) {
  const key = JSON.stringify([props.view.owner, props.focusedId]);
  if (props.gallery) return <Gallery key={key} {...props} gallery={props.gallery} />;
  return <LocalGallery key={key} {...props} />;
}

function LocalGallery(props: PreparedProps) {
  const gallery = usePreparationGallery(props.view, props.run);
  return <Gallery {...props} gallery={gallery} />;
}

function Gallery({ view, run, onChat, onMatters, gallery, focusedId }: PreparedProps & { gallery: ReturnType<typeof usePreparationGallery> }) {
  const [selected, setSelected] = useState<{ id: string; version: number } | undefined>(() => {
    const initial = view.preparations.find(row => row.id === focusedId);
    return initial && { id: initial.id, version: initial.version };
  });
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const action = useAction();
  const page = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listPosition = useRef(0);
  const { now, hidden, unread } = gallery;
  const ready = visiblePreparations(view.preparations, now).filter(row => row !== hidden);
  const visible = ready.filter(row => personalMatches(query, row.title, row.source, row.reason, when(row.published)));
  // Pin the reviewed edition. Never let an in-place refresh approve an unseen replacement.
  const item = ready.find(row => row.id === selected?.id && row.version === selected.version);
  useLayoutEffect(() => {
    if (selected) {
      heading.current?.focus({ preventScroll: true });
      trigger.current ??= page.current?.querySelector<HTMLButtonElement>('.gallery-tile[aria-pressed=true]') ?? null;
      trigger.current?.scrollIntoView({ block: 'nearest' });
    } else if (page.current && trigger.current) {
      page.current.scrollTop = listPosition.current;
      trigger.current.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [selected]);
  useEffect(() => {
    if (item && unread.has(item.id)) gallery.markRead(item);
  }, [gallery, item, unread]);

  function choose(row: Preparation, button: HTMLButtonElement) {
    if (row.expires <= Date.now()) return;
    if (!selected) listPosition.current = page.current?.scrollTop ?? 0;
    trigger.current = button;
    action.setError('');
    setSelected({ id: row.id, version: row.version });
  }

  function close() {
    action.setError('');
    setSelected(undefined);
  }

  function adopt(row: Preparation) {
    void action.submit(async () => {
      if (row.expires <= Date.now()) throw new Error('这条推荐已过期。');
      const next = await run({ op: 'adopt', id: row.id, version: row.version });
      const saved = next.preparations.find(candidate => candidate.id === row.id);
      if (next.owner !== view.owner || saved?.state !== 'adopted' || saved.sessionId !== row.sessionId)
        throw new Error('推荐状态已变化，请返回列表查看。');
      return saved;
    }, saved => {
      close();
      onChat(saved);
    });
  }
  function date(row: Preparation, preview = false) {
    const soon = row.expires - now <= day;
    return <span className={soon ? 'gallery-expiring' : 'gallery-date'} title={when(row.expires) + ' 到期'}>
      {soon || preview ? shortWhen(row.expires, now) + ' 到期' : shortWhen(row.published, now)}
    </span>;
  }

  return <section className="companion-prepared" aria-label="为你准备" aria-busy={action.pending}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || action.pending) return;
      if (selected) close();
      else if (searching) { setSearching(false); setQuery(''); }
      else return;
      event.stopPropagation();
    }}>
    <div className="gallery-scroll" ref={page}>
      <div className="companion-prepared__inner">
        <header className="gallery-heading">
          <div><h1>为你准备</h1>
            <p className="companion-prepared__description">未采用的成果最多保留 7 天，预览不延长保留时间。</p>
          </div>
          {!!ready.length && <button type="button" className="pi-icon-button" aria-label={searching ? '关闭搜索' : '搜索为你准备'}
            aria-expanded={searching} onClick={() => { setSearching(!searching); setQuery(''); }}>
            <Icon name="search" size={17} />
          </button>}
        </header>
        {searching && <label className="pa-search"><Icon name="search" size={17} />
          <input autoFocus type="search" maxLength={200} value={query} aria-label="查找为你准备" placeholder="搜索标题、来源或日期"
            onChange={event => setQuery(event.target.value)} />
        </label>}
        {atLimit(view) ? <LimitNotice /> : view.status && <p className="companion-page-status" role="status">{view.status}</p>}
        {hidden && <div className="gallery-undo" role="status"><span>已忽略「{hidden.title}」</span>
          {gallery.undo && <button type="button" className="companion-button is-link" onClick={gallery.undo}>撤回</button>}
        </div>}
        <Message error={gallery.issue} />
        {!!visible.length && <div className="gallery-grid">
          {visible.map(row => <button type="button" key={row.id} className="gallery-tile"
            aria-label={'预览成果 · ' + row.title} aria-pressed={row === item}
            aria-description={unread.has(row.id) ? '未读' : undefined}
            disabled={action.pending} onClick={event => choose(row, event.currentTarget)}>
            <span className="preparation-cover" data-cover={coverFor(row.id)} aria-hidden="true" />
            <strong>{unread.has(row.id) && <i className="gallery-dot" aria-label="未读" />}{row.title}</strong>
            <span className="gallery-source" title={row.source}>{row.source}</span>
            <span className="gallery-meta">{date(row)}<span>预览 <Icon name="forward" size={13} /></span></span>
          </button>)}
        </div>}
        {!visible.length && (ready.length ? <p role="status">没有匹配的成果。</p> :
          <div className="companion-prepared__empty">
            <EmptyArt />
            <h2>{view.busy ? '正在核对资料' : '暂时没有新推荐'}</h2>
            <p>{view.busy || view.prefs.proactive
              ? '有值得看的成果时，我会放在这里。' : '启用主动工作后，值得看的成果会显示在这里。'}</p>
            {onMatters && <button type="button" className="companion-button" onClick={onMatters}>查看我的事项</button>}
          </div>)}
      </div>
    </div>
    {selected && <aside className="gallery-reader" aria-label="成果预览">
      <header><b>成果预览</b>
        <button type="button" className="pi-icon-button" aria-label="关闭预览" disabled={action.pending} onClick={close}>×</button>
      </header>
      <article key={JSON.stringify(selected)}>
        {item && <span className="preparation-cover" data-cover={coverFor(item.id)} aria-hidden="true" />}
        {item?.reason && <small className="gallery-source" title={item.source}>{item.source}</small>}
        <h2 ref={heading} tabIndex={-1}>{item?.title ?? '推荐暂不可用'}</h2>
        {item ? <>
          <div className="gallery-basis">
            <details><summary><Icon name="source" size={15} />准备依据</summary>
              <div>{item.reason && <p>{item.reason}</p>}<span>{item.source}</span></div>
            </details>
            {date(item, true)}
          </div>
          <div className="companion-doc">{item.body.trim() ? <Markdown text={item.body} /> :
            <p role="status">这份成果的正文暂不可用。</p>}</div>
        </> : <p role="status">成果已更新、到期或移除。请在画廊中重新选择。</p>}
        <Message error={action.error} />
      </article>
      {item && <footer>
        <button type="button" className="companion-button" disabled={action.pending || !!hidden}
          onClick={() => { gallery.ignore(item); close(); }}>忽略</button>
        <button type="button" className="companion-button is-primary" disabled={action.pending}
          onClick={() => adopt(item)}>采用并回到主对话</button>
      </footer>}
    </aside>}
  </section>;
}

function matterEntries(view: CompanionView, query: string) {
  const all = !query.trim();
  const goals = view.goals.filter(item => all || personalMatches(query, item.title, goalLabels[item.state],
    when(item.deadline), item.progress, item.next, ...item.stages.map(stage => stage.title), ...item.results.map(result => result.title)));
  const adopted = view.preparations.filter(item => item.state === 'adopted' && !item.goalId &&
    (all || personalMatches(query, item.title, item.reason, item.source, '已采用', when(item.adoptedAt))));
  const archives = (view.restoredMatters ?? []).filter(item => all || personalMatches(query, item.title, item.goal,
    when(item.updated), ...item.tasks.map(task => task.title), ...item.reports.map(report => report.title)));
  return { goals, adopted, archives };
}

export function companionMatterCount(view: CompanionView, query = '') {
  const { goals, adopted, archives } = matterEntries(view, query);
  return goals.length + adopted.length + archives.length;
}

function MatterRow({ icon, title, summary, badge, children, focused }: {
  icon: IconName; title: string; summary?: string; badge: ReactNode; children: ReactNode; focused?: boolean;
}) {
  const [open, setOpen] = useState(!!focused);
  const trigger = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused) {
      setOpen(true);
      trigger.current?.focus();
    }
  }, [focused]);
  return <details className="companion-matter" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary ref={trigger}>
      <Art icon={icon} />
      <span className="companion-matter__name">
        <strong>{title}</strong>{summary && <small>{summary}</small>}
      </span>
      {badge}<span className="companion-chevron" aria-hidden="true" />
    </summary>
    {open && <div className="companion-matter__detail">{children}</div>}
  </details>;
}

export function CompanionUsage({ view, onSettings }: Pick<MattersProps, 'view' | 'onSettings'>) {
  const limit = view.prefs.dailyLimit;
  const capped = limit !== undefined && limit > 0;
  if (!capped && !view.used) return null;
  const exhausted = atLimit(view);
  return <section className="companion-usage" aria-label="今日工作与用量">
    <div className="companion-usage__heading">
      <h3>今日工作与用量</h3>
      {onSettings && <button type="button" className="companion-button" onClick={onSettings}>管理资源限制</button>}
    </div>
    {exhausted && <LimitNotice />}
    <div className="companion-usage__card" data-exhausted={exhausted || undefined}>
      <div className="companion-usage__heading"><strong>主动工作用量</strong>{exhausted && <Badge tone="amber">已到上限</Badge>}</div>
      <p className="companion-usage__amount">{tokenCount.format(view.used)}{capped && ' / ' + tokenCount.format(limit)}</p>
      <p className="companion-muted">Token · {capped ? '仅用于主动工作' : '未设置每日上限'}</p>
      {capped && <progress aria-label="今日主动工作用量" max={limit} value={Math.min(view.used, limit)} />}
    </div>
  </section>;
}

function followupLabel(mode: Goal['followup'], days: number) {
  if (mode === 'once') return '只跟进一次，完成后暂停';
  if (mode === 'progress') return '仅在我更新实际进展时跟进';
  return '每 ' + days + ' 天回顾';
}

function GoalSchedule({ mode, setMode, cadence, setCadence }: {
  mode: GoalFollowup; setMode: (value: GoalFollowup) => void;
  cadence: string; setCadence: (value: string) => void;
}) {
  return <>
    <label>跟进方式<select value={mode} onChange={event => setMode(event.target.value as GoalFollowup)}>
      <option value="periodic">定期回顾</option>
      <option value="once">只跟进一次</option>
      <option value="progress">我更新实际进展时</option>
    </select></label>
    {mode === 'periodic' && <label>回顾间隔（天）<input type="number" required min={1} max={3650}
      value={cadence} onChange={event => setCadence(event.target.value)} /></label>}
  </>;
}

function GoalDetails({ goal }: { goal: Goal }) {
  const stage = currentStage(goal);
  const deadline = when(goal.deadline);
  const created = when(goal.created);
  return <div className="companion-goal-detail">
    <div className="companion-goal-meta">
      {created && <span>{created} 建立</span>}
      <span><Icon name="schedule" size={15} />{deadline ? '截止于 ' + deadline : '未指定截止时间'}</span>
      {underway(goal) && <span>{followupLabel(goal.followup, goal.cadenceDays)}</span>}
    </div>
    <div className="companion-goal-sections">
      <section className="companion-goal-panel">
        <h4>阶段计划</h4>
        {goal.stages.length ? <ol className="companion-stages">
          {goal.stages.map((step, index) => <li key={step.id} data-current={step === stage || undefined}>
            <span className="companion-stages__dot" aria-hidden="true">{step.done ? <Icon name="check" size={15} /> : index + 1}</span>
            <div><strong>{step.title}</strong>
              <small>{step.done ? '阶段已完成' : step === stage ? '当前阶段' : '未完成'}</small>
              {step.tasks.length > 0 && <ul>{step.tasks.map((task, taskIndex) => <li key={taskIndex}>{task}</li>)}</ul>}
            </div>
          </li>)}
        </ol> : <p className="companion-muted">还没有阶段计划。</p>}
      </section>
      <section className="companion-goal-panel">
        <h4>本人进展</h4>
        <p className="companion-protected-text">{goal.progress || '还没有记录本人进展。'}</p>
        {goal.next && underway(goal) && <><h4>下一步</h4><p className="companion-protected-text">{goal.next}</p></>}
        {goal.lastNote && <><h4>跟进状态</h4><p className="companion-goal-note">{goal.lastNote}</p></>}
        {!!goal.progressLog?.length && <details>
          <summary>进展记录</summary>
          <ul className="companion-goal-log">
            {goal.progressLog.map(entry => <li key={entry.id}>
              <small>{[when(entry.at), entry.stageTitle].filter(Boolean).join(' · ')}</small>
              <p className="companion-protected-text">{entry.text}</p>
            </li>)}
          </ul>
        </details>}
      </section>
    </div>
    {!!goal.planChanges?.length && <section className="companion-goal-panel">
      <h4>计划调整</h4>
      <ul className="companion-goal-log">
        {goal.planChanges.map(change => <li key={change.id}>
          <small>{when(change.at)}</small><strong>{change.summary}</strong><p>{change.reason}</p>
        </li>)}
      </ul>
    </section>}
    {!!goal.scheduleLog?.length && <details className="companion-goal-panel">
      <summary>执行记录</summary>
      <ul className="companion-goal-log">
        {goal.scheduleLog.map(entry => <li key={entry.id}>
          <small>{when(entry.at)}</small><strong>{entry.kind === 'coalesced' ? '合并周期' : '跳过执行'} · {entry.count} 次</strong>
          <p>{entry.reason}</p>
        </li>)}
      </ul>
    </details>}
    <section>
      <h4>助理成果</h4>
      {goal.results.length ? goal.results.map(result => <details className="companion-document-row" key={result.id}>
        <summary><Art icon="file" /><span><strong>{result.title}</strong><small>{[when(result.at), result.evidence?.stageTitle].filter(Boolean).join(' · ')}</small></span></summary>
        <div className="companion-doc">{result.body.trim() ? <Markdown text={result.body} /> : <p role="status">这份成果的正文暂不可用。</p>}</div>
      </details>) : <p className="companion-muted">还没有助理成果。</p>}
    </section>
  </div>;
}

function ArchiveFile({ file }: { file: import('../companion-contract').PortableFile }) {
  return <details>
    <summary>{file.name}{file.version && <small title={file.version}> · {file.version.replace(/^delivery-/, '').slice(0, 10)}</small>}</summary>
    {file.body !== undefined ? <Markdown text={file.body} /> : <p className="companion-muted">归档中仅保存文件记录。</p>}
  </details>;
}

function ArchiveDetails({ item }: { item: PortableMatter }) {
  return <div className="companion-archive">
    {item.goal && <p className="companion-protected-text">{item.goal}</p>}
    {item.tasks.map(task => <details className="companion-document-row" key={task.id}>
      <summary><Art icon="file" /><span><strong>{task.title}</strong><small>{when(task.updated)}</small></span></summary>
      <div className="companion-doc">
        {task.goal && <p className="companion-protected-text">{task.goal}</p>}
        {task.summary && <Markdown text={task.summary} />}
        {!!task.runs.length && <ul className="companion-goal-log">{task.runs.map(record => <li key={record.id}>
          <small>{when(record.at)}</small>{record.summary && <p>{record.summary}</p>}
        </li>)}</ul>}
        {task.files.map((file, index) => <ArchiveFile key={index} file={file} />)}
      </div>
    </details>)}
    {item.reports.map((report, index) => <details className="companion-document-row" key={index}>
      <summary><Art icon="history" /><span><strong>{report.title}</strong>
        <small>{report.version ? '第 ' + report.version + ' 版 · ' : ''}{when(report.at)}</small></span></summary>
      <div className="companion-doc">
        <Markdown text={report.body || report.summary} />
        {report.files?.map((file, i) => <ArchiveFile key={i} file={file} />)}
      </div>
    </details>)}
  </div>;
}

export function CompanionMatters({ view, onChat, query = '', onSettings, focusedId, hideUsage }: MattersProps) {
  const { goals, adopted, archives } = matterEntries(view, query);
  return <div className="companion-matters" key={view.owner}>
    {!hideUsage && !query.trim() && <CompanionUsage view={view} onSettings={onSettings} />}
    {!!goals.length && <section className="companion-matters__group">
      <h3>长期目标</h3>
      {goals.sort((a, b) => b.updated - a.updated).map(goal => <MatterRow key={goal.id} icon="goal" title={goal.title} focused={focusedId === goal.id}
        summary={(goal.state === 'paused' && goal.lastNote) || currentStage(goal)?.title || goal.lastNote || goal.progress || when(goal.deadline)}
        badge={<Badge tone={goalTones[goal.state]}>{goalLabels[goal.state]}</Badge>}>
        <GoalDetails goal={goal} />
        <button type="button" className="companion-button is-link" onClick={() => onChat(goal)}>回主对话继续<Icon name="forward" size={15} /></button>
      </MatterRow>)}
    </section>}
    {!!adopted.length && <section className="companion-matters__group">
      <h3>已采用</h3>
      {adopted.sort((a, b) => (b.adoptedAt ?? b.published) - (a.adoptedAt ?? a.published)).map(item =>
        <MatterRow key={item.id} icon="file" title={item.title} focused={focusedId === item.id}
          summary={['来自「为你准备」', when(item.adoptedAt)].filter(Boolean).join(' · ')}
          badge={<Badge tone="green"><Icon name="check" size={15} />已采用</Badge>}>
          <span className="preparation-cover adopted-cover" data-cover={coverFor(item.id)} aria-hidden="true" />
          <PreparationBody item={item} />
          <button type="button" className="companion-button is-link" onClick={() => onChat(item)}>回主对话继续<Icon name="forward" size={15} /></button>
        </MatterRow>)}
    </section>}
    {!!archives.length && <section className="companion-matters__group">
      <h3>迁移归档</h3>
      {archives.sort((a, b) => b.updated - a.updated).map(item => <MatterRow key={item.id} icon="archive" title={item.title}
        summary={[item.status && archivedLabels[item.status], when(item.updated)].filter(Boolean).join(' · ')} badge={<Badge>只读</Badge>}>
        <ArchiveDetails item={item} />
      </MatterRow>)}
    </section>}
  </div>;
}

function ReferenceChip({ title, onDismiss }: { title: string; onDismiss: () => void }) {
  return <div className="companion-reference"><Icon name="reply" size={15} /><strong>{title}</strong>
    <button type="button" aria-label="移除引用" title="移除引用" onClick={onDismiss}>×</button>
  </div>;
}

function GoalCreation({ view, run, onChat, onDismiss }: ChatProps) {
  const [title, setTitle] = useState('');
  const [deadline, setDeadline] = useState('');
  const [cadence, setCadence] = useState('7');
  const [mode, setMode] = useState<GoalFollowup>('periodic');
  const [stages, setStages] = useState('');
  const [proposal, setProposal] = useState<GoalDraft>();
  const action = useAction();

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    action.setError('');
    const names = stages.split(/\r?\n/).map(stage => stage.trim()).filter(Boolean);
    const days = mode === 'periodic' ? Number(cadence) : 7;
    try {
      if (!title.trim()) throw new Error('请填写目标。');
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('回顾间隔须为 1 到 3650 天。');
      if (names.length > 12 || names.some(name => name.length > 120)) throw new Error('最多填写 12 个阶段，每个阶段不超过 120 字。');
      setProposal({ op: 'goalCreate', confirmationId: crypto.randomUUID(), title: title.trim(), deadline: parseDeadline(deadline), cadenceDays: days, followup: mode, stages: names });
    } catch (cause) {
      action.setError(errorText(cause));
    }
  }

  function confirm(draft: GoalDraft) {
    const existing = new Set(view.goals.map(goal => goal.id));
    void action.submit(async () => {
      const next = await run(draft);
      const matches = next.goals.filter(goal => !existing.has(goal.id) && goal.title === draft.title &&
        goal.deadline === draft.deadline && goal.cadenceDays === draft.cadenceDays && goal.followup === draft.followup);
      if (next.owner !== view.owner || matches.length !== 1) throw new Error('暂未能确认新目标，请查看「我的事项」。');
      return matches[0];
    }, onChat);
  }

  return <section className="companion-chat-card" aria-label="建立长期目标" aria-busy={action.pending}>
    <h3>{proposal ? proposal.title : '建立长期目标'}</h3>
    <p className="companion-muted">确认后，助理会按你选择的方式跟进这个目标。</p>
    {proposal ? <>
      <div className="companion-confirm-summary">
        <p>{when(proposal.deadline) ? '截止于 ' + when(proposal.deadline) : '未指定截止时间'} · {followupLabel(proposal.followup, proposal.cadenceDays)}</p>
        {!!proposal.stages?.length && <ol>{proposal.stages.map((stage, index) => <li key={index}>{stage}</li>)}</ol>}
      </div>
      <Message error={action.error} />
      <div className="companion-actions">
        <button type="button" className="companion-button is-primary" disabled={action.pending} onClick={() => confirm(proposal)}>确认建立目标</button>
        <button type="button" className="companion-button" disabled={action.pending} onClick={() => { action.setError(''); setProposal(undefined); }}>调整计划</button>
        <button type="button" className="companion-button is-plain" disabled={action.pending} onClick={onDismiss}>关闭</button>
      </div>
    </> : <form className="companion-goal-form" onSubmit={review}>
      <label>目标<input type="text" value={title} required maxLength={160} onChange={event => setTitle(event.target.value)} /></label>
      <div className="companion-fields">
        <label>截止时间（可选）<input type="datetime-local" step="60" value={deadline} onChange={event => setDeadline(event.target.value)} /></label>
        <GoalSchedule mode={mode} setMode={setMode} cadence={cadence} setCadence={setCadence} />
      </div>
      <label>阶段（可选，每行一个）<textarea rows={2} maxLength={1452} value={stages} onChange={event => setStages(event.target.value)} /></label>
      <Message error={action.error} />
      <div className="companion-actions">
        <button type="submit" className="companion-button is-primary">查看方案</button>
        <button type="button" className="companion-button is-plain" onClick={onDismiss}>关闭</button>
      </div>
    </form>}
  </section>;
}

const decisions = {
  stopRound: ['只停止正在进行的这轮跟进。已有成果不变，下次仍按计划继续。', '确认停止本轮'],
  pause: ['暂停整个目标的后续跟进。恢复后可以继续，已保存的成果仍可查看。', '确认暂停'],
  resume: ['按当前目标、回顾间隔和授权恢复跟进。', '确认恢复'],
  cancel: ['停止这个目标的后续工作，保留已有成果。', '确认取消目标'],
  complete: ['确认你已经实现这个目标。已有成果会保留。', '确认目标已实现'],
} as const;

type GoalPanel = keyof typeof decisions | 'progress' | 'change';

function GoalChanges({ goal, send, dismiss, pending }: {
  goal: Goal; send: (edit: GoalEdit) => void; dismiss: () => void; pending: boolean;
}) {
  const [title, setTitle] = useState(goal.title);
  const [deadline, setDeadline] = useState(deadlineField(goal.deadline));
  const [cadence, setCadence] = useState(String(goal.cadenceDays));
  const [mode, setMode] = useState<GoalFollowup>(goal.followup ?? 'periodic');
  const [error, setError] = useState('');
  const [proposal, setProposal] = useState<GoalEdit>();
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const name = title.trim();
      if (!name) throw new Error('请填写目标。');
      const edit: GoalEdit = { action: 'change' };
      if (name !== goal.title) edit.title = name;
      if (deadline !== deadlineField(goal.deadline)) edit.deadline = parseDeadline(deadline) ?? 0;
      const days = mode === 'periodic' ? Number(cadence) : goal.cadenceDays;
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('回顾间隔须为 1 到 3650 天。');
      if (days !== goal.cadenceDays) edit.cadenceDays = days;
      if (mode !== (goal.followup ?? 'periodic')) edit.followup = mode;
      if (edit.title === undefined && edit.deadline === undefined && edit.cadenceDays === undefined && !edit.followup)
        throw new Error('请修改目标、截止时间、跟进方式或回顾间隔。');
      setError('');
      setProposal(edit);
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  return proposal ? <div className="companion-goal-form">
    <div className="companion-confirm-summary">
      <strong>确认更改</strong>
      {proposal.title !== undefined && <p>目标改为 {proposal.title}</p>}
      {proposal.followup ? <p>跟进方式改为{followupLabel(proposal.followup, proposal.cadenceDays ?? goal.cadenceDays)}</p>
        : proposal.cadenceDays !== undefined && <p>回顾间隔改为每 {proposal.cadenceDays} 天</p>}
      {proposal.deadline !== undefined && <p>{proposal.deadline ? '截止时间改为 ' + when(proposal.deadline) : '移除截止时间'}</p>}
    </div>
    <div className="companion-actions">
      <button type="button" className="companion-button is-primary" disabled={pending} onClick={() => send(proposal)}>确认更改</button>
      <button type="button" className="companion-button" disabled={pending} onClick={() => setProposal(undefined)}>返回编辑</button>
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={dismiss}>关闭</button>
    </div>
  </div> : <form className="companion-goal-form" onSubmit={review}>
    <label>目标<input type="text" value={title} required maxLength={160} onChange={event => setTitle(event.target.value)} /></label>
    <div className="companion-fields">
      <label>截止时间（可选）<input type="datetime-local" step="60" value={deadline} onChange={event => setDeadline(event.target.value)} /></label>
      <GoalSchedule mode={mode} setMode={setMode} cadence={cadence} setCadence={setCadence} />
    </div>
    <Message error={error} />
    <div className="companion-actions">
      <button type="submit" className="companion-button is-primary">查看更改</button>
      <button type="button" className="companion-button is-plain" onClick={dismiss}>关闭</button>
    </div>
  </form>;
}

function GoalProgress({ goal, send, dismiss, pending }: {
  goal: Goal; send: (edit: GoalEdit) => void; dismiss: () => void; pending: boolean;
}) {
  const [progress, setProgress] = useState('');
  const [stageId, setStageId] = useState('');
  const selectedStage = goal.stages.find(stage => stage.id === stageId);
  return <form className="companion-goal-form" onSubmit={event => {
    event.preventDefault();
    if (progress.trim()) send({ action: 'progress', progress: progress.trim(), stageId: stageId || undefined });
  }}>
    <label>本人实际进展<textarea rows={2} required maxLength={4000} value={progress} disabled={pending}
      onChange={event => setProgress(event.target.value)} /></label>
    {!!goal.stages.length && <label>对应阶段（可选）<select value={stageId} disabled={pending} onChange={event => setStageId(event.target.value)}>
      <option value="">整个目标</option>{goal.stages.map(stage => <option key={stage.id} value={stage.id}>{stage.title}</option>)}
    </select></label>}
    <div className="companion-actions">
      <button type="submit" className="companion-button is-primary" disabled={pending || !progress.trim()}>保存进展</button>
      {selectedStage && !selectedStage.done && <button type="button" className="companion-button" disabled={pending}
        onClick={() => send({ action: 'complete', stageId: selectedStage.id, progress: progress.trim() || undefined })}>确认已完成此阶段</button>}
      <button type="button" className="companion-button is-plain" disabled={pending} onClick={dismiss}>关闭</button>
    </div>
  </form>;
}

function GoalControls({ goal, view, run, onDismiss }: ChatProps & { goal: Goal }) {
  const [panel, setPanel] = useState<{ type: GoalPanel; version: number; roundId?: string }>();
  const [showDetails, setShowDetails] = useState(false);
  const action = useAction();
  const outdated = panel && (panel.version !== goal.version ||
    (panel.type === 'stopRound' && panel.roundId !== goal.activeRound));

  function open(type?: GoalPanel) {
    action.setError('');
    setPanel(type ? { type, version: goal.version, roundId: goal.activeRound } : undefined);
  }

  function send(edit: GoalEdit) {
    if (!panel || outdated) return;
    void action.submit(async () => {
      const next = await run({ op: 'goalUpdate', id: goal.id, version: panel.version, ...edit });
      const saved = next.goals.find(candidate => candidate.id === goal.id);
      if (next.owner !== view.owner || !saved || saved.version <= panel.version) throw new Error('暂未能确认更改，请查看当前目标状态。');
    }, () => setPanel(undefined));
  }

  return <section className="companion-chat-card" aria-label="当前目标" aria-busy={action.pending}>
    <div className="companion-chat-heading">
      <ReferenceChip title={goal.title} onDismiss={onDismiss} />
      <Badge tone={goalTones[goal.state]}>{goalLabels[goal.state]}</Badge>
      <button type="button" className="companion-button is-link" aria-expanded={showDetails}
        onClick={() => setShowDetails(value => !value)}>{showDetails ? '收起详情' : '查看目标'}</button>
    </div>
    {goal.lastNote && !showDetails && <p className="companion-muted" role="status">{goal.lastNote}</p>}
    {showDetails && <GoalDetails goal={goal} />}
    <Message error={action.error} />
    {panel ? <>
      {outdated ? <div className="companion-actions">
        <p className="companion-muted" role="status">事项状态已更新，请重新打开操作。</p>
        <button type="button" className="companion-button" disabled={action.pending} onClick={() => open()}>返回目标</button>
      </div> : panel.type === 'progress' ? <GoalProgress goal={goal} send={send} dismiss={() => open()} pending={action.pending} />
        : panel.type === 'change' ? <GoalChanges goal={goal} send={send} dismiss={() => open()} pending={action.pending} />
          : <div className="companion-goal-form">
            <p>{panel.type === 'resume' ? '确认恢复跟进。' + followupLabel(goal.followup, goal.cadenceDays) + '。'
              : panel.type === 'stopRound' && goal.followup === 'once' ? '停止单次跟进，已有成果保留。'
              : decisions[panel.type][0]}</p>
            <div className="companion-actions">
              <button type="button" className={'companion-button ' + (panel.type === 'cancel' ? 'is-danger' : 'is-primary')}
                disabled={action.pending} onClick={() => send({ action: panel.type, ...(panel.type === 'stopRound' && { roundId: panel.roundId }) })}>{decisions[panel.type][1]}</button>
              <button type="button" className="companion-button is-plain" disabled={action.pending} onClick={() => open()}>返回</button>
            </div>
          </div>}
    </> : underway(goal) && <div className="companion-actions companion-goal-actions">
      {goal.state === 'paused' && <button type="button" className="companion-button is-primary" onClick={() => open('resume')}>恢复跟进</button>}
      <button type="button" className="companion-button" onClick={() => open('progress')}>更新进展</button>
      <button type="button" className="companion-button" onClick={() => open('change')}>调整目标</button>
      {goal.activeRound && <button type="button" className="companion-button" onClick={() => open('stopRound')}>停止本轮</button>}
      {goal.state === 'active' && <button type="button" className="companion-button" onClick={() => open('pause')}>暂停跟进</button>}
      <button type="button" className="companion-button is-plain" onClick={() => open('complete')}>标记目标已实现</button>
      <button type="button" className="companion-button is-plain is-danger" onClick={() => open('cancel')}>取消目标</button>
    </div>}
  </section>;
}

function ChatPreparation({ item, view, run, onDismiss }: Pick<ChatProps, 'view' | 'run' | 'onDismiss'> & { item: Preparation }) {
  const [show, setShow] = useState(false);
  const [text, setText] = useState('');
  const [revision, setRevision] = useState<{ version: number; confirm?: boolean }>();
  const action = useAction();

  function edit() {
    action.setError('');
    setRevision({ version: item.version });
  }

  function confirm(version: number, request: string) {
    if (!request || version !== item.version) return;
    void action.submit(async () => {
      const next = await run({ op: 'revise', id: item.id, version, text: request });
      const saved = next.preparations.find(candidate => candidate.id === item.id && candidate.state === 'adopted');
      if (next.owner !== view.owner || !saved || saved.sessionId !== item.sessionId || saved.version <= version) {
        throw new Error('暂未能确认修订，请查看当前成果版本。');
      }
    }, () => {
      setRevision(undefined);
      setText('');
      setShow(true);
    });
  }

  return <section className="companion-chat-card" aria-label="当前引用的成果" aria-busy={action.pending}>
    <div className="companion-chat-heading">
      <ReferenceChip title={item.title} onDismiss={onDismiss} />
      <Badge tone="green">已采用</Badge>
      <button type="button" className="companion-button is-link" aria-expanded={show}
        onClick={() => setShow(value => !value)}>{show ? '收起成果' : '查看成果'}</button>
      {!revision && <button type="button" className="companion-button" onClick={edit}>继续完善</button>}
    </div>
    {show && <PreparationBody item={item} />}
    <Message error={action.error} />
    {revision && <div className="companion-revision">
      {revision.version !== item.version ? <div className="companion-actions">
        <p className="companion-muted" role="status">成果已更新，请重新核对后提交。</p>
        <button type="button" className="companion-button" disabled={action.pending} onClick={() => { edit(); setShow(true); }}>查看最新版本并编辑</button>
      </div> : revision.confirm ? <>
        <div className="companion-confirm-summary"><strong>本次修改要求</strong><p className="companion-protected-text">{text.trim()}</p></div>
        <div className="companion-actions">
          <button type="button" className="companion-button is-primary" disabled={action.pending}
            onClick={() => confirm(revision.version, text.trim())}>{action.pending ? '正在完善…' : '确认继续完善'}</button>
          <button type="button" className="companion-button" disabled={action.pending} onClick={edit}>返回编辑</button>
          <button type="button" className="companion-button is-plain" disabled={action.pending} onClick={() => setRevision(undefined)}>关闭</button>
        </div>
      </> : <form className="companion-goal-form" onSubmit={event => {
        event.preventDefault();
        if (text.trim()) setRevision({ version: revision.version, confirm: true });
      }}>
        <label>修改要求<textarea autoFocus required rows={2} maxLength={2000} value={text} onChange={event => setText(event.target.value)} /></label>
        <div className="companion-actions">
          <button type="submit" className="companion-button is-primary" disabled={!text.trim()}>核对修改要求</button>
          <button type="button" className="companion-button is-plain" onClick={() => setRevision(undefined)}>关闭</button>
        </div>
      </form>}
    </div>}
  </section>;
}

export function CompanionChat(props: ChatProps) {
  const { item, createGoal, view, onChat, onDismiss } = props;
  let content: ReactNode;
  if (createGoal) content = <GoalCreation key={view.owner} {...props} />;
  else if (!item) content = <button type="button" className="companion-button is-plain companion-chat-new" onClick={() => onChat()}>
    <Icon name="plus" size={16} />建立长期目标
  </button>;
  else if ('sessionId' in item) {
    const preparation = view.preparations.find(candidate => candidate.id === item.id && candidate.state === 'adopted');
    if (preparation) content = <ChatPreparation key={preparation.id} {...props} item={preparation} />;
  } else {
    const goal = view.goals.find(candidate => candidate.id === item.id);
    if (goal) content = <GoalControls key={goal.id} {...props} goal={goal} />;
  }
  return <div className="companion-chat" key={view.owner}>
    {content ?? <div className="companion-chat-unavailable">
      <span role="status">引用的事项暂不可用。</span>
      <button type="button" className="companion-button is-plain" onClick={onDismiss}>移除引用</button>
    </div>}
    {props.materials}
    <CompanionOutgoing view={view} run={props.run} />
  </div>;
}
