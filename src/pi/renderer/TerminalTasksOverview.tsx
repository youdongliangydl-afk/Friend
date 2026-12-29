import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { Snapshot, TerminalTaskSummary } from '../shared';
import { duration } from './progress';
import './terminal-tasks-overview.css';

export const ShowInteractiveTerminal = createContext<((task: TerminalTaskSummary) => void) | undefined>(undefined);

const stateLabel: Record<TerminalTaskSummary['state'], string> = {
  running: '运行中',
  approval: '等待批准',
};

function elapsed(task: TerminalTaskSummary, now: number) {
  return duration(Math.max(0, now - task.startedAt));
}

/**
 * Show scoped run_shell commands and busy interactive terminals across Work sessions.
 * The list is derived from the host snapshot, so nothing needs to be fetched on open.
 */
export function TerminalTasksOverview({
  snapshot,
  selectedId,
  onSelect,
}: {
  snapshot: Snapshot;
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const showTerminal = useContext(ShowInteractiveTerminal);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const tasks = snapshot.terminalTasks ?? [];
  const pending = tasks.filter(task => task.state === 'approval').length;
  const running = tasks.length - pending;
  const status = [running && running + ' 个运行中', pending && pending + ' 个等待批准'].filter(Boolean).join(' · ');
  useLayoutEffect(() => {
    if (!open || !trigger.current || !dialog.current) return;
    const anchor = trigger.current, panel = dialog.current;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const top = Math.min(box.bottom + 8, Math.max(12, window.innerHeight - 212));
      const left = Math.max(12, Math.min(window.innerWidth - panel.offsetWidth - 12, box.left - 170));
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
      panel.style.maxHeight = Math.max(0, window.innerHeight - top - 12) + 'px';
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => (close.current ?? dialog.current)?.focus());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const root = dialog.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((node) => node.getClientRects().length > 0);
      if (!focusable.length) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(timer);
      window.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected && previous !== document.body) previous.focus({ preventScroll: true });
      else trigger.current?.focus({ preventScroll: true });
    };
  }, [open]);
  function choose(task: TerminalTaskSummary) {
    setOpen(false);
    if (task.interactive && showTerminal) showTerminal(task);
    else if (task.sessionId !== selectedId) onSelect(task.sessionId);
  }
  return (
    <div className="pi-terminal-overview">
      <button
        ref={trigger}
        type="button"
        className="pi-nav-button pi-terminal-overview-trigger"
        aria-label="终端任务"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-description={status || '当前没有终端任务'}
        title={status ? '终端任务 · ' + status : '跨会话终端任务'}
        onClick={() => setOpen(true)}
      >
        <Icon name="terminal" size={18} />
        {tasks.length > 0 && (
          <span className="pi-terminal-overview-count" data-running={running || undefined} aria-label={status} data-pending={pending || undefined}>
            {tasks.length > 99 ? '99+' : tasks.length}
          </span>
        )}
      </button>
      {open &&
        createPortal(
          <div
            className="pi-modal-backdrop pi-terminal-overview-layer"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setOpen(false);
            }}
          >
            <section
              ref={dialog}
              tabIndex={-1}
              className="pi-modal pi-terminal-overview-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="pi-terminal-overview-title"
            >
              <header className="pi-terminal-overview-header">
                <h2 id="pi-terminal-overview-title">终端任务</h2>
                <p role="status">{status || '0 个运行中'}</p>
                <button
                  ref={close}
                  type="button"
                  className="pi-terminal-overview-close"
                  aria-label="关闭终端任务"
                  onClick={() => setOpen(false)}
                >
                  ×
                </button>
              </header>
              {tasks.length > 0 ? (
                <ul className="pi-terminal-overview-list" aria-label="正在运行的终端任务">
                  {tasks.map((task) => (
                    <li key={task.sessionId + ':' + task.messageId}>
                      <button
                        type="button"
                        className={
                          'pi-terminal-overview-row' +
                          (task.sessionId === selectedId ? ' is-current' : '')
                        }
                        data-terminal-session={task.sessionId}
                        data-terminal-message={task.messageId}
                        data-terminal-state={task.state}
                        onClick={() => choose(task)}
                      >
                        <span className="pi-terminal-overview-icon"><Icon name="terminal" size={17} /></span>
                        <span className="pi-terminal-overview-session">
                          {task.sessionTitle || '未命名会话'}
                          {task.sessionId === selectedId && <small>当前会话</small>}
                        </span>
                        <code className="pi-terminal-overview-command" title={task.command}>
                          {task.command || '终端命令'}
                        </code>
                        <span className="pi-terminal-overview-meta">
                          <span className={'pi-terminal-overview-state is-' + task.state}>
                            {stateLabel[task.state]}
                          </span>
                          <span>
                            {task.state === 'approval' ? '已等待 ' : task.interactive ? '约 ' : '已运行 '}
                            {elapsed(task, now)}
                          </span>
                          {task.timeoutMs !== undefined && <span>超时 {duration(task.timeoutMs)}</span>}
                          {task.cwd && <span title={'工作目录 ' + task.cwd}>{task.cwd}</span>}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="pi-terminal-overview-empty">
                  <Icon name="terminal" size={30} />
                  <strong>暂无运行的终端任务</strong>
                  <span>运行命令后，可在这里跨会话查看终端任务。</span>
                </div>
              )}
              <p className="pi-terminal-overview-footnote">
                选择任务回到原会话，可在终端或进度中查看和停止命令。
              </p>
            </section>
          </div>,
          document.body,
        )}
    </div>
  );
}
