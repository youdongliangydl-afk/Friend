import { Fragment, useLayoutEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Message, View } from '../shared';
import { duration, toolName, toolStatus } from './progress';
import { traceTarget } from './trace-summary';
import { isAppliedFileChange } from './workbench-diff-model';
import { terminalRunViews } from './terminal-runs';
import './activity-list.css';
import { activityPairs, WorkActivity } from './WorkActivity';

type ActivityFilter = 'all' | 'running' | 'failed' | 'changed';

const filters: readonly { key: ActivityFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '进行中' },
  { key: 'failed', label: '失败' },
  { key: 'changed', label: '文件变更' },
];

function isRunning(message: Message, pending: View['pending']) {
  const status = toolStatus(message, pending);
  return status === '进行中' || status === '等待批准' || status === '等待回复';
}

function matchesFilter(message: Message, filter: ActivityFilter, pending: View['pending']) {
  if (filter === 'running') return isRunning(message, pending);
  if (filter === 'failed') return toolStatus(message, pending) === '失败';
  if (filter === 'changed') return isAppliedFileChange(message);
  return true;
}

// Only inspect tool/step metadata and tool receipts. Conversation text is never searched.
function matchesQuery(message: Message, tokens: string[], pending: View['pending']) {
  const request = message.callId
    ? pending?.find((item) => item.callId && item.callId === message.callId)
    : undefined;
  const fields: string[] = [
    toolName(message.tool),
    message.tool ?? '',
    message.callId ?? '',
    message.file ?? '',
    message.targetPath ?? '',
    ...(message.role === 'tool' ? [traceTarget(message, request) ?? ''] : []),
    ...(message.steps ?? []),
    ...(message.planSteps?.map((step) => step.text) ?? []),
  ];
  if (message.role === 'tool') fields.push(message.text);
  const haystack = fields.join('\n').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function ActivityList({
  view,
  messages,
  pending,
  render,
  onStop,
  onLocate,
}: {
  view?: View;
  messages: Message[];
  pending: View['pending'];
  render: (m: Message) => ReactNode;
  onStop?: () => void;
  onLocate?: (messageId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const normalized = query.trim().toLowerCase();
  const [terminalNow, setTerminalNow] = useState(() => Date.now());
  const hasRunningTerminal = messages.some((message) => message.tool === 'run_shell' && message.running);
  useLayoutEffect(() => {
    if (!hasRunningTerminal) return;
    setTerminalNow(Date.now());
    const timer = window.setInterval(() => setTerminalNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningTerminal]);
  const terminals = useMemo(
    () => terminalRunViews(messages, pending, terminalNow),
    [messages, pending, terminalNow],
  );

  // Empty search never parses tool output, even when the session has many tools.
  const searched = useMemo(() => {
    if (!normalized) return null;
    const tokens = normalized.split(/\s+/);
    return messages.filter((message) => matchesQuery(message, tokens, pending));
  }, [messages, pending, normalized]);
  const base = searched ?? messages;

  const counts = useMemo(() => {
    let running = 0;
    let failed = 0;
    let changed = 0;
    for (const message of base) {
      if (isRunning(message, pending)) running++;
      if (toolStatus(message, pending) === '失败') failed++;
      if (isAppliedFileChange(message)) changed++;
    }
    return { all: base.length, running, failed, changed } as const;
  }, [base, pending]);

  const shown = useMemo(() => {
    if (filter === 'all') return base;
    return base.filter((message) => matchesFilter(message, filter, pending));
  }, [base, filter, pending]);
  const ordered = useMemo(() => shown.slice().reverse(), [shown]);

  const paired = useMemo(() => view && activityPairs(view, ordered), [view, ordered]);
  const active = query !== '' || filter !== 'all';
  const clearAll = () => {
    setQuery('');
    setFilter('all');
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    if (query !== '') {
      event.preventDefault();
      event.stopPropagation();
      setQuery('');
    } else if (filter !== 'all') {
      event.preventDefault();
      event.stopPropagation();
      setFilter('all');
    }
  };

  return (
    <div className="pwb-activity" onKeyDown={onKeyDown}>
      <div className="pwb-section-title">
        <span>任务进度与工具输出</span>
        <span>{messages.length}</span>
      </div>
      {terminals.length > 0 && (
        <section className="pwb-terminals" aria-label="终端任务">
          <div className="pwb-terminals-heading">
            <strong>终端任务</strong>
            <span>
              {terminals.filter((run) => run.message.running).length
                ? `${terminals.filter((run) => run.message.running).length} 进行中 · ${terminals.length} 条`
                : `${terminals.length} 条`}
            </span>
          </div>
          <ul className="pwb-terminal-list">
            {terminals.map((run) => (
              <li key={run.id} className="pwb-terminal-item" data-running={run.message.running ?? false}>
                <div className="pwb-terminal-main">
                  <code title={run.command}>{run.command || '终端命令'}</code>
                  <span>{run.status}</span>
                </div>
                <div className="pwb-terminal-meta">
                  {run.elapsedMs !== undefined && (
                    <span>
                      {run.message.running ? '已运行 ' : '用时 '}
                      {duration(run.elapsedMs)}
                    </span>
                  )}
                  {run.cwd && <span title={'工作目录 ' + run.cwd}>{run.cwd}</span>}
                  {run.message.timeoutMs !== undefined && <span>超时 {duration(run.message.timeoutMs)}</span>}
                  {onLocate && (
                    <button type="button" className="pwb-terminal-action" onClick={() => onLocate(run.id)}>
                      定位会话
                    </button>
                  )}
                  {run.message.running && onStop && (
                    <button type="button" className="pwb-terminal-action" onClick={onStop}>
                      停止本轮
                    </button>
                  )}
                </div>
                {run.message.running ? (
                  <small className="pwb-terminal-wait">输出会在命令结束后显示。</small>
                ) : (
                  run.outputTail !== undefined && (
                    <pre className="pwb-terminal-output">{run.outputTail || '（无输出）'}</pre>
                  )
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {messages.length === 0 ? (
        <div className="pwb-empty">暂无任务进度或工具输出</div>
      ) : (
        <>
          <div className="pwb-activity-tools">
            <div className="pwb-activity-search">
              <input
                type="search"
                inputMode="search"
                aria-label="搜索执行记录"
                placeholder="搜索工具、文件或执行结果"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="pwb-activity-filters" role="group" aria-label="筛选执行记录">
              {filters.map(({ key, label }) => (
                <button
                  key={key}
                  type="button"
                  aria-label={label}
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {label}
                  <span className="pwb-activity-count" aria-hidden="true">
                    {counts[key]}
                  </span>
                </button>
              ))}
              {active && (
                <button type="button" className="pwb-activity-clear" onClick={clearAll}>
                  清除
                </button>
              )}
            </div>
          </div>
          {ordered.length ? (
            ordered.map((message) => {
              if (paired?.consumed.has(message)) return null;
              const pair = paired?.paired.get(message);
              return pair && view ? <WorkActivity key={message.id} view={view} pair={pair} locate={onLocate} /> :
                <Fragment key={message.id}>{render(message)}</Fragment>;
            })
          ) : (
            <div className="pwb-empty pwb-activity-empty">
              没有匹配的执行记录
              <button type="button" onClick={clearAll}>
                清除搜索与筛选
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
