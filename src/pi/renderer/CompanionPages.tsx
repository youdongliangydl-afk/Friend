import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { CompanionProps, CompanionView, Goal, PortableMatter, Preparation } from '../companion-contract';
import { GoalCreation, GoalControls } from './CompanionGoalChat';
import { GoalDetails, goalLabels, goalSummary, goalTones } from './GoalDetails';
import { CompanionOutgoing } from './CompanionOutgoing';
import { errorText } from './personal-bridge';
import { personalMatches } from './personal-matter-view';

type PreparedProps = CompanionProps & { onMatters?: () => void };
type MattersProps = CompanionProps & { query?: string; onSettings?: () => void; focusedId?: string; hideUsage?: boolean };
type ChatProps = CompanionProps & { onGoalHandled?:()=>void; goalRequest?: import('./goal-proposal').GoalRequest; materials?: ReactNode; item?: Preparation | Goal; createGoal?: boolean; onDismiss: () => void };
const archivedLabels = { todo: '待开始', doing: '进行中', done: '已完成' };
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
  today.setDate(today.getDate() + 1);
  if (day === today.toDateString()) return '明天 ' + timeOfDay.format(at);
  return when(at);
}

function atLimit({ prefs, used }: CompanionView) {
  return prefs.dailyLimit !== undefined && prefs.dailyLimit > 0 && used >= prefs.dailyLimit;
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
  return <PreparedPage key={props.view.owner} {...props} />;
}

