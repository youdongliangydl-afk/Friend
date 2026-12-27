import { useState } from 'react';
import type { View } from '../shared';
import { MetricsInline } from './SessionMetrics';

const pins = new Set<string>();

export function WorkUsage({
  view,
  showUsage = true,
  showContext = true,
}: {
  view: View;
  showUsage?: boolean;
  showContext?: boolean;
}) {
  const key = JSON.stringify([view.session.id, view.session.workspace]);
  const [open, setOpen] = useState(() => pins.has(key));
  const [pinned, fix] = useState(() => pins.has(key));
  if (!showUsage && !showContext) return null;
  const used = view.context?.percent ?? view.metrics?.contextPercent;
  return (
    <>
      {showContext && typeof used === 'number' && used >= 90 && used <= 100 && (
        <span className="wf-warning" role="status">
          上下文已用 {Math.floor(used)}%
        </span>
      )}
      <button className="wf-usage" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起详情' : '运行详情'} <span aria-hidden="true">{open ? '⌃' : '⌄'}</span>
      </button>
      {open && (
        <section aria-label="运行详情" className="wf-usage-open">
          <div className="wf-readings">
            <MetricsInline detail view={view} showUsage={showUsage} showContext={showContext} />
          </div>
          <button
            aria-pressed={pinned}
            onClick={() => {
              if (pinned) pins.delete(key);
              else pins.add(key);
              fix(!pinned);
            }}
          >
            {pinned ? '取消固定' : '在本会话固定'}
          </button>
        </section>
      )}
    </>
  );
}
