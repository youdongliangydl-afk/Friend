import { useMemo, useState } from 'react';
import type { CompanionProps } from '../companion-contract';
import type { PersonalDecision } from '../personal-board-contract';
import type { Task, Message } from '../shared';
import { Icon } from '../../renderer/Icons';
import type { OutgoingItem } from './outgoing-drafts';
import { originalMatterMessage } from './personal-navigation';
import { localReminderText } from './ConflictChoice';
import { handoffResult, textHits, excerpt, type MainIndex } from './handoff-projection';
import { canDraftAnswer } from './personal-reply';
import { FollowupSummary, RevisionScope } from './PersonalContinuity';
import type { PersonalContinuityView, PersonalRevisionView } from '../personal-continuity-contract';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';
import {
  decisionPrompt, decisionSummary, displayName, matterBackground, matterName, matterProgress, matterReports,
  personalMatches, personalMatterGroups, type MatterReport,
} from './personal-matter-view';

import { reportEdition, reportOrigin } from './personal-editions';
import { CompanionMatters, companionMatterCount } from './CompanionPages';

type Tab = 'matters' | 'files' | 'history';
type Props = {
  tab: Tab;
  setTab: (tab: Tab) => void;
  activeReport?: string;
  readableText?: MainIndex;
  onLocate?: (id: string) => void;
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
  standalone?: boolean;
  messages?: readonly Message[];
  handoffCards?: ReadonlyMap<string, Task>;
  onHistory?: () => void;
  outgoing?: OutgoingItem[];
  companion?: CompanionProps;
  companionFocus?: string;
  onCompanionSettings?: () => void;
};

const reportDate = (at?: number) => at === undefined ? '' :
  new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return text;
  const words = query.trim().split(/\s+/).slice(0, 12).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return <>{text.split(new RegExp('(' + words.join('|') + ')', 'iu')).map((s, i) =>
    i % 2 ? <mark key={i}>{s}</mark> : s)}</>;
}

