import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message } from '../shared';
import { toolStatus } from './progress';
import { commandFiles, latestTurnStart } from './work-turn-files';
import { htmlPath } from './work-preview-model';
import {
  changedFiles,
  changeTree,
  isAppliedFileChange,
  changeTurns,
  compareSnapshot,
  diffRows,
  diffHunkStarts,
  type ChangeTreeNode,
  type DiffLine,
  type DiffResult,
  type DiffRow,
} from './workbench-diff-model';
import './workbench-diff.css';
import './work-change-groups.css';
import { ReadableChange } from './ReadableChange';

export type DiffScope = 'all' | 'latest';
export type DiffLayout = 'unified' | 'split';

type CachedDiff = { before?: string; after?: string; beforeHash?: string | null; result: DiffResult };

function matchesSnapshot(cached: CachedDiff | undefined, message: Message): cached is CachedDiff {
  return (
    !!cached &&
    cached.before === message.before &&
    cached.after === message.after &&
    cached.beforeHash === message.beforeHash
  );
}

// Keep totals independent of fold state, reuse existing computations, and yield between
// file comparisons so a long history doesn't block the UI for every previous snapshot.
export function useSnapshotDiffs(messages: Message[]) {
  const [cache, setCache] = useState(new Map<string, CachedDiff>());
  useEffect(() => {
    const next = new Map<string, CachedDiff>();
    let index = 0;
    let timer: ReturnType<typeof setTimeout>;
    function step() {
      const start = performance.now();
      for (; index < messages.length; index++) {
        const message = messages[index];
        const cached = cache.get(message.id);
        next.set(
          message.id,
          matchesSnapshot(cached, message)
            ? cached
            : {
                before: message.before,
                after: message.after,
                beforeHash: message.beforeHash,
                result: compareSnapshot(message),
              },
        );
        if (performance.now() - start > 12) {
          index++;
          break;
        }
      }
      setCache(new Map(next));
      if (index < messages.length) timer = setTimeout(step, 0);
    }
    timer = setTimeout(step, 0);
    return () => clearTimeout(timer);
  }, [messages]);
  return useCallback(
    (message: Message) => {
      const cached = cache.get(message.id);
      return matchesSnapshot(cached, message) ? cached.result : undefined;
    },
    [cache],
  );
}

function Counts({ plus, minus }: { plus: number; minus: number }) {
  return (
    <span className="pwd-counts">
      <span className="pwd-plus">+{plus}</span>
      <span className="pwd-minus">−{minus}</span>
    </span>
  );
}

export function SnapshotTotal({
  records,
  lookup,
}: {
  records: Message[];
  lookup: (message: Message) => DiffResult | undefined;
}) {
  let plus = 0;
  let minus = 0;
  let unknown = 0;
  let pending = false;
  for (const record of records) {
    const diff = lookup(record);
    if (!diff) pending = true;
    else if ('reason' in diff) unknown++;
    else {
      plus += diff.plus;
      minus += diff.minus;
    }
  }
  if (pending) return <small role="status">正在计算行数…</small>;
  if (unknown)
    return (
      <small title={`已计算快照合计，另有 ${unknown} 项无法计算`}>
        {records.length > unknown && <Counts plus={plus} minus={minus} />} {unknown} 项行数未知
      </small>
    );
  return <Counts plus={plus} minus={minus} />;
}

function Side({ line, side, changed }: { line?: DiffLine; side: 'old' | 'new'; changed: boolean }) {
  return (
    <div
      className={`pwd-side pwd-${side}${changed && line ? (side === 'old' ? ' pwd-removed' : ' pwd-added') : ''}`}
    >
      <span className="pwd-gutter">{line?.number}</span>
      <span className="pwd-mark" aria-hidden="true">
        {changed && line ? (side === 'old' ? '−' : '+') : ''}
      </span>
      <code>{line && <LineContent line={line} />}</code>
    </div>
  );
}

function LineContent({ line }: { line: DiffLine }) {
  return (
    <>
      {line.spans
        ? line.spans.map((span, i) => (
            <span key={i} className={span.changed ? 'pwd-inline-change' : undefined}>
              {span.text}
            </span>
          ))
        : line.text}
      {!line.newline && (
        <span className="pwd-eol" title="文件末尾无换行">
          {' '}
          ↵缺失
        </span>
      )}
    </>
  );
}

