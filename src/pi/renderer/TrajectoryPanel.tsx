import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { TraceRow } from '../trajectory-types';
import './trajectory-panel.css';
import './work-trajectory.css';
import { toolName } from './progress';

const PAGE_SIZE = 200;
const TIMELINE_BUCKETS = 160;
const STICK_PX = 28;
const LOW_CACHE_HIT_RATE = 90;

type Kind = TraceRow['kind'];
type TrackKey = 'input' | 'model' | 'tool';

interface Scope {
  id: string;
  label: string;
}

interface Block {
  id: string;
  index: number;
  start: number;
  span: number;
  kind: Kind;
  error: boolean;
  running: boolean;
  title: string;
}

const KIND_LABEL: Record<Kind, string> = {
  system: '系统',
  user: '用户',
  context: '上下文',
  assistant: '助手',
  tool: '工具',
  child: '子调用',
};

const TRACKS: { key: TrackKey; name: string }[] = [
  { key: 'input', name: '输入' },
  { key: 'model', name: '模型' },
  { key: 'tool', name: '工具' },
];

function trackOf(kind: Kind): TrackKey {
  if (kind === 'assistant') return 'model';
  if (kind === 'tool' || kind === 'child') return 'tool';
  return 'input';
}

function clock(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s';
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m + ' 分 ' + s + ' 秒';
}

function summary(row: TraceRow): string {
  const text = (row.text || '').replace(/\s+/g, ' ').trim();
  const label = (row.label || '').trim();
  if (row.kind === 'user' || row.kind === 'system') return text || label;
  const name = row.kind === 'tool' && label ? toolName(label) : undefined;
  if (typeof name === 'string') return name + (text ? ' · ' + text : '');
  if (label && text) return label + ' · ' + text;
  return label || text || '（无内容）';
}

function cacheHit(usage: NonNullable<TraceRow['usage']>) {
  const percent =
    usage.inputTokens > 0
      ? Math.floor(Math.min(1, usage.cachedTokens / usage.inputTokens) * 1000) / 10
      : 0;
  return {
    text: '缓存 ' + (Number.isInteger(percent) ? percent : percent.toFixed(1)) + '%',
    title: `缓存命中 ${usage.cachedTokens} / 输入总量 ${usage.inputTokens} tokens`,
  };
}

function isLowCacheHit(row: TraceRow): boolean {
  return (
    row.kind === 'assistant' &&
    !!row.usage &&
    row.usage.inputTokens > 0 &&
    row.usage.cachedTokens / row.usage.inputTokens < LOW_CACHE_HIT_RATE / 100
  );
}