function Status({ label }: { label: string }) {
  return <span className="pa-matter__status" data-status={label}>
    {label === '已完成' && <Icon name="check" size={15}/>}{label}
  </span>;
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
  const readable = new Set(props.readableText?.conversation.map(m => m.id));
  const items = groups.map(group => {
    const readOnly = group.key.startsWith('matter:') && restricted.has(group.id);
    // A decision bound to the whole matter cannot be inferred from the surviving branch.
    const asks = readOnly ? [] : decisions.filter(d => d.matterId && group.key === 'matter:' + d.matterId);
    const versions = history.get(group.key) ?? [];
    const plans = readOnly ? [] : props.continuity?.filter(p => group.key === 'matter:' + p.matterId) ?? [];
    const revision = !readOnly && props.revisions?.find(r => group.key === 'matter:' + r.matterId);
    const proposal = plans.find(p => p.status === 'proposed' && p.expiresAt > Date.now());
    const status = matterProgress(group, asks, versions.find(v => !v.archived) ?? versions[0]);
    const transfer = !readOnly && group.tasks.length === 1 && group.tasks[0].handoff ? group.tasks[0] : undefined;
    const result = transfer && handoffResult(transfer);
    const receipts = !readOnly ? props.readableText?.byMatter.get(group.id) ?? [] : [];
    const found = query.trim() ? receipts.find(hit => personalMatches(query, hit.text)) : undefined;
    const latest = found ?? receipts[0] ?? result;
    const original = readOnly ? undefined : originalMatterMessage(group, props.messages, readable, props.handoffCards);
    if (transfer && latest && status.label === '已完成') status.text = excerpt(latest.text, query);
    // The list already has a status badge. Only repeat progress if there is a result or a blocker.
    const hasSummary = asks.length || proposal || latest || found || result ||
      group.tasks.some(t => t.dependencyState === 'blocked' || t.dependencyState === 'waiting');
    return { group, name: matterName(group), status, asks, versions, readOnly, plans, revision, proposal, hasSummary,
      transfer, original, found };
  });
  const current = items.find(item => item.group.key === reading);
  const visible = items.filter(item => item.found || personalMatches(query, item.name, item.status.label, item.status.text,
    item.transfer?.handoff?.project ?? '',
    ...item.asks.map(decisionSummary), ...item.versions.flatMap(v => v.files.map(({ file }) => displayName(file.path)))));
  const companionCount = props.companion ? companionMatterCount(props.companion.view, query) : 0;
  const outgoing = props.outgoing?.filter(row => personalMatches(query, row.title, row.status, row.summary)) ?? [];
  const conflicts = props.companion?.view.alerts.filter(a => a.conflict && a.conflict.until > Date.now() &&
    a.conflict.decision !== 'draft' && a.conflict.decision !== 'manual' && personalMatches(query, a.title, localReminderText(a.text))) ?? [];
  const hasItems = !!(visible.length || companionCount || outgoing.length || conflicts.length);
  const fallback = hasItems ? [] : textHits(props.readableText, query);
  const closed = (row: OutgoingItem) => row.status === '已接收' || row.status === '已停止跟进';
  const buckets = [
    { label: '待你处理', rows: visible.filter(i => i.asks.length || i.proposal),
      mail: outgoing.filter(row => !closed(row) && row.status !== '已提交'), conflicts: [] },
    { label: '跟进中', rows: visible.filter(i => !i.asks.length && !i.proposal && i.status.label !== '已完成'),
      mail: outgoing.filter(row => row.status === '已提交'), conflicts },
    { label: '最近完成', rows: visible.filter(i => !i.asks.length && !i.proposal && i.status.label === '已完成'),
      mail: outgoing.filter(closed), conflicts: [] },
  ];
  const hasSections = buckets.filter(b => b.rows.length || b.mail.length || b.conflicts.length).length > 1;
  const versions = items.flatMap(item => item.versions.map(report => ({ item, report })))
    .sort((a, b) => (b.report.at ?? 0) - (a.report.at ?? 0));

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
    const position = needsIndex && reportEdition(history, report);
    return position ? [label, position.label].filter(Boolean).join(' · ') : label;
  }
  function reportRow(group: MatterGroup, report: MatterReport, inList = false) {
    const { id, version, at } = report;
    const grouped = !inList && report.files.length > 0;
    const source = reportOrigin(group, id, reports);
    const label = edition(group, report);
    return (
      <button type="button" className="pa-report" data-report-id={id} key={JSON.stringify([group.key, id])}
        aria-current={activeReport === id ? 'location' : undefined}
        data-time-known={at !== undefined}
        aria-label={['定位原汇报', matterName(group), label, reportDate(at) || '时间待核实', source, report.archived && '旧版只读'].filter(Boolean).join(' · ')}
        onClick={() => onOpenReport(id, group, version)}>
        <span>
          {label && <b>{label}　</b>}
          {inList ? matterName(group) : !report.complete ? '进展汇报' : !grouped && '事项汇报'}
          {report.archived && <small>旧版 · 只读</small>}
          {!grouped && <small title={at ? new Date(at).toLocaleString('zh-CN') : undefined}>
            {[reportDate(at), (inList || !at) && source].filter(Boolean).join(' · ')}
          </small>}
        </span>
        <span className="pa-report__action">定位原汇报<Icon name="forward" size={13}/></span>
      </button>
    );
  }
  function files(group: MatterGroup, report: MatterReport, grouped = false) {
    return report.files.map(({ task, file }, index) => {
      const unavailable = file.snapshotAvailable === false;
      const rank = reportEdition(history.get(group.key) ?? [], report);
      const label = [(!grouped && rank?.label) || edition(group, report), reportDate(report.at) || '时间待核实']
        .filter(Boolean).join(' · ');
      const name = displayName(file.path);
      const sameName = report.files.some(other => other.file !== file && displayName(other.file.path) === name);
      return (
        <button type="button" key={JSON.stringify([report.id, task.id, file.path, file.version])} className="pa-file"
          data-latest={rank && history.get(group.key)?.[0] === report || undefined}
          aria-label={[(unavailable || !onFile) ? '查看原汇报' : '查看文件', name, label].join(' · ')}
          onClick={() => onFile && !unavailable ? onFile(task, file, report.id) : onOpenReport(report.id, group, report.version)}>
          <Icon name="file" size={20} />
          <span className="pa-file__body">
            <span className="pa-file__name" title={name}>{sameName ? name + ' · 文件 ' + (index + 1) : name}</span>
            <small className="pa-file__meta">{[label, unavailable ? '这版文件暂不可用，查看原汇报' :
              !onFile && '查看原汇报'].filter(Boolean).join(' · ')}</small>
          </span>
          {grouped && !unavailable && onFile && <span className="pa-file-action">查看文件</span>}
          <Icon name="forward" size={14} />
        </button>
      );
    });
  }
  function handoffSource(task: Task) {
    const { handoff } = task;
    if (!handoff) return;
    return [handoff.project, handoff.branch ? '来自原对话分支' : '来自原对话'].join(' · ');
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
        {readOnly ? <span className="pa-quote" role="status">部分资料授权已变化，仅可查看。</span> :
          current.transfer ? <span className="pa-quote">{handoffSource(current.transfer)}</span> :
          linked ? <span className="pa-quote"><Icon name="reply" size={15} />{props.replying ? '正在主对话答复' : '主对话持续引用中'}</span> :
          <button type="button" className="pa-quote" onClick={() => onQuote(group)}>
            <Icon name="reply" size={15} />在主对话引用
          </button>}
      </section>
      {current.original && props.onLocate &&
        <button type="button" className="pa-to-chat" onClick={() => props.onLocate?.(current.original!)}>
          <Icon name="chat" size={15} />回到原消息<Icon name="forward" size={14} />
        </button>}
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

  function renderBucket({ label, rows, mail, conflicts }: typeof buckets[number]) {
    return rows.length || mail.length || conflicts.length ? (
      <section className="pa-group" key={label} data-matter-group={label}>
        {(props.standalone || hasSections || companionCount > 0 || label === '待你处理') && <h3>{label}</h3>}
        {mail.map(row => <button key={row.id} type="button" className="personal-matter-link" disabled={!props.onLocate}
          onClick={() => props.onLocate?.(row.id)}>
          <span className="companion-art"><Icon name="compose" size={18} /></span>
          <span><strong>{row.title}</strong><small>{row.summary}</small></span>
          <Status label={row.status} /><Icon name="forward" size={14} />
        </button>)}
        {conflicts.map(alert => <button key={alert.id} type="button" className="personal-matter-link" disabled={!props.onLocate}
          onClick={() => props.onLocate?.('companion-alert-' + alert.id)}>
          <span className="companion-art" data-tone="calendar"><Icon name="schedule" size={18} /></span>
          <span><strong>{alert.title}</strong><small>{localReminderText(alert.text)}</small></span>
          <Icon name="forward" size={14} />
        </button>)}
        {rows.map(({ group, name, status, readOnly, proposal, asks, plans, transfer, original, found, hasSummary }) =>
          transfer && original && props.onLocate ? <article className="pa-matter" key={group.key}>
            <button type="button" className="pa-matter__open pa-ho-match"
              onClick={() => props.onLocate?.(original)}>
              <span className="pa-matter__head">
                <span className="pa-matter__title"><Highlight text={name} query={query}/></span>
                <Status label={status.label}/>
              </span>
              {(props.standalone || hasSummary) && <span className="pa-matter__progress">
                <Highlight text={found ? excerpt(found.text, query) : status.text} query={query}/>
              </span>}
              <span className="pa-matter__meta">
                <small>{handoffSource(transfer)}</small>
                <span className="pa-ho-locate">回到原消息<Icon name="forward" size={13}/></span>
              </span>
            </button>
          </article> : (
          <article className="pa-matter" key={group.key} data-selected={!readOnly && reference === group.key || undefined}>
            <button type="button" className="pa-matter__open" aria-label={'查看事项 · ' + name}
              onClick={() => browse(group.key)}>
              {props.standalone && <span className="companion-art"><Icon name={status.label === '已完成' ? 'file' : 'plan'} size={18} /></span>}
              <span className="pa-matter__head">
                <span className="pa-matter__title"><Highlight text={name} query={query}/></span><Status label={!asks.length && proposal ? '待授权' : status.label} />
              </span>
              {transfer && <small>{handoffSource(transfer)}</small>}
              {(props.standalone || readOnly || hasSummary) && <span className="pa-matter__progress">
                {readOnly ? '仅查看 · 部分资料授权已变化' : !asks.length && proposal ? proposal.title : found ?
                  <Highlight text={excerpt(found.text, query)} query={query}/> : status.text}
              </span>}
              {!proposal && plans.some(p => p.status === 'scheduled') && <small>已安排单次跟进</small>}
              {plans[0]?.status === 'completed' && !proposal &&
                <small className="pa-matter__progress">跟进结果 · {plans[0].summary || plans[0].title}</small>}
            </button>
            {original && props.onLocate &&
              <button type="button" className="personal-matter-return" onClick={() => props.onLocate?.(original)}>
                回到原消息<Icon name="forward" size={14} />
              </button>}
          </article>
        ))}
      </section>
    ) : null;
  }

  const backToMatters = <button type="button" className="pa-rail__back" onClick={() => openTab('matters')}>
    <Icon name="back" size={15}/>返回我的事项
  </button>;
  const searchButton = <button type="button" aria-label={search ? '关闭搜索' : '搜索事项'} aria-expanded={search}
    onClick={() => { setSearch(!search); setQuery(''); }}><Icon name="search" size={16}/></button>;
  const list = tab === 'matters' && reading === undefined;
  const showFiles = props.standalone || versions.some(({ report }) => report.files.length);
  const showHistory = props.standalone || versions.length > 0;
  return (
    <aside className="pa-rail" data-compact={!props.standalone || undefined} aria-label={props.standalone ? '我的事项' : '事项侧栏'}>
      {!props.standalone && <header className="pa-rail__header">
        <h2>我的事项</h2>
        <div className="pa-rail__actions">
          {list && searchButton}
          <button type="button" aria-label={props.expanded ? '还原事项侧栏' : '放大事项侧栏'} title="调整事项侧栏宽度" onClick={props.onExpand}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
              <path d={props.expanded ? 'M2 8h6v6M8 8l-6 6M14 8H8V2M8 8l6-6' : 'M2 10v4h4m-4 0 12-12m-4 0h4v4'} />
            </svg>
          </button>
          <button type="button" aria-label="收起事项侧栏" title="收起" onClick={props.onClose}><Icon name="sidebar" /></button>
        </div>
      </header>}
      {reading !== undefined ? (
        <div className="pa-rail__body pa-rail__body--detail pa-detail" key={reading}>{detail()}</div>
      ) : tab === 'history' ? (
        <div className="pa-rail__body pa-history" key="history">
          {backToMatters}
          <div className="pa-rail__title"><h2>历史汇报</h2></div>
          {versions.filter(({report}) => !!report.at).map(({ item, report }) => reportRow(item.group, report, true))}
          {versions.some(({report}) => !report.at) && <section className="pa-undated">
            <h3>时间待核实</h3>
            {versions.filter(({report}) => !report.at).map(({ item, report }) => reportRow(item.group, report, true))}
          </section>}
          {!versions.length && <p className="pa-empty">还没有可查看的汇报</p>}
        </div>
      ) : tab === 'files' ? (
        <div className="pa-rail__body" key="files">
          {backToMatters}
          <div className="pa-rail__title"><h2>交付文件</h2></div>
          {[...new Set(versions.filter(({report}) => report.files.length).map(({item}) => item))].map(item => (
            <section className="pa-files pa-file-group" key={item.group.key}>
              <h3>{item.name}</h3>
              <div>{item.versions.map(report => files(item.group, report))}</div>
            </section>
          ))}
          {!versions.some(({ report }) => report.files.length) && <p className="pa-empty">还没有可查看的交付文件</p>}
        </div>
      ) : (
        <div className="pa-rail__body" key="matters">
          {props.standalone && <div className="pa-rail__title"><h2>我的事项</h2>
            {props.companion && <button type="button" className="pa-create-goal"
              onClick={() => props.companion?.onChat()}><Icon name="plus" size={16} />长期目标</button>}
            {searchButton}
          </div>}
          {search && <label className="pa-search"><Icon name="search" />
            <input autoFocus type="search" maxLength={200} value={query} onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  setSearch(false);
                  setQuery('');
                }
              }} placeholder="搜索事项" aria-label="搜索事项" />
          </label>}
          {renderBucket(buckets[0])}
          {renderBucket(buckets[1])}
          {props.companion && <CompanionMatters key={props.companionFocus} {...props.companion} query={query}
            focusedId={props.companionFocus} onSettings={props.onCompanionSettings} hideUsage />}
          {renderBucket(buckets[2])}
          {!!fallback.length && props.onLocate && <section className="pa-ho-fallback">
            <b>没有匹配的事项</b>
            <p>主对话里有相关记录</p>
            {fallback.map(hit => <button type="button" key={hit.id} onClick={() => props.onLocate?.(hit.id)}>
              <Icon name="file" size={17}/><span><Highlight text={excerpt(hit.text, query, 55)} query={query}/></span>
              <span>定位原文 <Icon name="forward" size={14}/></span>
            </button>)}
          </section>}
          {!hasItems && !fallback.length && (query ? <p className="pa-empty">没有匹配的事项</p> :
            <div className="pa-empty"><Icon name="chat" size={24} />
              <h3>还没有事项</h3>
            </div>)}
          {props.standalone && props.onHistory && <button type="button" className="personal-matter-link personal-history-entry" onClick={props.onHistory}>
            <span className="companion-art"><Icon name="history" size={18}/></span>
            <span><strong>查找历史成果</strong></span>
            <Icon name="forward" size={14}/>
          </button>}
          {(showFiles || showHistory || props.onHistory) && <nav className="pa-rail__links" aria-label="事项资料">
            {!props.standalone && props.onHistory && <button type="button" onClick={props.onHistory}>查找历史成果</button>}
            {showFiles && <button type="button" onClick={() => openTab('files')}>
              {props.standalone && <Icon name="folder" size={17}/>}交付文件{props.standalone && <Icon name="forward" size={14}/>}
            </button>}
            {showHistory && <button type="button" onClick={() => openTab('history')}>
              {props.standalone && <Icon name="history" size={17}/>}历史汇报{props.standalone && <Icon name="forward" size={14}/>}
            </button>}
          </nav>}
        </div>
      )}
    </aside>
  );
}
