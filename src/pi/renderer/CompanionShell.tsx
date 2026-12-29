import { ConflictChoice, localReminderText } from './ConflictChoice';
import { useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionRun, Goal } from '../companion-contract';
import { excerpt } from './handoff-projection';
import { coverFor } from './preparation-gallery';
import { personalChatSearch, type CompanionEntry, type PersonalSearchRecord } from './useCompanion';

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function CompanionSearch({ records, onLocate, onClose }: {
  records: PersonalSearchRecord[];
  onLocate: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [date, setDate] = useState('');
  const [matter, setMatter] = useState('');
  const [reportsOnly, setReportsOnly] = useState(false);
  const [limit, setLimit] = useState(30);
  const active = !!(query.trim() || date || matter || reportsOnly);
  const matches = useMemo(() => active ? personalChatSearch(records, query, date, matter, reportsOnly) : [],
    [records, active, query, date, matter, reportsOnly]);
  const matters = new Map(records.flatMap(record => record.matter ? [[record.matter.id, record.matter.label]] : []));

  return <section className="companion-chat-search" aria-label="搜索主对话" onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    onClose();
  }}>
    <div className="companion-search-heading">
      <div><h1>搜索主对话</h1><p>按事项、日期或正文查找。</p></div>
      <button type="button" className="pi-icon-button" aria-label="关闭主对话搜索" onClick={onClose}>×</button>
    </div>
    <label className="companion-search-input">
      <Icon name="search" size={18} />
      <input autoFocus aria-label="搜索关键词" type="search" value={query} placeholder="输入关键词" maxLength={200}
        onChange={event => { setQuery(event.target.value); setLimit(30); }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && matches.length) onLocate(matches[0].id);
        }} />
    </label>
    <div className="companion-search-filters">
      <label>日期 <input type="date" aria-label="按日期筛选" value={date}
        onChange={event => { setDate(event.target.value); setLimit(30); }} /></label>
      <label>事项 <select aria-label="按事项筛选" value={matter}
        onChange={event => { setMatter(event.target.value); setLimit(30); }}>
        <option value="">全部事项</option>
        {[...matters].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select></label>
      <label>范围 <select aria-label="按内容筛选" value={reportsOnly ? 'report' : 'all'}
        onChange={event => { setReportsOnly(event.target.value === 'report'); setLimit(30); }}>
        <option value="all">全部正文</option><option value="report">汇报正文</option>
      </select></label>
    </div>
    {active && <p className="companion-search-count" role="status">
      {matches.length ? `找到 ${matches.length} 条记录` : '没有符合条件的主对话记录。'}
    </p>}
    {matches.length > 0 && <ul className="companion-search-results">
      {matches.slice(0, limit).map(match => <li key={match.id}>
        <div>
          <strong>{match.matter?.label ?? '主对话'}{match.version !== undefined && ` · 第 ${match.version} 版`}</strong>
          {Number.isFinite(match.at) && <time dateTime={new Date(match.at).toISOString()}>{dateTime.format(match.at)}</time>}
          <p>{excerpt(match.text, query, 128)}</p>
        </div>
        <button type="button" className="pi-button" onClick={() => onLocate(match.id)}>定位原文</button>
      </li>)}
    </ul>}
    {limit < matches.length && <button type="button" className="pi-button" onClick={() => setLimit(limit + 30)}>显示更多</button>}
  </section>;
}

export function CompanionTimelineCard({ entry, run, onView, onGoal }: {
  entry: CompanionEntry;
  run: CompanionRun;
  onView: (target: string) => void;
  onGoal?: (goal: Goal) => void;
}) {
  const [marking, setMarking] = useState(false);
  const [error, setError] = useState(false);
  return <article id={'msg-' + entry.id} data-message-id={entry.id} className="companion-timeline-entry">
    {entry.kind === 'adoption' ? <>
      <div className="adoption-receipt">
        <Icon name="check" size={18} /><span>已采用，已加入「我的事项」。</span>
        <button type="button" onClick={() => onView(entry.item.id)}>查看事项<Icon name="forward" size={14} /></button>
      </div>
      <details className="adoption-document">
        <summary><span className="preparation-cover" data-cover={coverFor(entry.item.id)} aria-hidden="true" />
          <span><strong>{entry.item.title}</strong><small>来自「为你准备」 · 查看保留的成果</small></span>
          <Icon name="forward" size={15} />
        </summary>
        <p>{entry.item.body}</p><small>{entry.item.source}</small>
      </details>
    </> : <>
      <div className="companion-timeline-priority" data-unread={!entry.alert.read || undefined}>
        <Icon name="schedule" size={16} />
        {entry.recap ? '长期目标' : entry.alert.priority === 'urgent' ? '紧急提醒' : entry.alert.priority === 'important' ? '重要提醒' : '助理提醒'}
        {!entry.alert.read && ' · 未读'}
      </div>
      <h3>{entry.alert.title}</h3>
      {entry.recap ? entry.recap.rows.map(({goal, summary}) => <div className="goal-recap" key={goal.id}>
        <p><strong>{goal.title}</strong>　{summary}</p>
        <button type="button" className="pi-button" onClick={() => onGoal ? onGoal(goal) : onView(goal.id)}>
          {onGoal ? '回到目标继续' : '查看相关事项'}
        </button>
      </div>) : <p>{entry.alert.id.startsWith('conflict:') ? localReminderText(entry.alert.text) : entry.alert.text}</p>}
      {entry.alert.conflict && <ConflictChoice key={entry.id} id={entry.alert.id} conflict={entry.alert.conflict} run={run} />}
      <div className="companion-timeline-actions">
        {!entry.recap && entry.alert.target && <button className="pi-button" type="button" onClick={() => onView(entry.alert.target!)}>查看相关事项</button>}
        {!entry.alert.read && <button className="pi-button" type="button" disabled={marking} onClick={async () => {
          setMarking(true);
          setError(false);
          try { for (const id of entry.recap?.unread ?? [entry.alert.id]) await run({ op: 'read', id }); }
          catch { setError(true); }
          finally { setMarking(false); }
        }}>标为已读</button>}
      </div>
      {error && <small role="alert">未能更新已读状态，请重试。</small>}
    </>}
  </article>;
}

export function CompanionUnavailable({ error, retry }: { error?: string; retry: () => void }) {
  return <div className="companion-unavailable" role={error ? 'alert' : 'status'}>
    <p>{error ?? '正在加载个人助理资料…'}</p>
    {error && <button className="pi-button" type="button" onClick={retry}>重试</button>}
  </div>;
}