function Icon({ name }: { name: 'clock' | 'minus' | 'search' | 'clear' | 'chevron' | 'back' | 'enter' }) {
  const common = {
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: false,
  };
  if (name === 'clock') {
    return (
      <svg {...common}>
        <circle cx="8" cy="8" r="6" />
        <path d="M8 4.8V8l2.3 1.6" />
      </svg>
    );
  }
  if (name === 'minus') {
    return (
      <svg {...common}>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.6" />
        <path d="M5.4 8h5.2" />
      </svg>
    );
  }
  if (name === 'search') {
    return (
      <svg {...common}>
        <circle cx="7" cy="7" r="4.3" />
        <path d="M10.3 10.3 13.5 13.5" />
      </svg>
    );
  }
  if (name === 'clear') {
    return (
      <svg {...common}>
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
      </svg>
    );
  }
  if (name === 'back') {
    return (
      <svg {...common}>
        <path d="M9.8 3.6 5.4 8l4.4 4.4" />
      </svg>
    );
  }
  if (name === 'enter') {
    return (
      <svg {...common}>
        <path d="M13 4.5v4a2 2 0 0 1-2 2H4" />
        <path d="M6.6 8.2 4 10.5l2.6 2.3" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

export function TrajectoryPanel({ rows, onChild, initialMessage }: { rows: TraceRow[]; initialMessage?: string; onChild?: (id: string) => void }) {
  const [showDuration, setShowDuration] = useState(true);
  const [showTurns, setShowTurns] = useState(true);
  const [showTools, setShowTools] = useState(true);
  const [showChildren, setShowChildren] = useState(true);
  const [query, setQuery] = useState('');
  const [lowCacheHits, setLowCacheHits] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [focusId, setFocusId] = useState<string>();
  const [scopes, setScopes] = useState<Scope[]>([]);

  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const stickRef = useRef(true);
  const locateRef = useRef<number | null>(null);
  const previousHeight = useRef(0);
  // A second click on the same block must scroll back to it even if focus did not change.
  const [seek, setSeek] = useState(0);

  const needle = query.trim().toLowerCase();
  const hasUsage = useMemo(() => rows.some((row) => row.kind === 'assistant' && row.usage), [rows]);

  useEffect(() => {
    if (!hasUsage) setLowCacheHits(false);
  }, [hasUsage]);

  const [stateFilter,setStateFilter]=useState<'all'|'error'|'running'>('all');
  const matches = useMemo(() => {
    return rows.filter((row) => {
      if (row.kind === 'tool' && !showTools) return false;
      if ((row.kind === 'child' || row.depth) && !showChildren) return false;
      if (lowCacheHits && !isLowCacheHit(row)) return false;
      if (!needle) return true;
      const hay = (row.label + '\n' + row.text + '\n' + (row.detail ?? '') + '\n' + summary(row)).toLowerCase();
      return hay.includes(needle);
    });
  }, [rows, showTools, showChildren, lowCacheHits, needle]);

  const filtered=useMemo(()=>stateFilter==='all'?matches:matches.filter(r=>r[stateFilter]),[matches,stateFilter]);
  const offset = Math.max(0, filtered.length - limit);
  const visible = useMemo(() => filtered.slice(offset), [filtered, offset]);

  const running = useMemo(() => rows.some((row) => row.running), [rows]);

  const failures = useMemo(() => filtered.filter((row) => row.error), [filtered]);
  const failureIndex = failures.findIndex((row) => row.id === focusId);

  const timeline = useMemo(() => {
    const total = filtered.length;
    const buckets = Math.min(TIMELINE_BUCKETS, Math.max(1, total));
    const lanes: Record<TrackKey, Block[]> = { input: [], model: [], tool: [] };
    const open: Record<TrackKey, { bucket: number; block: Block } | null> = {
      input: null,
      model: null,
      tool: null,
    };
    filtered.forEach((row, index) => {
      const track = trackOf(row.kind);
      const bucket = Math.floor((index * buckets) / total);
      const current = open[track];
      if (current && current.bucket === bucket) {
        current.block.span += 1;
        current.block.error = current.block.error || !!row.error;
        current.block.running = current.block.running || !!row.running;
        return;
      }
      const block: Block = {
        id: row.id,
        index,
        start: index,
        span: 1,
        kind: row.kind,
        error: !!row.error,
        running: !!row.running,
        title:
          (row.turn > 0 ? '第 ' + row.turn + ' 轮 · ' : '') +
          KIND_LABEL[row.kind] +
          (row.label ? ' · ' + row.label : '') +
          (clock(row.at) ? ' · ' + clock(row.at) : ''),
      };
      open[track] = { bucket, block };
      lanes[track].push(block);
    });
    return { lanes, total };
  }, [filtered]);

  const toggleRow = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const locate = useCallback(
    (id: string) => {
      const index = filtered.findIndex((row) => row.id === id);
      if (index < 0) return;
      stickRef.current = false;
      locateRef.current = index;
      setLimit((prev) => Math.max(prev, Math.ceil((filtered.length - index) / PAGE_SIZE) * PAGE_SIZE));
      setFocusId(id);
      setSeek((value) => value + 1);
    },
    [filtered],
  );

  useEffect(() => {
    if (focusId && !filtered.some((row) => row.id === focusId)) setFocusId(undefined);
  }, [filtered, focusId]);

  // Follow the persisted receipt once. Streaming updates must not steal focus back.
  const sought = useRef(false);
  useEffect(() => {
    if (sought.current || !initialMessage || !rows.length || scopes.length) return;
    const step = rows.find(row => !row.depth && row.messageId === initialMessage);
    if (!step) return;
    sought.current = true;
    locate(step.id);
    setExpanded((prev) => new Set(prev).add(step.id));
  }, [initialMessage, rows, scopes.length, locate]);

  const locateFailure = useCallback(
    (direction: -1 | 1) => {
      if (!failures.length) return;
      const index =
        failureIndex < 0
          ? direction > 0
            ? 0
            : failures.length - 1
          : (failureIndex + direction + failures.length) % failures.length;
      const row = failures[index];
      locate(row.id);
      setExpanded((prev) => new Set(prev).add(row.id));
    },
    [failures, failureIndex, locate],
  );

  useLayoutEffect(() => {
    const box = listRef.current;
    if (!box) return;
    const pending = locateRef.current;
    if (pending !== null) {
      const node = box.querySelector<HTMLElement>('[data-trace-index="' + pending + '"]');
      locateRef.current = null;
      if (node) {
        const top = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
        box.scrollTop = Math.max(0, top - box.clientHeight * 0.32);
      }
      return;
    }
    if (previousHeight.current) {
      box.scrollTop += box.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
    } else if (stickRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [filtered.length, filtered.at(-1)?.id, limit, seek]);

  const onScroll = useCallback(() => {
    const box = listRef.current;
    if (!box) return;
    const rest = box.scrollHeight - box.scrollTop - box.clientHeight;
    stickRef.current = rest < STICK_PX;
  }, []);

  const onListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End')
      return;
    const box = listRef.current;
    if (!box) return;
    const items = Array.from(box.querySelectorAll<HTMLButtonElement>('.pi-trace-main'));
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = at;
    if (event.key === 'ArrowDown') next = Math.min(items.length - 1, at + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, at <= 0 ? 0 : at - 1);
    else if (event.key === 'Home') next = 0;
    else next = items.length - 1;
    const target = items[next];
    if (target) {
      event.preventDefault();
      target.focus();
    }
  }, []);

  const drillIn = useCallback(
    (row: TraceRow) => {
      if (!row.childId) return;
      stickRef.current = true;
      setExpanded(new Set());
      setQuery('');
      setStateFilter('all');
      setLowCacheHits(false);
      setScopes((prev) => [...prev, { id: row.childId as string, label: row.label || '子任务' }]);
      onChild?.(row.childId);
    },
    [onChild],
  );

  const drillOut = () => {
    if (!scopes.length) return;
    stickRef.current = true;
    setExpanded(new Set());
    setQuery('');
    setStateFilter('all');
    setLowCacheHits(false);
    setScopes(scopes.slice(0, -1));
    onChild?.(scopes.at(-2)?.id ?? '');
  };

  const hidden = rows.length - filtered.length;

  return (
    <div className="pi-trajectory" data-duration={showDuration}>
      <div
        className="pi-trace-toolbar"
        role="toolbar"
        aria-label="轨迹显示控制"
      >
        <div className="pi-trace-filters" style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          <button
            type="button"
            className="pi-trace-chip"
            aria-pressed={showDuration}
            onClick={() => setShowDuration((v) => !v)}
          >
            <Icon name="clock" />
            <span>时长</span>
          </button>
          <details className="wr-trace-display">
            <summary>显示选项</summary>
            <button
              type="button"
              className="pi-trace-chip"
              aria-pressed={showTurns}
              onClick={() => setShowTurns((v) => !v)}
            >
              <Icon name="minus" />
              <span>轮次</span>
            </button>
            <button
              type="button"
              className="pi-trace-chip"
              aria-pressed={showTools}
              onClick={() => setShowTools((v) => !v)}
            >
              <Icon name="minus" />
              <span>调用</span>
            </button>
            <button
              type="button"
              className="pi-trace-chip"
              aria-pressed={showChildren}
              onClick={() => setShowChildren((v) => !v)}
            >
              <Icon name="minus" />
              <span>子调用</span>
            </button>
            {hasUsage && (
              <button
                type="button"
                className="pi-trace-chip pi-trace-cache-filter"
                aria-pressed={lowCacheHits}
                title="只看输入总量大于 0 且缓存命中率低于 90% 的模型步骤，再次点击取消"
                onClick={() => {
                  setLowCacheHits((value) => !value);
                  setLimit(PAGE_SIZE);
                  setFocusId(undefined);
                  stickRef.current = true;
                }}
              >
                <span>低命中 &lt;90%</span>
              </button>
            )}
          </details>
        </div>
      </div>
      <div className="wr-trace-find">
        <div className="pi-trace-search">
          <Icon name="search" />
          <input
            ref={searchRef}
            type="search"
            style={{ minWidth: 0 }}
            aria-label="搜索轨迹"
            placeholder="搜索轨迹"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="pi-trace-clear"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
            >
              <Icon name="clear" />
            </button>
          )}
        </div>
        <div
          className="pi-trace-failure-nav"
          role="group"
          aria-label="失败定位"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}
        >
            <select className="pi-trace-status-filter" aria-label="筛选执行状态" value={stateFilter}
              onChange={event=>{
                const next=event.target.value;
                if(next==='running'||next==='error'||next==='all'){
                  setStateFilter(next);setLimit(PAGE_SIZE);setFocusId(undefined);stickRef.current=true;
                }
              }}>
              <option value="all">全部状态</option>
              <option value="running">进行中 {matches.filter(r=>r.running).length}</option>
              <option value="error">仅失败 {matches.filter(r=>r.error).length}</option>
            </select>
          <button
            type="button"
            className="pi-trace-chip"
            aria-label="跳到失败"
            title={`定位当前筛选结果中的失败（共 ${failures.length} 处）`}
            disabled={!failures.length}
            onClick={() => locateFailure(1)}
          >
            失败
          </button>
          <button
            type="button"
            className="pi-trace-chip"
            aria-label="上一失败"
            disabled={!failures.length}
            onClick={() => locateFailure(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="pi-trace-chip"
            aria-label="下一失败"
            disabled={!failures.length}
            onClick={() => locateFailure(1)}
          >
            ↓
          </button>
          <span role="status" aria-live="polite" aria-label="失败位置">
            {failureIndex >= 0 ? failureIndex + 1 : 0} / {failures.length}
          </span>
        </div>
      </div>

      <div className="pi-tr-minimap" role="group" aria-label="全局时间线">
        <div className="pi-tr-legend" aria-label="时间线图例">
          {(Object.keys(KIND_LABEL) as Kind[]).map(kind => <span key={kind}>
            <i className={'is-' + kind} />{KIND_LABEL[kind]}</span>)}
          <span><i className="is-error" />异常</span>
        </div>
        {TRACKS.map((track) => (
          <div className="pi-tr-minimap-row" key={track.key}>
            <span className="pi-tr-minimap-name">{track.name}</span>
            <div className="pi-tr-minimap-lane">
              {timeline.lanes[track.key].map((block) => (
                <button
                  type="button"
                  key={track.key + ':' + block.index}
                  className={
                    'pi-tr-minimap-block is-' +
                    block.kind +
                    (block.error ? ' is-error' : '') +
                    (block.running ? ' is-running' : '') +
                    (focusId === block.id ? ' is-focus' : '')
                  }
                  title={block.title}
                  aria-label={'定位到 ' + block.title}
                  style={{
                    left: (block.start / Math.max(1, timeline.total)) * 100 + '%',
                    width: (block.span / Math.max(1, timeline.total)) * 100 + '%',
                  }}
                  onClick={() => locate(block.id)}
                />
              ))}
            </div>
          </div>
        ))}
      </div>

      {scopes.length > 0 && (
        <div className="pi-trace-scope">
          <button type="button" className="pi-trace-back" onClick={drillOut} aria-label="返回上一层">
            <Icon name="back" />
            <span>返回</span>
          </button>
          <span className="pi-trace-crumbs">
            <span>根轨迹</span>
            {scopes.map((scope) => (
              <span key={scope.id}>
                <i aria-hidden="true">/</i>
                {scope.label}
              </span>
            ))}
          </span>
          {running && <span className="pi-trace-live">运行中</span>}
        </div>
      )}

      <div className="pi-trace-list" ref={listRef} onScroll={onScroll} onKeyDown={onListKeyDown}>
        <div className="pi-trace-head" role="presentation">
          <span className="pi-trace-col-turn">{showTurns ? '轮次' : ''}</span>
          <span className="pi-trace-col-kind">类型</span>
          <span className="pi-trace-col-text">摘要</span>
          {showDuration && <span className="pi-trace-col-dur">时长</span>}
        </div>

        {limit < filtered.length && (
          <button
            type="button"
            className="pi-trace-more"
            onClick={() => {
              previousHeight.current = listRef.current?.scrollHeight ?? 0;
              setLimit((prev) => prev + PAGE_SIZE);
            }}
          >
            加载更早记录（还有 {filtered.length - limit} 条）
          </button>
        )}
        {visible.length === 0 && (
          <p className="pi-trace-empty">{rows.length === 0 ? '暂无轨迹记录' : '没有匹配的记录'}</p>
        )}

        {visible.map((row, index) => {
          const open = expanded.has(row.id);
          const dur = duration(row.durationMs);
          const usage = row.kind === 'assistant' && row.usage ? cacheHit(row.usage) : undefined;
          return (
            <div
              className={
                'pi-trace-row is-' +
                row.kind +
                (row.error ? ' is-error' : '') +
                (row.running ? ' is-running' : '') +
                (open ? ' is-open' : '') +
                (focusId === row.id ? ' is-focus' : '') +
                (row.depth ? ' is-nested' : '')
              }
              key={row.id}
              data-trace-index={index + offset}
              style={row.depth ? { paddingLeft: 12 + Math.min(4, row.depth) * 10 + 'px' } : undefined}
            >
              <div className="pi-trace-line">
                <button
                  type="button"
                  className="pi-trace-main"
                  aria-expanded={open}
                  onClick={() => toggleRow(row.id)}
                >
                  <span className="pi-trace-turn">
                    {showTurns &&
                    row.turn > 0 &&
                    (row.kind === 'user' ||
                      (index === 0 && (needle || offset)) ||
                      (index > 0 && visible[index - 1].turn !== row.turn)) ? (
                      '第 ' + row.turn + ' 轮'
                    ) : row.kind === 'assistant' ? (
                      <i className="pi-trace-dot" aria-hidden="true" />
                    ) : null}
                  </span>
                  <span className={'pi-trace-tag is-' + row.kind}>{KIND_LABEL[row.kind]}</span>
                  <span className="pi-trace-text">
                    {row.running && <i className="pi-trace-spin" aria-hidden="true" />}
                    <span className="pi-trace-summary">{summary(row)}</span>
                    {usage && (
                      <span
                        className="pi-trace-cache"
                        data-cache-hit={isLowCacheHit(row) ? 'low' : 'normal'}
                        title={usage.title}
                      >
                        {usage.text}
                      </span>
                    )}
                    {row.error && <span className="pi-trace-flag">失败</span>}
                    {row.running && <span className="pi-trace-flag is-live">运行中</span>}
                  </span>
                  {showDuration && <span className="pi-trace-dur">{dur}</span>}
                  <span className="pi-trace-chevron" aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </button>
                {row.kind === 'child' && row.childId && (
                  <button
                    type="button"
                    className="pi-trace-drill"
                    onClick={() => drillIn(row)}
                    aria-label={'下钻子任务 ' + (row.label || row.childId)}
                  >
                    <Icon name="enter" />
                    <span>下钻</span>
                  </button>
                )}
              </div>
              {open && (
                <div className="pi-trace-detail">
                  <p className="pi-trace-meta">
                    {row.kind === 'tool' && <code>{row.label}　</code>}
                    {row.at > 0 && clock(row.at)}
                    {showDuration && dur && ' · ' + dur}
                  </p>
                  <pre className="pi-trace-full">{row.text || '（无内容）'}</pre>
                  {row.detail && <pre className="pi-trace-full is-sub">{row.detail}</pre>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {hidden > 0 && <p className="pi-trace-status">已隐藏 {hidden} 条记录</p>}
    </div>
  );
}
