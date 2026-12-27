import { useMemo, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import type { Task } from '../shared';
import { Icon } from '../../renderer/Icons';
import { FriendMark } from './FriendMark';
import { canDraftAnswer } from './personal-reply';
import { FollowupSummary, RevisionScope } from './PersonalContinuity';
import type { PersonalContinuityView, PersonalRevisionView } from '../personal-continuity-contract';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';
import {
  decisionPrompt, decisionSummary, displayName, matterBackground, matterName, matterProgress, matterReports,
  personalMatches, personalMatterGroups, type MatterReport,
} from './personal-matter-view';

type Tab = 'matters' | 'files' | 'history';
type Props = {
  tab: Tab;
  setTab: (tab: Tab) => void;
  activeReport?: string;
  reportTimes: ReadonlyMap<string, number>;
  groups: MatterGroup[];
  unavailableMatterIds?: readonly string[];
  background?: ReturnType<typeof matterBackground>;
  reports?: ReadonlyMap<string, ReceiptCard[]>;
  /** Draft and reading position have different lifetimes. Browsing never changes the draft. */
  reference?: string;
  replying?: boolean;
  browseKey?: string;
  onBrowse?: (key?: string) => void;
  onQuote: (group: MatterGroup) => void;
  onAnswer?: (decision: PersonalDecision) => void;
  continuity?: PersonalContinuityView[];
  revisions?: PersonalRevisionView[];
  onFollowup?: (plan: PersonalContinuityView) => void;
  onOpenReport: (id: string, group: MatterGroup, version?: number) => void;
  expanded: boolean;
  decisions: PersonalDecision[];
  onFile?: (task: Task, file: TaskFile, reportId: string) => void;
  onClose: () => void;
  onExpand: () => void;
};

const tabs = { matters: '助理工作台', files: '文件', history: '历史汇报' } as const;
const reportDate = (at?: number) => at === undefined ? '' :
  new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Status({ label }: { label: string }) {
  return <span className="pa-matter__status" data-status={label}>{label}</span>;
}

export function MatterRail(props: Props) {
  const { tab, setTab, activeReport, reportTimes, reports, reference, onQuote, onOpenReport, decisions, onFile } = props;
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [localKey, setLocalKey] = useState<string>();
  const browse = props.onBrowse ?? setLocalKey;
  const reading = tab === 'matters' ? props.onBrowse ? props.browseKey : props.browseKey ?? localKey : undefined;
  const groups = useMemo(() => personalMatterGroups(props.groups), [props.groups]);
  const history = useMemo(() => matterReports(groups, reports, reportTimes), [groups, reports, reportTimes]);
  const restricted = new Set(props.unavailableMatterIds);
  const items = groups.map(group => {
    const readOnly = group.key.startsWith('matter:') && restricted.has(group.id);
    // A decision bound to the whole matter cannot be inferred from the surviving branch.
    const asks = readOnly ? [] : decisions.filter(d => d.matterId && group.key === 'matter:' + d.matterId);
    const versions = history.get(group.key) ?? [];
    const plans = readOnly ? [] : props.continuity?.filter(p => group.key === 'matter:' + p.matterId) ?? [];
    const revision = !readOnly && props.revisions?.find(r => group.key === 'matter:' + r.matterId);
    const proposal = plans.find(p => p.status === 'proposed');
    const status = matterProgress(group, asks, versions.find(v => !v.archived) ?? versions[0]);
    return { group, name: matterName(group), status, asks, versions, readOnly, plans, revision, proposal };
  });
  const current = items.find(item => item.group.key === reading);
  const visible = items.filter(item => personalMatches(query, item.name, item.status.label, item.status.text,
    ...item.asks.map(decisionSummary), ...item.versions.flatMap(v => v.files.map(({ file }) => displayName(file.path)))));
  const buckets = [
    { label: '等你处理', rows: visible.filter(i => i.asks.length || i.proposal) },
    { label: '近期事项', rows: visible.filter(i => !i.asks.length && !i.proposal) },
  ];
  const versions = items.flatMap(item => item.versions.map(report => ({ item, report })))
    .sort((a, b) => (b.report.at ?? 0) - (a.report.at ?? 0));

  const select = (group: MatterGroup, readOnly: boolean) => {
    browse(group.key);
    if (!readOnly) onQuote(group);
  };
  function openTab(next: Tab) {
    browse(undefined);
    setSearch(false);
    setQuery('');
    setTab(next);
  }
  function edition(group: MatterGroup, report: MatterReport) {
    const history = items.find(item => item.group.key === group.key)?.versions ?? [];
    const label = report.version === undefined ? '' : '第 ' + report.version + ' 版';
    const needsIndex = history.length > 1 && (!label ||
      history.some(other => other.id !== report.id && other.version === report.version));
    return needsIndex ? [label, '汇报 ' + (history.length - history.indexOf(report))].filter(Boolean).join(' · ') : label;
  }
  function reportRow(group: MatterGroup, report: MatterReport, inList = false) {
    const { id, version, at } = report;
    const grouped = !inList && report.files.length > 0;
    const label = edition(group, report);
    return (
      <button type="button" className="pa-report" data-report-id={id} key={JSON.stringify([group.key, id])}
        aria-current={activeReport === id ? 'location' : undefined}
        aria-label={['定位原汇报', matterName(group), label, reportDate(at), report.archived && '旧版只读'].filter(Boolean).join(' · ')}
        onClick={() => onOpenReport(id, group, version)}>
        <span>
          {label && <b>{label}　</b>}
          {inList ? matterName(group) : !report.complete ? '进展汇报' : !grouped && '事项汇报'}
          {report.archived && <small>旧版 · 只读</small>}
          {!grouped && at !== undefined && <small title={new Date(at).toLocaleString('zh-CN')}>{reportDate(at)}</small>}
        </span>
        <span className="pa-report__action">定位原汇报<Icon name="forward" size={13}/></span>
      </button>
    );
  }
  function files(group: MatterGroup, report: MatterReport, grouped = false) {
    return report.files.map(({ task, file }, index) => {
      const unavailable = file.snapshotAvailable === false;
      const label = [edition(group, report), reportDate(report.at)].filter(Boolean).join(' · ');
      const name = displayName(file.path);
      const sameName = report.files.some(other => other.file !== file && displayName(other.file.path) === name);
      return (
        <button type="button" key={JSON.stringify([report.id, task.id, file.path, file.version])} className="pa-file"
          onClick={() => onFile && !unavailable ? onFile(task, file, report.id) : onOpenReport(report.id, group, report.version)}>
          <Icon name="file" size={20} />
          <span className="pa-file__body">
            <span className="pa-file__name" title={name}>{sameName ? name + ' · 文件 ' + (index + 1) : name}</span>
            <small className="pa-file__meta">{[label, unavailable ? '这版文件暂不可用，查看原汇报' :
              !onFile ? '查看原汇报' : !grouped && '查看文件'].filter(Boolean).join(' · ')}</small>
          </span>
          {grouped && !unavailable && onFile && <span className="pa-file-action">查看文件</span>}
          <Icon name="forward" size={14} />
        </button>
      );
    });
  }
  function detail() {
    const back = (
      <div className="pa-detail__bar">
        <button type="button" aria-label="返回事项" onClick={() => browse(undefined)}>
          <Icon name="back" size={15} />我的事项
        </button>
      </div>
    );
    if (!current) return <>{back}<p className="pa-empty" role="status">暂时无法查看这件事</p></>;
    const { group, name, status, asks, versions, readOnly } = current;
    const linked = !readOnly && (reference === group.key || (group.key.startsWith('task:') && reference === group.id));
    const background = !readOnly && (props.background?.key === group.key
      ? props.background : matterBackground(group, undefined));
    const latest = versions.find(v => !v.archived);
    // Only fold the generated file list, never an authored conclusion or
    // a failure, a pending decision, a missing snapshot or an access change.
    const grouped = versions.some(report => report.files.length);
    const fold = !readOnly && status.label === '已完成' && !!latest?.files.length &&
      latest.complete && !latest.verification && latest.files.every(({ file }) => file.snapshotAvailable);
    return <>
      {back}
      <section className="pa-overview" data-linked={linked || undefined}>
        <div><h2 className="pa-detail__title">{name}</h2><Status label={status.label} /></div>
        {readOnly ? <span className="pa-quote" role="status">部分项目授权已变化，仅可查看。</span> :
          linked ? <span className="pa-quote"><Icon name="reply" size={15} />{props.replying ? '正在主对话答复' : '主对话持续引用中'}</span> :
          <button type="button" className="pa-quote" onClick={() => onQuote(group)}>
            <Icon name="reply" size={15} />在主对话引用
          </button>}
      </section>
      {background && <section className="pa-detail__section">
        <h3>{background.label}</h3><p className="pa-detail__goal pa-background">{background.text}</p>
      </section>}
      {asks.length ? <section className="pa-detail__section">
        <h3>需要你处理</h3>
        {asks.map(d => <div key={d.id} className="pa-question">
          <strong>{decisionSummary(d)}</strong>
          {props.onAnswer && canDraftAnswer(d) ? <>
            {d.detail && d.detail.trim() !== d.title.trim() &&
              <p className="pa-question-context">{d.detail}</p>}
            <button type="button" className="pa-to-chat" onClick={() => props.onAnswer?.(d)}>
              {d.recommendation || d.recommendedChoiceId ? '回主对话查看建议' :
                d.choices.length ? '回主对话查看选项' : '回主对话补充说明'}<Icon name="forward" size={13}/>
            </button></> : <p>{decisionPrompt(d)}</p>}
        </div>)}
      </section> : !fold && <section className="pa-detail__section">
        <h3>{readOnly ? '可见部分的进展' : status.label === '已完成' ? '处理结果' : '当前进展'}</h3>
        <p className="pa-detail__goal">{readOnly ? status.label : status.text}</p>
      </section>}
      {!readOnly && latest?.verification && <section className="pa-detail__section pa-verified-detail">
        {latest.verification.limitations.some(text => text !== status.text) && <>
          <h3>资料与核对范围</h3>
          {latest.verification.limitations.map((text, i) => text === status.text ? null : <p key={i}>{text}</p>)}
        </>}
        {latest.verification.nextStep && latest.verification.nextStep !== status.text &&
          <p><b>下一步</b>　{latest.verification.nextStep}</p>}
        <button type="button" className="pa-to-chat" onClick={() => onOpenReport(latest.id, group, latest.version)}>
          <Icon name="chat" size={15}/>回主对话看{status.label === '已完成' ? '交付' : '上次汇报'}<Icon name="forward" size={13}/>
        </button>
      </section>}
      {current.revision && <RevisionScope revision={current.revision} finished={status.label === '已完成'} />}
      {current.plans.length > 0 && <section className="pa-detail__section">
        <h3>后续跟进</h3>
        {current.plans.map(plan => <FollowupSummary key={plan.id} plan={plan} onShow={props.onFollowup}/>)}
      </section>}
      {grouped ? <section className="pa-detail__section pa-history pa-editions">
        <h3>交付与汇报 · {versions.length}</h3>
        {versions.map(report => <article className="pa-edition" key={report.id}>
          {!!report.files.length && <div className="pa-files">{files(group, report, true)}</div>}
          {fold && latest === report && <details>
            <summary>处理结果</summary><p>{status.text}</p>
          </details>}
          {reportRow(group, report)}
        </article>)}
      </section> : !!versions.length && <section className="pa-detail__section pa-history">
        <h3>历史汇报 · {versions.length}</h3>
        {versions.map(report => reportRow(group, report))}
      </section>}
    </>;
  }

  return (
    <aside className="pa-rail" aria-label="助理工作台">
      <header className="pa-rail__header">
        <div className="pa-rail__tabs" aria-label="工作台页面">
          {(Object.keys(tabs) as Tab[]).map(key =>
            <button type="button" key={key} aria-pressed={tab === key} onClick={() => openTab(key)}>
              {key === 'matters' && <FriendMark size={16} />}{tabs[key]}
            </button>)}
        </div>
        <div className="pa-rail__actions">
          <button type="button" aria-label={props.expanded ? '还原工作台' : '放大工作台'} title="调整工作台宽度" onClick={props.onExpand}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <path d={props.expanded ? 'M2 8h6v6M8 8l-6 6M14 8H8V2M8 8l6-6' : 'M2 10v4h4m-4 0 12-12m-4 0h4v4'} />
            </svg>
          </button>
          <button type="button" aria-label="收起助理工作台" title="收起" onClick={props.onClose}><Icon name="sidebar" /></button>
        </div>
      </header>
      {reading !== undefined ? (
        <div className="pa-rail__body pa-rail__body--detail pa-detail" key={reading}>{detail()}</div>
      ) : tab === 'history' ? (
        <div className="pa-rail__body pa-history" key="history">
          <div className="pa-rail__title"><h2>历史汇报</h2></div>
          {versions.map(({ item, report }) => reportRow(item.group, report, true))}
          {!versions.length && <p className="pa-empty">还没有可查看的汇报</p>}
        </div>
      ) : tab === 'files' ? (
        <div className="pa-rail__body" key="files">
          <div className="pa-rail__title"><h2>交付文件</h2></div>
          {versions.map(({ item, report }) => report.files.length ? (
            <section className="pa-files" key={JSON.stringify([item.group.key, report.id])}>
              <h3>{item.name}</h3>{files(item.group, report)}
            </section>
          ) : null)}
          {!versions.some(({ report }) => report.files.length) && <p className="pa-empty">还没有可查看的交付文件</p>}
        </div>
      ) : (
        <div className="pa-rail__body" key="matters">
          <div className="pa-rail__title"><h2>我的事项</h2>
            <button type="button" aria-label={search ? '关闭搜索' : '搜索事项'} aria-expanded={search}
              onClick={() => { setSearch(!search); setQuery(''); }}><Icon name="search" size={16}/></button>
          </div>
          {search && <label className="pa-search"><Icon name="search" />
            <input autoFocus type="search" value={query} onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  setSearch(false);
                  setQuery('');
                }
              }} placeholder="搜索事项" aria-label="搜索事项" />
          </label>}
          {buckets.map(({ label, rows }) => rows.length ? <section className="pa-group" key={label}>
            <h3>{label} · {rows.length}</h3>
            {rows.map(({ group, name, status, readOnly, proposal, asks, plans }) => (
              <article className="pa-matter" key={group.key} data-selected={!readOnly && reference === group.key || undefined}>
                <button type="button" className="pa-matter__open" aria-label={(readOnly ? '查看事项 · ' : '引用事项 · ') + name}
                  onClick={() => select(group, readOnly)}>
                  <span className="pa-matter__head">
                    <span className="pa-matter__title">{name}</span><Status label={!asks.length && proposal ? '待授权' : status.label} />
                  </span>
                  <span className="pa-matter__progress">{readOnly ? '仅查看 · 部分项目授权已变化' :
                    !asks.length && proposal ? proposal.title : status.text}</span>
                  {!proposal && plans.some(p => p.status === 'scheduled') && <small>已安排单次跟进</small>}
                  {plans[0]?.status === 'completed' && !proposal &&
                    <small className="pa-matter__progress">跟进结果 · {plans[0].summary || plans[0].title}</small>}
                </button>
              </article>
            ))}
          </section> : null)}
          {!visible.length && (query ? <p className="pa-empty">没有匹配的事项</p> :
            <div className="pa-empty"><Icon name="chat" size={24} />
              <h3>还没有事项</h3><p>在主对话告诉我你想做什么。</p>
            </div>)}
        </div>
      )}
    </aside>
  );
}
