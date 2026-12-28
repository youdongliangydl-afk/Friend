import type { ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { GOAL_STALL_ROUNDS, type SessionGoal, type View } from '../shared';
import './goal-stall.css';

export function stalled(goal?: SessionGoal) {
  return goal?.status === 'paused' && (goal.unchanged ?? 0) >= GOAL_STALL_ROUNDS;
}

/** Only fold adjacent, identical final answers in the current stalled attempt.
 * A tool, correction, error, or background turn always starts a new group. */
export function repeatedReplies({ session, messages, delta }: View) {
  const goal = session.goal;
  if (!goal || !stalled(goal) || session.kind !== 'chat' || session.workMode !== 'goal' ||
      session.managed || session.isChild || session.taskId || session.takeover || delta) return 0;
  const last = messages.at(-1);
  if (!last?.text.trim()) return 0;
  let count = 0;
  const bound = Math.min(goal.attempts + 1, goal.unchanged ?? 0, messages.length);
  while (count < bound) {
    const item = messages[messages.length - 1 - count];
    if (item.role !== 'assistant' || !item.finalAnswer || item.error || item.running || item.priorWorkspace ||
        item.backgroundStart !== undefined || item.agentName !== last.agentName || item.text !== last.text ||
        item.file || item.sources?.length || item.materials?.length || item.widget || item.personalDelivery) break;
    count++;
  }
  return count > 1 ? count : 0;
}

/** The final timeline element is the turn's file summary. Preserve it and the
 * original message elements so that find, quote and feedback can still reach them. */
export function foldReplies(view: View, items: ReactNode[]) {
  const count = repeatedReplies(view);
  if (!count || count >= items.length) return items;
  const copies = items.splice(items.length - count, count - 1);
  items.splice(items.length - 1, 0,
    <details className="goal-copies" key={view.session.goal?.version}>
      <summary>
        <Icon name="context" size={15} />
        {count} 轮回复相同
        <span>展开全部原文</span><span>收起原文</span>
      </summary>
      {copies}
    </details>,
  );
  return items;
}
