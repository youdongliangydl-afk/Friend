import { useEffect, useMemo, useRef, useState } from 'react';
import type { View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { duration, stepStatus } from './progress';
import { hasWorkApprovalCard } from './ApprovalImpact';
import { workChecks } from './work-issue-model';
import { isAppliedFileChange } from './workbench-diff-model';
import {
  executionEvents, executionPlan, executionProgress, executionScope, executionTurns, filterEvents,
  type ExecutionEvent, type ExecutionFilter, type ExecutionTurn,
} from './execution-model';
import './work-execution.css';

type HistoryProps = {
  view: View;
  turn?: ExecutionTurn;
  inspect?: (id: string) => void;
};

function HistoryRow({ event, locate }: { event: ExecutionEvent; locate?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const { row, name, time, target, state, status } = event;
  return <details data-event={row.id} onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary><time title={new Date(row.startedAt ?? row.at).toLocaleString()}>{time}</time>
      <span>{name}{target && <small title={target}>{target}</small>}</span>
      <small data-state={state}>{status}</small></summary>
    {expanded && <pre>{row.text || (row.running ? '等待执行回执' : '无文本输出')}</pre>}
    {locate && <button type="button" onClick={locate}>查看检查记录 ›</button>}
  </details>;
}

function History({ view, turn, inspect, dismiss }: HistoryProps & { dismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, select] = useState<ExecutionFilter>('all');
  const [query, search] = useState('');
  const events = useMemo(() => executionEvents(turn, view.pending), [turn, view.pending]);
  const shown = filterEvents(events, filter, query);
  const visible = new Set(shown);
  const checks = workChecks(view, true);
  const steps = executionPlan(turn);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const first = events[0], last = events.at(-1);
  return (
    <dialog className="work-history" ref={dialog} aria-label="任务进度" onCancel={dismiss}
      onClick={e => { if (e.target === dialog.current && e.clientX < e.currentTarget.getBoundingClientRect().left) dismiss(); }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <header><strong>任务进度</strong><button type="button" aria-label="关闭执行记录" onClick={dismiss}>×</button></header>
      <main>
        <h3>{turn?.request.text || view.session.title}</h3>
        {!!steps.length && <ol>{steps.map((step, i) =>
          <li key={step.id + i} data-state={step.status}>
            <i aria-hidden="true">{stepStatus[step.status][0]}</i><span>{step.text}</span>
            <small>{stepStatus[step.status][1]}</small>
          </li>)}</ol>}
        <div className="we-legend"><strong>执行记录</strong><span>{first && last &&
          <>{first.time} – {last.time}</>}</span></div>
        {!!events.length && <>
          <div className="we-scale" aria-label="本轮执行时间轴">
            {events.map(({ row, name, time, status, state }, i) => {
              const gap = events[i + 1]?.row.at - row.at;
              const label = [time, name, status, row.durationMs !== undefined && duration(row.durationMs)].filter(Boolean).join(' · ');
              return <button key={row.id} type="button" data-state={state} aria-label={label} title={label}
                style={{ flexGrow: row.durationMs || (gap > 0 ? gap : 1) }} disabled={!visible.has(events[i])}
                onClick={() => {
                  const node = dialog.current?.querySelector<HTMLDetailsElement>('[data-event="' + CSS.escape(row.id) + '"]');
                  if (!node) return;
                  node.open = true;
                  node.querySelector('summary')?.focus({ preventScroll: true });
                  node.scrollIntoView({ block: 'nearest' });
                }} />;
            })}
          </div>
          <div className="we-legend"><span data-state="normal">正常</span><span data-state="issue">异常</span>
            <span data-state="active">进行中</span><small>按记录顺序</small></div>
          <input type="search" aria-label="查找步骤、时间或文件" placeholder="查找步骤、时间或文件"
            value={query} onChange={e => search(e.target.value)} />
          <nav aria-label="筛选执行记录">{([['all', '全部'], ['issue', '异常'], ['changed', '文件变更']] as const)
            .map(([value, title]) => <button key={value} type="button" aria-pressed={filter === value}
              onClick={() => select(value)}>{title}</button>)}<small role="status">{shown.length} / {events.length}</small></nav>
        </>}
        {shown.map(event => <HistoryRow key={event.row.id} event={event}
          locate={inspect && checks.includes(event.row) ? () => {
            dismiss();
            inspect(event.row.id);
          } : undefined} />)}
        {!shown.length && <p>{events.length ? '未找到相关记录' : '本轮还没有工具记录'}</p>}
      </main>
    </dialog>
  );
}

export function WorkExecution({ view, inspect, pause }: Omit<HistoryProps, 'turn'> & { pause: () => void }) {
  const [open, toggle] = useState(false);
  const active = ['starting', 'running', 'waiting'].includes(view.session.status) && !view.session.quota;
  const current = useMemo(() => active || open ? executionTurns(view.messages).current : undefined,
    [view.messages, active, open]);
  if (!active) return open ? <History {...{ view, turn: current, inspect }} dismiss={() => toggle(false)} /> : null;
  const { label, count, total, current: hasStep, turn } = executionProgress(view, current);
  const approval = hasWorkApprovalCard(view.pending[0]);
  return <div className="work-progress-dock">
    <button type="button" aria-label={approval ? undefined : '查看执行记录 · ' + label}
      aria-haspopup="dialog" onClick={() => toggle(true)}>
      {approval ? <span>查看执行记录</span> : <><i aria-hidden="true" /><span title={label}>{label}</span></>}
      <Icon name="forward" size={14} />
    </button>
    {!!total && <>
      <progress value={count} max={total} aria-label={hasStep ? '当前步骤' : '已完成步骤'} />
      <small>{count} / {total}</small>
    </>}
    <button type="button" aria-label="暂停任务" title="暂停任务，保留已完成的操作" onClick={pause}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3v10m6-10v10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    </button>
    {open && <History {...{ view, turn, inspect }} dismiss={() => toggle(false)} />}
  </div>;
}

export function WorkExecutionResult({ view, turn, inspect }: HistoryProps) {
  const [open, toggle] = useState(false);
  if (!turn?.tools.length) return null;
  const files = new Set(turn.tools.filter(isAppliedFileChange).map(m => m.file));
  return <div className="work-execution-result">
    {!!files.size && <span>{!turn.answer && '已记录 ' + files.size + ' 个文件的写入。'}{executionScope(view, turn)}</span>}
    <button type="button" onClick={() => toggle(true)} aria-haspopup="dialog">查看执行记录</button>
    {open && <History {...{ view, turn, inspect }} dismiss={() => toggle(false)} />}
  </div>;
}
