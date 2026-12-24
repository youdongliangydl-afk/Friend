import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { ProjectSearchResult } from '../project-search';
import { MAX_SEARCH_QUERY } from '../../contracts';

export type FileSpot = ProjectSearchResult['matches'][number];
type Results = { source: string; value?: ProjectSearchResult; error?: string };
export function useProjectMatches(
  id: string,
  query: string,
  active: boolean,
  open: (spot?: FileSpot) => void,
) {
  const [results, setResults] = useState<Results>();
  const [index, setIndex] = useState(-1);
  const [expanded, setExpanded] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [cursor, setCursor] = useState(-1);
  const source = JSON.stringify([id, query, refresh]);
  const action = useRef(open);
  action.current = open;
  useEffect(() => {
    action.current();
    setIndex(-1);
    setCursor(-1);
    setExpanded(true);
    setResults(undefined);
    if (!active || !query) return;
    if (query.length > MAX_SEARCH_QUERY) {
      setResults({ source, error: '搜索词最多 ' + MAX_SEARCH_QUERY + ' 个字符。' });
      return;
    }
    const token = crypto.randomUUID();
    let dispatched = false,
      live = true;
    const timer = setTimeout(() => {
      dispatched = true;
      window.friendPi
        .searchProject(id, query, token)
        .then(
          (value) => {
            if (live) setResults({ source, value });
          },
          () => {
            if (live) setResults({ source, error: '无法搜索当前项目，请检查工作目录后重试。' });
          },
        )
        .finally(() => {
          dispatched = false;
        });
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
      if (dispatched) void window.friendPi.cancelProjectSearch(token).catch(() => {});
    };
  }, [active, id, query, source]);
  const current = results?.source === source ? results : undefined;
  const matches = current?.value?.matches ?? [];
  const busy = active && !!query && !current;
  const count = matches.length;
  const skipped = current?.value?.skipped;
  const omissions = skipped ? skipped.binary + skipped.oversized + skipped.unreadable : 0;
  function choose(i: number) {
    if (!matches[i]) return;
    setIndex(i);
    setCursor(i);
    setExpanded(false);
    action.current({ ...matches[i] });
  }
  function step(delta: number, preview = false) {
    if (!count) return;
    const base = expanded && cursor >= 0 ? cursor : index;
    const next = base < 0 ? (delta < 0 ? count - 1 : 0) : (base + delta + count) % count;
    if (preview) {
      setCursor(next);
      setExpanded(true);
    } else choose(next);
  }
  return {
    matches,
    index,
    expanded,
    setExpanded,
    cursor,
    count,
    busy,
    error: current?.error,
    omissions,
    truncated: current?.value?.truncated,
    choose,
    step,
    submit: (previous: boolean) => {
      if (expanded && cursor >= 0 && !previous) choose(cursor);
      else step(previous ? -1 : 1);
    },
    reload: () => setRefresh((x) => x + 1),
  };
}

export function ProjectMatches({
  model,
  focus,
}: {
  model: ReturnType<typeof useProjectMatches>;
  focus: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const item = list.current?.querySelector<HTMLElement>('[data-cursor="true"]');
    if (item && list.current) {
      const rect = item.getBoundingClientRect(),
        box = list.current.getBoundingClientRect();
      if (rect.top < box.top || rect.bottom > box.bottom) item.scrollIntoView({ block: 'nearest' });
    }
  }, [model.cursor, model.expanded]);
  if (!model.expanded) return null;
  const { matches, busy, error, omissions, truncated } = model;
  return (
    <div className="pi-project-results" onMouseDown={(e) => e.preventDefault()}>
      {busy || error || matches.length === 0 ? (
        <p role="status">{error ?? (busy ? '正在搜索项目文件…' : '未找到匹配的正文')}</p>
      ) : (
        <div
          className="pi-project-list"
          role="listbox"
          aria-label="项目搜索结果"
          id="pi-project-results"
          ref={list}
        >
          {matches.map((item, i) => {
            const { start, length, text, path, line, column } = item;
            const split = path.lastIndexOf('/');
            return (
              <div key={i}>
                {matches[i - 1]?.path !== path && (
                  <div className="pi-project-match-path" title={path}>
                    <Icon name="file" size={15} />
                    <strong>{path.slice(split + 1)}</strong>
                    {split >= 0 && <span>{path.slice(0, split)}</span>}
                  </div>
                )}
                <button
                  id={'pi-match-' + i}
                  role="option"
                  aria-selected={model.cursor === i}
                  data-cursor={model.cursor === i}
                  title={path + ' · 第 ' + line + ' 行，第 ' + column + ' 列'}
                  onClick={() => {
                    model.choose(i);
                    focus();
                  }}
                >
                  <span>{line}</span>
                  <span>
                    {text.slice(0, start)}
                    <mark>{text.slice(start, start + length)}</mark>
                    {text.slice(start + length)}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {!busy && (truncated || !!omissions) && (
        <small role="status">
          {[
            truncated ? '已达到搜索上限，请缩小范围' : '',
            omissions ? '已跳过 ' + omissions + ' 个过大、二进制或无法读取的文件' : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      )}
    </div>
  );
}
