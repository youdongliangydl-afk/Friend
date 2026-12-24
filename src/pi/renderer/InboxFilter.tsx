import { useMemo, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import type { InboxChannel, InboxItem } from '../secretary-types';
import './inbox-filter.css';

type FilterKind = 'all' | 'important' | 'due' | 'work';
type FilterSource = 'all' | InboxChannel;

const sourceNames: Record<InboxChannel, string> = {
  feishu: '飞书',
  feishuWindow: '飞书窗口',
  wechat: '微信',
  manual: '手动记录',
};

/** Filters only the supplied list; rendering and its surrounding empty state stay with the caller. */
export function useInboxFilter(
  items: InboxItem[],
  now: number,
): { visible: InboxItem[]; bar: ReactNode; active: boolean } {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<FilterKind>('all');
  const [source, setSource] = useState<FilterSource>('all');
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const active = Boolean(normalizedQuery) || kind !== 'all' || source !== 'all';

  const visible = useMemo(
    () =>
      items.filter((item) => {
        if (source !== 'all' && item.channel !== source) return false;
        if (kind === 'important' && !item.important) return false;
        if (kind === 'due' && (!item.due || item.due > now)) return false;
        if (kind === 'work' && !item.work) return false;
        if (!normalizedQuery) return true;
        return [
          item.sender,
          item.label,
          item.summary,
          item.excerpt,
          ...(item.history ?? []).flatMap((h) => [h.summary, h.excerpt]),
          ...(item.evidence ?? []).map((e) => e.excerpt),
        ].some((text) => text.toLocaleLowerCase().includes(normalizedQuery));
      }),
    [items, kind, normalizedQuery, now, source],
  );

  function reset() {
    setQuery('');
    setKind('all');
    setSource('all');
  }

  const bar =
    items.length < 2 && !active ? null : (
      <div className="secretary-inbox-filter" role="search" aria-label="筛选开放事项">
        <div className="secretary-inbox-filter-controls">
          <label className="secretary-inbox-filter-search">
            <span className="secretary-inbox-filter-sr-only">查找开放事项</span>
            <input
              type="search"
              value={query}
              maxLength={200}
              placeholder="查找联系人、会话、摘要或原文"
              autoComplete="off"
              onChange={(event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value)}
            />
          </label>
          <div className="secretary-inbox-filter-kinds" aria-label="筛选类型">
            <button
              type="button"
              aria-pressed={kind === 'important'}
              onClick={() => setKind(kind === 'important' ? 'all' : 'important')}
            >
              重点
            </button>
            <button
              type="button"
              aria-pressed={kind === 'due'}
              onClick={() => setKind(kind === 'due' ? 'all' : 'due')}
            >
              到期
            </button>
            <button
              type="button"
              aria-pressed={kind === 'work'}
              onClick={() => setKind(kind === 'work' ? 'all' : 'work')}
            >
              待核对成果
            </button>
          </div>
          <label className="secretary-inbox-filter-source">
            <span className="secretary-inbox-filter-sr-only">按来源筛选</span>
            <select
              value={source}
              aria-label="来源"
              onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                setSource(event.target.value as FilterSource)
              }
            >
              <option value="all">全部来源</option>
              {(Object.keys(sourceNames) as InboxChannel[]).map((channel) => (
                <option value={channel} key={channel}>
                  {sourceNames[channel]}
                </option>
              ))}
            </select>
          </label>
          {active && (
            <button type="button" className="secretary-inbox-filter-reset" onClick={reset}>
              清空
            </button>
          )}
        </div>
        {active && items.length > 0 && visible.length === 0 && (
          <span className="secretary-inbox-filter-empty" role="status">
            没有符合当前筛选的事项
          </span>
        )}
      </div>
    );

  return { visible, bar, active };
}