// Both the rendered preview and navigation use the same bounded row representation.
const previewCache = new WeakMap<DiffResult, DiffRow[]>();
function previewRows(diff?: DiffResult): DiffRow[] {
  if (!diff || 'reason' in diff) return [];
  const cached = previewCache.get(diff);
  if (cached) return cached;
  const rows = diffRows(diff);
  previewCache.set(diff, rows);
  return rows;
}

const DiffPreview = memo(function DiffPreview({
  diff,
  layout,
  activeHunk,
  context,
  onLine,
}: {
  context: boolean;
  onLine?: (line: number) => void;
  diff: DiffResult;
  layout: DiffLayout;
  activeHunk?: number;
}) {
  const rows = previewRows(diff);
  if ('reason' in diff) return <div className="pwd-unavailable">{diff.reason}，可展开原始快照。</div>;
  if (!diff.plus && !diff.minus) return <div className="pwd-unavailable">快照内容没有行差异</div>;
  const singleRow = (
    before: DiffLine | undefined,
    after: DiffLine | undefined,
    kind: 'context' | 'added' | 'removed',
    key: string,
    hunk?: number,
  ) => (
    <div
      className={`pwd-unified-row pwd-${kind}`}
      key={key}
      data-diff-hunk={hunk}
      data-current={hunk !== undefined && hunk === activeHunk ? 'true' : undefined}
    >
      <span className="pwd-gutter">{before?.number}</span>
      {after && onLine ?
        <button className="pwd-gutter" title="在此版本查看上下文"
          aria-label={'查看第 ' + after.number + ' 行'} onClick={() => onLine(after.number)}>{after.number}</button>
        : <span className="pwd-gutter">{after?.number}</span>}
      <span className="pwd-mark" aria-hidden="true">
        {kind === 'added' ? '+' : kind === 'removed' ? '−' : ''}
      </span>
      <code>
        <LineContent line={(after ?? before)!} />
      </code>
    </div>
  );
  const result = [];
  const hunkStarts = new Set(diffHunkStarts(rows));
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!context && (row.kind === 'context' || row.kind === 'gap')) continue;
    const hunk = hunkStarts.has(i) ? i : undefined;
    if (row.kind === 'gap' || row.kind === 'limit') {
      result.push(
        <div className="pwd-gap" key={i}>
          {row.kind === 'limit' ? '差异预览已截断，可展开完整快照' : `⋯ ${row.count} 行未变更`}
        </div>,
      );
    } else if (layout === 'split') {
      result.push(
        <div
          className="pwd-split-row"
          key={i}
          data-diff-hunk={hunk}
          data-current={hunk !== undefined && hunk === activeHunk ? 'true' : undefined}
        >
          <Side line={row.before} side="old" changed={row.kind === 'change'} />
          <Side line={row.after} side="new" changed={row.kind === 'change'} />
        </div>,
      );
    } else if (row.kind === 'context') {
      result.push(singleRow(row.before, row.after, 'context', `${i}`));
    } else {
      if (row.before) result.push(singleRow(row.before, undefined, 'removed', i + '-old', hunk));
      if (row.after) result.push(singleRow(undefined, row.after, 'added', i + '-new', row.before ? undefined : hunk));
    }
  }
  return (
    <div
      className="pwd-preview pi-line-diff"
      data-layout={layout}
      aria-label={layout === 'split' ? '双栏差异' : '单栏差异'}
    >
      {layout === 'split' && (
        <div className="pwd-split-head">
          <span>变更前</span>
          <span>变更后</span>
        </div>
      )}
      {result}
    </div>
  );
});

function Snapshot({ label, text }: { label: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>{label}</summary>
      {expanded && <pre className="pwb-output">{text || '空文件'}</pre>}
    </details>
  );
}

// Describe only what a pair of snapshots proves. A later test does not
// establish the author's reason for a change or its effect at runtime.
export function changeExplanation(diff: DiffResult) {
  if ('reason' in diff || (!diff.plus && !diff.minus)) return;
  const rows = previewRows(diff);
  const first = rows.find(row => row.kind === 'change');
  if (!first || first.kind !== 'change') return;
  const n = first.after?.number ?? first.before?.number;
  if (!n) return;
  const setting = (line?: DiffLine) => line?.text.trim().match(/^([\w-]{1,45})\s*:\s*([+-]?[.\d]+[a-z%]{0,6});?$/i);
  const old = setting(first.before), next = setting(first.after);
  if (old && next && old[1] === next[1] && diff.plus === 1 && diff.minus === 1)
    return '第 ' + n + ' 行的 ' + next[1] + ' 从 ' + old[2] + ' 调整为 ' + next[2] + '。';
  return (first.after ? '从第 ' : '从修改前第 ') + n + ' 行起，' +
    [diff.minus && '移除 ' + diff.minus + ' 行', diff.plus && '新增 ' + diff.plus + ' 行'].filter(Boolean).join('，') + '。';
}

