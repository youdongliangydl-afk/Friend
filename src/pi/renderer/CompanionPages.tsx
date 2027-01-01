import { PreparationChange } from './PreparationChange';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { CompanionProps, CompanionView, Goal, PortableMatter, Preparation } from '../companion-contract';
import { GoalCreation, GoalControls } from './CompanionGoalChat';
import { GoalDetails, goalLabels, goalSummary, goalTones } from './GoalDetails';
import { CompanionOutgoing } from './CompanionOutgoing';
import { errorText } from './personal-bridge';
import { personalMatches } from './personal-matter-view';
import { coverFor, day, usePreparationGallery, visiblePreparations } from './preparation-gallery';
import { WatchMatter } from './PersonalWatch';
import { watchStates } from './personal-watch';

type PreparedProps = CompanionProps & {
  onMatters?: (target?: string) => void;
  gallery?: ReturnType<typeof usePreparationGallery>;
  focusedId?: string;
};
type MattersProps = CompanionProps & { query?: string; onSettings?: () => void; focusedId?: string; hideUsage?: boolean };
type ChatProps = CompanionProps & { onGoalHandled?:()=>void; goalRequest?: import('./goal-proposal').GoalRequest; materials?: ReactNode; item?: Preparation | Goal; createGoal?: boolean; onDismiss: () => void };
const archivedLabels = { todo: '待开始', doing: '进行中', done: '已完成' };
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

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

function atLimit({ prefs, used }: CompanionView) {
  return prefs.monthlyLimit !== undefined && used >= prefs.monthlyLimit;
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
  return <p className="companion-limit" role="status">本月主动工作预算已用完。</p>;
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
  const newer = item?.invalidated?.latestId && ready.find(row => row.id === item.invalidated?.latestId && !row.invalidated);
  const linked = item?.invalidated?.watchId && view.watches?.find(w =>
    w.id === item.invalidated?.watchId && w.result && !w.result.dismissed);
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
            <p className="companion-prepared__description">未采用的成果保留 7 天</p>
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
        {hidden && !hidden.watchId && <div className="gallery-undo" role="status"><span>已忽略「{hidden.title}」</span>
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
            <span className="gallery-source" title={row.source}>{row.invalidated ? '建议已失效' : row.source}</span>
            <span className="gallery-meta">{date(row)}<span>预览 <Icon name="forward" size={13} /></span></span>
          </button>)}
        </div>}
        {!visible.length && (ready.length ? <p role="status">没有匹配的成果。</p> :
          <div className="companion-prepared__empty">
            <EmptyArt />
            <h2>{view.busy ? '正在核对资料' : '暂时没有新推荐'}</h2>
            {onMatters && <button type="button" className="companion-button" onClick={() => onMatters()}>查看我的事项</button>}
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
        {item?.invalidated ? <PreparationChange item={item} onLatest={newer
          ? () => setSelected({ id: newer.id, version: newer.version })
          : linked && onMatters ? () => onMatters(linked.id) : undefined}/> : item ? <>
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
      {item && !item.invalidated && <footer>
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
  const watches = (view.watches ?? []).filter(watch => !watch.anchor.startsWith('reply-watch-')).filter(watch => all || personalMatches(query,
    watch.title, watchStates[watch.state], watch.reason ?? '', when(watch.deadline), watch.result?.summary ?? '',
    ...watch.targets.map(t => t.object), ...(watch.result?.drafts ?? []).map(d => d.title),
    ...(watch.archived ?? []).map(d => d.title)));
  const goals = view.goals.filter(item => all || personalMatches(query, item.title, goalLabels[item.state],
    when(item.deadline), item.progress, item.next, ...item.stages.map(stage => stage.title), ...item.results.map(result => result.title)));
  const adopted = view.preparations.filter(item => item.state === 'adopted' && !item.goalId && !item.watchId &&
    (all || personalMatches(query, item.title, item.reason, item.source, '已采用', when(item.adoptedAt))));
  const archives = (view.restoredMatters ?? []).filter(item => all || personalMatches(query, item.title, item.goal,
    when(item.updated), ...item.tasks.map(task => task.title), ...item.reports.map(report => report.title)));
  return { goals, adopted, archives, watches };
}

export function companionMatterCount(view: CompanionView, query = '') {
  const { goals, adopted, archives, watches } = matterEntries(view, query);
  return goals.length + adopted.length + archives.length + watches.length;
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

export function CompanionMatters({ view, run, onChat, onSettings, query = '', focusedId }: MattersProps) {
  const { goals, adopted, archives, watches } = matterEntries(view, query);
  return <div className="companion-matters" key={view.owner}>
    {!!watches.length && <section className="companion-matters__group">
      <h3>跟进安排</h3>
      {watches.sort((a, b) => b.updated - a.updated).map(watch =>
        <MatterRow key={watch.id} icon="schedule" title={watch.title} focused={focusedId === watch.id}
          summary={when(watch.deadline) + ' 截止'}
          badge={<Badge tone={watch.state === 'active' ? 'green' : 'muted'}>{watchStates[watch.state]}</Badge>}>
          <WatchMatter key={watch.version} watch={watch} view={view} run={run} onSettings={onSettings}/>
        </MatterRow>)}
    </section>}
    {!!goals.length && <section className="companion-matters__group">
      <h3>长期目标</h3>
      {goals.sort((a, b) => b.updated - a.updated).map(goal => <MatterRow key={goal.id} icon="goal" title={goal.title} focused={focusedId === goal.id}
        summary={goalSummary(goal)}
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
          {item.invalidated ? <PreparationChange item={item}/> : <>
            <PreparationBody item={item} />
            <button type="button" className="companion-button is-link" onClick={() => onChat(item)}>回主对话继续<Icon name="forward" size={15} /></button>
          </>}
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

  if (item.invalidated) return <section className="companion-chat-card">
    <ReferenceChip title={item.title} onDismiss={onDismiss} />
    <PreparationChange item={item} />
  </section>;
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
  const { item, createGoal, view, onDismiss } = props;
  let content: ReactNode;
  if (createGoal) content = <GoalCreation key={props.goalRequest?.id ?? view.owner} {...props} />;
  else if (!item) content = <></>;
  else if ('sessionId' in item) {
    const preparation = view.preparations.find(candidate => candidate.id === item.id && candidate.state === 'adopted');
    if (preparation) content = <ChatPreparation key={preparation.id} {...props} item={preparation} />;
  } else {
    const goal = view.goals.find(candidate => candidate.id === item.id);
    if (goal) content = <GoalControls key={props.goalRequest?.id ?? goal.id} {...props} goal={goal} />;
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
