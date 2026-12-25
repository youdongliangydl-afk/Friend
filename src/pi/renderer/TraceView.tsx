import { useState, useEffect } from 'react';
import type { TraceRow } from '../trajectory-types';
import { TrajectoryPanel } from './TrajectoryPanel';
import './trace-view.css';

export function ChatTabs({ trace, onChange }: { trace: boolean; onChange: (trace: boolean) => void }) {
  return (
    <div
      role="tablist"
      aria-label="会话视图"
      className="pi-chat-tabs"
      onKeyDown={(e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const next = e.key === 'Home' ? false : e.key === 'End' ? true : !trace;
        onChange(next);
        e.currentTarget.querySelectorAll('button')[Number(next)]?.focus();
      }}
    >
      {['对话', '轨迹'].map((name, index) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={trace === !!index}
          tabIndex={trace === !!index ? 0 : -1}
          onClick={() => onChange(!!index)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
export function TraceView({ sessionId, initialMessage }: { sessionId: string; initialMessage?: string }) {
  const [child, selectChild] = useState('');
  const target = child || sessionId;
  const [result, setResult] = useState<{ id: string; rows: TraceRow[]; failed?: boolean }>();
  useEffect(() => {
    let alive = true,
      busy = false,
      dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      timer = undefined;
      if (!alive) return;
      if (busy) {
        dirty = true;
        return;
      }
      busy = true;
      dirty = false;
      try {
        const rows = await window.friendPi.trajectory(target);
        if (alive) setResult({ id: target, rows });
      } catch {
        if (alive) setResult({ id: target, rows: [], failed: true });
      } finally {
        busy = false;
        if (alive && dirty) schedule();
      }
    };
    const schedule = () => {
      if (!timer) timer = setTimeout(() => void refresh(), 200);
    };
    const off = window.friendPi.changed((id) => {
      if (!id || target === id) schedule();
    });
    void refresh();
    return () => {
      alive = false;
      clearTimeout(timer);
      off();
    };
  }, [target]);
  const current = result?.id === target ? result : undefined;
  return (
    <div className="pi-trace-host" role="tabpanel" aria-label="执行轨迹" aria-busy={!current}>
      {current?.failed && <span role="alert">无法读取该会话的轨迹。请检查原会话是否还存在。</span>}
      {initialMessage &&
        !child &&
        current &&
        !current.failed &&
        !current.rows.some((row) => row.messageId === initialMessage) && (
          <span role="status">未找到这一步的轨迹，已显示当前会话记录。</span>
        )}
      <TrajectoryPanel
        key={sessionId}
        initialMessage={initialMessage}
        rows={current?.rows ?? []}
        onChild={selectChild}
      />
    </div>
  );
}
