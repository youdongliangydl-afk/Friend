import { useId, useState } from 'react';
import type { DoroDay } from '../doro-day';
import './doro-today.css';

type Group = DoroDay['rows'][number]['group'];

const groups: { key: Group; label: string }[] = [
  { key: 'attention', label: '需关注' },
  { key: 'active', label: '进行中' },
  { key: 'planned', label: '接下来' },
  { key: 'done', label: '已完成' },
];

const draftPrompt =
  '请查询并汇总当前任务的进展，包括需要我处理、进行中、接下来和已完成的事项。只读查询，不要新建或修改任务。';

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className="doro-today-chevron"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d={expanded ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'}
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DraftIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 2.75h5l4 4v6.5h-9v-10.5Z M8.25 3v4h4 M5.75 10h4.5" />
    </svg>
  );
}

export function DoroToday({
  day,
  onOpen,
  onDraft,
}: {
  day: DoroDay;
  onOpen: (id: string) => void;
  onDraft?: (text: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [filter, setFilter] = useState<Group | 'all'>('all');
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();

  const selected = filter !== 'all' && !day.counts[filter] ? 'all' : filter;
  const filteredRows = selected === 'all' ? day.rows : day.rows.filter((row) => row.group === filter);
  const visibleRows = expanded ? filteredRows : filteredRows.slice(0, 3);
  const hasMore = filteredRows.length > 3;

  if (day.rows.length === 0) {
    return (
      <section className="doro-today doro-today-empty" aria-label="个人助理今日任务">
        <h2>今天</h2>
        <time>{day.dateLabel}</time>
        <span className="doro-today-empty-status">暂无任务或待处理事项</span>
        <button
          type="button"
          className="doro-today-draft"
          disabled={!onDraft}
          onClick={() => onDraft?.(draftPrompt)}
        >
          <DraftIcon />
          查看任务进展
        </button>
      </section>
    );
  }

  return (
    <section className="doro-today" aria-label="个人助理今日任务">
      <header className="doro-today-header">
        <h2>今天</h2>
        <time>{day.dateLabel}</time>
        <button
          type="button"
          className="doro-today-collapse"
          aria-expanded={!collapsed}
          aria-controls={contentId}
          aria-label={collapsed ? '展开今日任务' : '收起今日任务'}
          onClick={() => setCollapsed((value) => !value)}
        >
          <span>{collapsed ? '展开' : '收起'}</span>
          <Chevron expanded={!collapsed} />
        </button>
      </header>

      <div id={contentId} className="doro-today-content" hidden={collapsed}>
        <div className="doro-today-summary" role="group" aria-label="按状态筛选今日任务">
          <button
            type="button"
            className="doro-today-filter doro-today-filter-all"
            aria-pressed={selected === 'all'}
            onClick={() => {
              setFilter('all');
              setExpanded(false);
            }}
          >
            全部
          </button>
          {groups.map(
            (group) =>
              day.counts[group.key] > 0 && (
                <button
                  type="button"
                  key={group.key}
                  className={`doro-today-filter doro-today-filter-${group.key}`}
                  aria-pressed={selected === group.key}
                  aria-label={`${group.label} ${day.counts[group.key]} 项`}
                  onClick={() => {
                    setFilter(group.key);
                    setExpanded(false);
                  }}
                >
                  <span className="doro-today-dot" aria-hidden="true" />
                  <span>{group.label}</span>
                  <span className="doro-today-count">{day.counts[group.key]}</span>
                </button>
              ),
          )}
        </div>

        <div className="doro-today-timeline" id={`${contentId}-timeline`}>
          {visibleRows.map((row) => (
            <button
              type="button"
              className={`doro-today-row doro-today-row-${row.group}`}
              key={row.id}
              onClick={() => onOpen(row.id)}
              aria-label={`${row.title}，${row.time}，${row.state}`}
            >
              <time>{row.time}</time>
              <span className="doro-today-dot" aria-hidden="true" />
              <span className="doro-today-row-copy">
                <span className="doro-today-row-main">
                  <strong>{row.title}</strong>
                  <span className="doro-today-row-state">{row.state}</span>
                </span>
                {row.detail && <span className="doro-today-row-detail">{row.detail}</span>}
              </span>
            </button>
          ))}
          {filteredRows.length === 0 && <p className="doro-today-filter-empty">此类别暂无事项</p>}
        </div>

        <footer className="doro-today-footer">
          {hasMore ? (
            <button
              type="button"
              className="doro-today-more"
              aria-expanded={expanded}
              aria-controls={`${contentId}-timeline`}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? '收起' : `更多 ${filteredRows.length - 3} 项`}
              <Chevron expanded={expanded} />
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="doro-today-draft"
            disabled={!onDraft}
            onClick={() => onDraft?.(draftPrompt)}
          >
            <DraftIcon />
            查看任务进展
          </button>
        </footer>
      </div>
    </section>
  );
}