const ChangeCard = memo(function ChangeCard({
  message,
  sequence,
  diff,
  layout,
  collapsed,
  current,
  activeHunk,
  onToggle,
  onOriginal,
  onSelect,
}: {
  message: Message;
  sequence?: string;
  diff?: DiffResult;
  layout: DiffLayout;
  collapsed: boolean;
  current: boolean;
  activeHunk?: number;
  onToggle: () => void;
  onOriginal?: () => void;
  onSelect?: (line?: number) => void;
}) {
  const [context, setContext] = useState(false);
  const [raw,setRaw] = useState(false);
  const [only,setOnly] = useState(false);
  const applied=isAppliedFileChange(message);
  const created=message.beforeHash===null && !message.before;
  const markdown=/\.(?:md|markdown|mdown)$/i.test(message.file??'');
  const readable=applied && !!diff && 'parts' in diff && !message.truncated && message.after!==undefined && message.after.length<=180000 &&
    (created || ((markdown || /\.txt$/i.test(message.file??'')) && diff && 'parts' in diff && (diff.plus || diff.minus) &&
      diff.parts.reduce((n,p)=>n+p.count,0)<=200 && !/^(?:```|~~~)/m.test((message.before??'')+'\n'+message.after)));
  const reading=readable && !raw && layout==='unified';
  return (
    <article className="pwb-card pwd-card" data-change-id={message.id} data-current={current?'true':undefined}>
      <div className="pwd-card-top">
        <button className="pwd-card-toggle" aria-label={(collapsed?'展开':'收起')+'变更 '+message.file+(sequence?' · '+sequence:'')}
          aria-expanded={!collapsed} onClick={onToggle}>
          <span aria-hidden="true">{collapsed?'›':'⌄'}</span><Icon name="file" size={15}/>
          <strong title={message.file}>{message.file}</strong>
        </button>
        {applied ? <span className="fr-status" data-new={created}>{created?'新建':'已修改'}</span> :
          <span className="pwb-proposal-status">{message.applied===false?toolStatus(message)+' · 未应用':message.error||message.outcome?toolStatus(message)+' · 未确认应用':'结果待确认'}</span>}
        {sequence?.includes('次修改') && <small>{sequence.split(' · ').at(-1)}</small>}
        {message.truncated && <small>快照已截断</small>}
        {!collapsed && reading && !created && <button aria-pressed={only} onClick={()=>setOnly(!only)}>{only?'显示全文':'只看改动'}</button>}
        {!collapsed && <details className="pwd-extras" style={{marginLeft:'auto'}}>
          <summary aria-label="文件选项" title="文件选项">···</summary>
          <div className="fr-tools">
            {readable && layout==='unified' && <button onClick={()=>setRaw(!raw)}>{raw?'文档视图':'源码对比'}</button>}
            {onOriginal && <button onClick={onOriginal}>当前文件</button>}
            {onSelect && <button onClick={()=>onSelect()}>历史版本</button>}
            {diff && 'parts' in diff && <Counts plus={diff.plus} minus={diff.minus}/>}
          </div>
          {message.before!==undefined && <Snapshot label="修改前快照" text={message.before}/>}
          {message.after!==undefined && <Snapshot label="修改后快照" text={message.after}/>}
        </details>}
      </div>
      {!collapsed && <div className="pwd-card-body">
        {reading && diff && 'parts' in diff ? <ReadableChange text={message.after!} diff={diff} only={only} created={created} markdown={markdown}
          hunks={diffHunkStarts(previewRows(diff))} active={activeHunk}/> : diff ?
          <DiffPreview diff={diff} layout={layout} activeHunk={activeHunk} context={context} onLine={message.truncated?undefined:onSelect}/> :
          <div className="pwd-unavailable">正在计算差异…</div>}
        {!reading && diff && 'parts' in diff && diff.parts.some(p=>!p.added&&!p.removed) &&
          <button className="wr-show-context" aria-expanded={context} onClick={()=>setContext(!context)}>{context?'收起上下文':'查看上下文'}</button>}
      </div>}
    </article>
  );
});

function TreeNodes({
  nodes,
  selected,
  current,
  onSelect,
}: {
  nodes: ChangeTreeNode[];
  selected?: string;
  current?: string;
  onSelect: (path: string) => void;
}) {
  return (
    <ul>
      {nodes.map((node) => (
        <li key={node.path}>
          {node.file ? (
            <button
              title={node.path}
              aria-pressed={node.path === selected}
              aria-current={node.path === current ? 'location' : undefined}
              onClick={() => onSelect(node.path)}
            >
              <Icon name="file" size={14} />
              <span>{node.name}</span>
            </button>
          ) : (
            <details open>
              <summary title={node.path}>
                <Icon name="folder" size={14} />
                <span>{node.name}</span>
              </summary>
              <TreeNodes nodes={node.children} selected={selected} current={current} onSelect={onSelect} />
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

type Props = {
  messages: Message[];
  scope: DiffScope;
  turnId?: string;
  onSessionChanges: () => void;
  layout: DiffLayout;
  treeOpen: boolean;
  onScope: (scope: DiffScope) => void;
  onLayout: (layout: DiffLayout) => void;
  onTree: () => void;
  folded: string[];
  onFold: (ids: string[]) => void;
  onOriginal?: (path: string) => void;
  onPreview?: (path: string) => void;
  onSelect: (path: string, id: string, line?: number) => void;
};

export function WorkbenchDiff({
  messages,
  scope,
  turnId,
  onSessionChanges,
  layout,
  treeOpen,
  onScope,
  onLayout,
  onTree,
  folded,
  onFold,
  onPreview,
  onOriginal,
  onSelect,
}: Props) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  const [active, setActive] = useState<{ id: string; hunk?: number }>();
  const root = useRef<HTMLElement>(null);
  const scrollRequested = useRef(false);
  const turns = useMemo(() => changeTurns(messages), [messages]);
  const latestTurnId = scope === 'latest' ? turns[0]?.id : undefined;
  useEffect(() => {
    setSelected(undefined);
    setQuery('');
    setActive(undefined);
  }, [turnId, latestTurnId]);
  const scoped = useMemo(() => {
    if (turnId) return turns.filter(turn => turn.id === turnId);
    if (scope !== 'latest') return turns;
    const start = latestTurnStart(messages);
    return messages[start]?.backgroundStart !== undefined ? changeTurns(messages.slice(start)) : turns.slice(0, 1);
  }, [turns, scope, turnId, messages]);
  const commands = useMemo(() => {
    const start = turnId ? messages.findIndex(m => m.role === 'user' && m.id === turnId)
      : scope === 'latest' ? latestTurnStart(messages) : 0;
    if (start < 0) return [];
    const end = turnId ? messages.findIndex((m, i) => i > start && m.role === 'user') : -1;
    return messages.slice(start, end === -1 ? undefined : end).flatMap(row =>
      commandFiles(row).map(file => ({file, id:row.id})));
  }, [messages, turnId, scope]);
  const records = useMemo(() => scoped.flatMap((turn) => [...turn.changes, ...turn.proposals]), [scoped]);
  const lookup = useSnapshotDiffs(records);
  const filter = (message: Message) =>
    !treeOpen ||
    ((!selected || selected === message.file) &&
      message.file!.toLowerCase().includes(query.trim().toLowerCase()));
  const visible = records.filter(filter);
  const visibleApplied = visible.filter(isAppliedFileChange);
  const proposals = scoped.flatMap((turn) => turn.proposals.filter(filter).slice().reverse());
  const byFile = changedFiles(scoped.flatMap(turn => turn.changes.filter(filter).slice().reverse()));
  const visibleCommands = commands.filter(({file}) => (!selected || file.path === selected) &&
    (!query.trim() || file.path.toLowerCase().includes(query.trim().toLowerCase())));
  const fileCount = new Set([...byFile.keys(), ...visibleCommands.map(({file}) => file.path)]).size;
  const turnOf = new Map(scoped.flatMap(turn => turn.changes.map(m => [m, turn.number] as const)));
  const older = [...byFile.values()].flatMap(rows => rows.slice(1));
  // Keep one visible version per file by default. Explicit collapse/expand
  // state, including keyboard navigation, takes precedence for each receipt.
  const [revealed, show] = useState<Set<string>>(() => new Set());
  const navigation = [
    ...[...byFile.values()].flat(),
    ...proposals,
  ].flatMap((message) => {
    const starts = diffHunkStarts(previewRows(lookup(message)));
    return (starts.length ? starts : [undefined]).map((hunk) => ({
      id: message.id,
      path: message.file,
      hunk,
    }));
  });
  const activeIndex = navigation.findIndex((item) => item.id === active?.id && item.hunk === active?.hunk);
  const current = navigation[activeIndex];
  const foldedIds = new Set([...folded, ...older.filter(m => !revealed.has(m.id)).map(m => m.id)]);
  const reveal = (items: string[]) => show(previous => new Set([...previous, ...items]));
  const allFolded = visible.length > 0 && visible.every((message) => foldedIds.has(message.id));
  const tree = useMemo(
    () =>
      changeTree(
        [...records.map(message => message.file!), ...commands.map(({file}) => file.path)]
          .filter((path) => path.toLowerCase().includes(query.trim().toLowerCase())),
      ),
    [records, commands, query],
  );
  const changeScope = (next: DiffScope) => {
    setSelected(undefined);
    setQuery('');
    setActive(undefined);
    onScope(next);
  };
  const toggleAll = () => {
    if (allFolded) reveal(visible.map(m => m.id));
    for (const message of visible) allFolded ? foldedIds.delete(message.id) : foldedIds.add(message.id);
    onFold([...foldedIds]);
  };
  const navigateChange = (offset: -1 | 1) => {
    const index = activeIndex < 0 ? (offset === 1 ? 0 : navigation.length - 1) : activeIndex + offset;
    const target = navigation[index];
    if (!target) return;
    if (foldedIds.has(target.id)) {
      reveal([target.id]);
      onFold(folded.filter((id) => id !== target.id));
    }
    scrollRequested.current = true;
    setActive(target);
  };
  useLayoutEffect(() => {
    if (!scrollRequested.current || !current) return;
    const card = Array.from(root.current?.querySelectorAll<HTMLElement>('.pwd-card') ?? []).find(
      (element) => element.dataset.changeId === current.id,
    );
    if (!card) return;
    const target =
      current.hunk === undefined
        ? card
        : card.querySelector<HTMLElement>(`[data-diff-hunk="${current.hunk}"]`);
    if (!target) return;
    scrollRequested.current = false;
    const treeNode = root.current?.querySelector<HTMLElement>('.pwd-tree button[aria-current="location"]');
    for (let ancestor = treeNode?.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
      if (ancestor.classList.contains('pwd-tree')) break;
    }
    target.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [current, folded]);
  const render = (items: Message[], applied: boolean) =>
    items.map((message, i) => (
        <ChangeCard
          key={message.id}
          message={message}
          sequence={applied ? (turnOf.get(message) ? '第 ' + turnOf.get(message) + ' 轮' : '历史快照') +
            (items.length > 1 ? ' · 第 ' + (items.length - i) + ' 次修改' : '') : undefined}
          diff={lookup(message)}
          layout={layout}
          collapsed={foldedIds.has(message.id)}
          current={current?.id === message.id}
          activeHunk={current?.id === message.id ? current.hunk : undefined}
          onToggle={() => {
            if (foldedIds.has(message.id)) reveal([message.id]);
            onFold(foldedIds.has(message.id) ? folded.filter(id => id !== message.id) : [...folded, message.id]);
          }}
          onOriginal={applied && onOriginal ? () => onOriginal(message.file!) : undefined}
          onSelect={
            applied && message.after !== undefined ? line => onSelect(message.file!, message.id, line) : undefined
          }
        />
      ));
  return (
    <section
      className="pwd-root"
      aria-label="文件变更"
      ref={root}
      onKeyDown={(event) => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        if (event.target instanceof HTMLInputElement) return;
        event.preventDefault();
        navigateChange(event.key === 'ArrowUp' ? -1 : 1);
      }}
    >
      <div className="pwd-toolbar">
        <div className="pwd-heading">

          <span className="pwd-visible-total" title="当前匹配的已应用变更，各工具写入快照的累积行数">
            {fileCount > 1 || visibleApplied.length + visibleCommands.length > 1 ? `${fileCount} 个文件 · ${visibleApplied.length + visibleCommands.length} 次修改` : null}
          </span>
          <div className="pwd-segment" role="group" aria-label="变更范围">
            {turnId ? (
              <>
                <button aria-pressed="true" disabled>
                  指定轮次
                </button>
                <button onClick={onSessionChanges}>会话变更</button>
              </>
            ) : (
              <>
                <button aria-pressed={scope === 'latest'} onClick={() => changeScope('latest')}>
                  本轮
                </button>
                <button aria-pressed={scope === 'all'} onClick={() => changeScope('all')}>
                  全部
                </button>
              </>
            )}
          </div>
        </div>
        <details className="pwd-extras"><summary aria-label="变更选项" title="变更选项">···</summary>
        <div className="pwd-actions">
          <div className="pwd-segment pwd-navigation" role="group" aria-label="定位变更">
            <button
              aria-label="上一处变更"
              title="上一处变更 (Alt+↑)"
              disabled={!navigation.length || activeIndex === 0}
              onClick={() => navigateChange(-1)}
            >
              ↑
            </button>
            <span aria-live="polite">
              {activeIndex + 1}/{navigation.length}
            </span>
            <button
              aria-label="下一处变更"
              title="下一处变更 (Alt+↓)"
              disabled={!navigation.length || activeIndex === navigation.length - 1}
              onClick={() => navigateChange(1)}
            >
              ↓
            </button>
          </div>
          <button onClick={toggleAll} disabled={!visible.length}>
            {allFolded ? '展开全部' : '收起全部'}
          </button>
          <div className="pwd-segment" role="group" aria-label="差异布局">
            <button aria-pressed={layout === 'unified'} onClick={() => onLayout('unified')}>
              单栏
            </button>
            <button aria-pressed={layout === 'split'} onClick={() => onLayout('split')}>
              双栏
            </button>
          </div>
        </div></details>
        <div className="pwd-actions"><button
            aria-label={treeOpen ? '隐藏文件树' : '显示文件树'}
            title={treeOpen ? '隐藏文件树' : '显示文件树'}
            aria-pressed={treeOpen}
            onClick={() => {
              if (treeOpen) {
                setQuery('');
                setSelected(undefined);
              }
              onTree();
            }}
          >
            <Icon name="sidebar" size={16} />

          </button>
        </div>
      </div>
      <div className="pwd-content">
        {treeOpen && (
          <aside className="pwd-tree" aria-label="变更文件树">
            <label>
              <span>搜索文件</span>
              <input
                type="search"
                aria-label="搜索变更文件"
                placeholder="搜索路径"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setSelected(undefined);
                  setActive(undefined);
                }}
              />
            </label>
            {selected && (
              <button className="pwd-clear" onClick={() => setSelected(undefined)}>
                显示所有匹配文件
              </button>
            )}
            {tree.length > 0 ? (
              <TreeNodes
                nodes={tree}
                selected={selected}
                current={current?.path}
                onSelect={(path) => {
                  setSelected(selected === path ? undefined : path);
                  setActive(undefined);
                }}
              />
            ) : (
              <small>没有匹配文件</small>
            )}
          </aside>
        )}
        <div className="pwd-list" data-read-file="diff:visible" data-review-diff="">
          {!!scoped.length && !scoped[0].changes.length && !commands.length && (
            <p className="pwd-empty">{turnId ? '该轮' : '本轮'}没有文件修改</p>
          )}
          {!!(records.length || commands.length) && !visible.length && !visibleCommands.length && <p className="pwd-empty">无匹配的文件变更</p>}
          {[...byFile].map(([path, edits]) => (
            <section key={path} className="pwd-turn wr-file-group" aria-label={path + ' 的变更'}>
              {render(edits, true)}
              {onPreview && htmlPath(path) &&
                <button className="pwb-link" onClick={() => onPreview(path)}>核对网页效果</button>}
            </section>
          ))}
          {visibleCommands.map(({id,file}) =>
            <section key={id + ':' + file.path} className="pwd-turn wr-file-group">
              <header className="pwd-turn-heading"><Icon name="terminal" size={15} />
                <strong>{file.path}</strong><span>{file.before === null ? '新增' : '修改'} · 已集成</span>
              </header>
              {file.patch ? <pre className="pwb-output">{file.patch}</pre> : <p>命令未保留可读的行差异。</p>}
              {onOriginal && <button className="pwb-link" onClick={() => onOriginal(file.path)}>打开原文件 ↗</button>}
              {onPreview && htmlPath(file.path) &&
                <button className="pwb-link" onClick={() => onPreview(file.path)}>核对网页效果</button>}
            </section>)}
          {!scoped.length && !commands.length && (
            <p className="pwd-empty">{turnId ? '该轮对话已不存在或尚未载入' : '本次会话暂无文件变更'}</p>
          )}
          {proposals.length > 0 && (
            <section>
              <header className="pwd-turn-heading">
                <strong>未应用或待确认的提案</strong>
                <span>{proposals.length} 项</span>
              </header>
              {render(proposals, false)}
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