function PreparedPage({ view, run, onChat, onMatters }: PreparedProps) {
  const [selected, setSelected] = useState<string>();
  const [, tick] = useState(0);
  const action = useAction();
  const page = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const listPosition = useRef(0);
  const now = Date.now();
  const ready = view.preparations.filter(item => item.state === 'ready' && !item.goalId && item.expires > now)
    .sort((a, b) => b.published - a.published);
  const nextExpiry = ready.reduce((next, item) => Math.min(next, item.expires), Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => tick(value => value + 1), Math.max(1, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  useEffect(() => {
    if (page.current) page.current.scrollTop = selected ? 0 : listPosition.current;
    if (selected) heading.current?.focus({ preventScroll: true });
  }, [selected]);

  function choose(id?: string) {
    if (id) listPosition.current = page.current?.scrollTop ?? 0;
    action.setError('');
    setSelected(id);
  }

  function decide(item: Preparation, op: 'adopt' | 'ignore') {
    void action.submit(async () => {
      if (item.expires <= Date.now()) throw new Error('这条推荐已过期。');
      const next = await run({ op, id: item.id, version: item.version });
      const saved = next.preparations.find(candidate => candidate.id === item.id);
      if (next.owner !== view.owner || (op === 'adopt'
        ? saved?.state !== 'adopted' || saved.sessionId !== item.sessionId
        : saved !== undefined)) throw new Error('推荐状态已变化，请返回列表查看。');
      return saved;
    }, saved => {
      setSelected(undefined);
      if (op === 'adopt' && saved) onChat(saved);
    });
  }

  function decisions(item: Preparation) {
    return <div className="companion-actions">
      <button type="button" className="companion-button is-plain" disabled={action.pending}
        onClick={() => decide(item, 'ignore')}>忽略</button>
      <button type="button" className="companion-button is-primary" disabled={action.pending}
        onClick={() => decide(item, 'adopt')}>采用</button>
    </div>;
  }

  const item = ready.find(candidate => candidate.id === selected);
  return <section className="companion-prepared" aria-label="为你准备" aria-busy={action.pending} ref={page}>
    <div className="companion-prepared__inner">
      {selected ? <>
        <div className="companion-preview-bar">
          <button type="button" className="companion-button is-plain" disabled={action.pending} onClick={() => choose()}>
            <Icon name="back" size={16} />返回推荐列表
          </button>
          {item && <span>{when(item.published)} 首次推荐</span>}
        </div>
        <h1 tabIndex={-1} ref={heading}>{item?.title ?? '推荐暂不可用'}</h1>
        {item ? <>
          {item.reason && <p className="companion-prepared__description">{item.reason}</p>}
          <div className="companion-preview"><PreparationBody item={item} /></div>
          <Message error={action.error} />
          <div className="companion-preview-footer">
            <p>采用后转入「我的事项」，在主对话继续。</p>{decisions(item)}
          </div>
        </> : <p className="companion-prepared__description" role="status">这条推荐已过期或已从列表移除。</p>}
      </> : <>
        <h1>为你准备</h1>
        <p className="companion-prepared__description">{ready.length
          ? '未采用的推荐最多保留 7 天。预览不会延长保留时间。'
          : '根据你允许的关注范围，优先展示值得现在看的结果。'}</p>
        {atLimit(view) ? <LimitNotice /> : view.status && <p className="companion-page-status" role="status">{view.status}</p>}
        <Message error={action.error} />
        {ready.length ? <div className="companion-prepared__list">
          {ready.map(item => <article className="companion-preparation" key={item.id}>
            <Art icon={item.source.startsWith('系统日历') ? 'schedule' : 'file'}
              tone={item.source.startsWith('系统日历') ? 'green' : undefined} />
            <div className="companion-preparation__content">
              <div className="companion-preparation__meta">
                {item.source && <span><Icon name="smart" size={16} />{item.source}</span>}
                <span title={when(item.expires) + ' 移除'}>{item.expires - now <= 86_400_000
                  ? shortWhen(item.expires, now) + ' 移除' : shortWhen(item.published, now)}</span>
              </div>
              <h2>{item.title}</h2>
              {item.reason && <p>{item.reason}</p>}
              <div className="companion-preparation__actions">
                <button type="button" className="companion-button is-link" aria-label={'预览成果 · ' + item.title}
                  disabled={action.pending} onClick={() => choose(item.id)}>预览成果<Icon name="forward" size={15} /></button>
                {decisions(item)}
              </div>
            </div>
          </article>)}
        </div> : <>
          <div className="companion-prepared__empty">
            <EmptyArt />
            <h2>{view.busy ? '正在核对资料' : '暂时没有新推荐'}</h2>
            <p>{view.busy || view.prefs.proactive
              ? '有值得看的成果时，我会放在这里。' : '启用主动服务后，值得看的成果会显示在这里。'}</p>
            {onMatters && <button type="button" className="companion-button" onClick={onMatters}>查看我的事项</button>}
          </div>
          <p className="companion-prepared__footnote">已采用的成果可以在「我的事项」查看。可以在设置中调整关注方向。</p>
        </>}
      </>}
    </div>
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
        summary={goalSummary(goal)}
        badge={<Badge tone={goalTones[goal.state]}>{goalLabels[goal.state]}</Badge>}>
        <GoalDetails goal={goal} />
        <button type="button" className="companion-button is-link" onClick={() => onChat(goal)}>回主对话继续<Icon name="forward" size={15} /></button>
      </MatterRow>)}
    </section>}
    {!!adopted.length && <section className="companion-matters__group">
      <h3>已采用的成果</h3>
      {adopted.sort((a, b) => (b.adoptedAt ?? b.published) - (a.adoptedAt ?? a.published)).map(item =>
        <MatterRow key={item.id} icon="file" title={item.title} focused={focusedId === item.id}
          summary={['来自为你准备', when(item.adoptedAt)].filter(Boolean).join(' · ')}
          badge={<Badge tone="green"><Icon name="check" size={15} />已采用</Badge>}>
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
  if (createGoal) content = <GoalCreation key={props.goalRequest?.id ?? view.owner} {...props} />;
  else if (!item) content = <button type="button" className="companion-button is-plain companion-chat-new" onClick={() => onChat()}>
    <Icon name="plus" size={16} />建立长期目标
  </button>;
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
