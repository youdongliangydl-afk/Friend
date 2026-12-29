import { Icon } from '../../renderer/Icons';
import type { PersonalDecision } from '../personal-board-contract';
import type { Message } from '../shared';
import type { MatterGroup, ReceiptCard } from './assistant-desk';
import { matterName, matterProgress, matterReports } from './personal-matter-view';

export const statusAnchor = (key: string) => 'matter-status-' + key;

type Card = {
  group: MatterGroup;
  status: ReturnType<typeof matterProgress>;
  asks: PersonalDecision[];
};

/** One display-only slot per open assignment. No progress messages are sent to the
 * model or saved in the transcript. Completed assignments use the original report. */
export function matterTimeline(messages: Message[], groups: MatterGroup[], reports: ReadonlyMap<string, ReceiptCard[]>,
  reportTimes: ReadonlyMap<string, number>, decisions: readonly PersonalDecision[], unavailable: readonly string[] = []) {
  const cards = new Map<string, Card>();
  const versions = matterReports(groups, reports, reportTimes);
  const additions: Message[] = [];
  const existing = new Set(messages.map(m => m.id));
  for (const group of groups) {
    const id = statusAnchor(group.key);
    if (existing.has(id) || !group.tasks.length || unavailable.includes(group.id) ||
      group.tasks.some(task => task.handoff || task.takeover || task.projectParticipation?.withdrawn)) continue;
    const asks = decisions.filter(d => !!d.matterId && 'matter:' + d.matterId === group.key);
    const history = versions.get(group.key) ?? [];
    const latest = history.find(v => !v.archived);
    const status = matterProgress(group, asks, latest ?? history[0]);
    if (!asks.length && (['已完成', '已取消', '已停止'].includes(status.label) ||
      (latest && group.tasks.every(task => ['done', 'failed', 'stopped', 'cancelled', 'missed'].includes(task.status))))) continue;
    const at = Math.min(...group.tasks.map(task => task.created));
    if (!Number.isFinite(at)) continue;
    cards.set(id, { group, status, asks });
    additions.push({ id, at, role: 'assistant', text: matterName(group) });
  }
  if (!additions.length) return { messages, cards };
  additions.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const timeline: Message[] = [];
  let index = 0;
  for (const message of messages) {
    while (index < additions.length && additions[index].at < message.at) timeline.push(additions[index++]);
    timeline.push(message);
  }
  return { messages: timeline.concat(additions.slice(index)), cards };
}

export function PersonalMatterStatus({ card, onOpen, onQuote }: {
  card: Card;
  onOpen: (key: string) => void;
  onQuote: (key: string) => void;
}) {
  const { group, status, asks } = card;
  const id = statusAnchor(group.key);
  const missing = asks.some(d => d.kind === 'missing' && d.state === 'pending');
  const completed = group.tasks.filter(task => task.status === 'done' && !task.needsVerification).length;
  return <article id={'msg-' + id} data-message-id={id} className="personal-matter-status">
    <header><strong>{matterName(group)}</strong><span className="pa-matter__status" data-status={status.label}>{status.label}</span></header>
    {group.tasks.length > 1 && <small>已完成 {completed} / {group.tasks.length} 项分工</small>}
    <p>{status.text}</p>
    <footer><small>已同步到「我的事项」</small>
      {missing && <button type="button" onClick={() => onQuote(group.key)}>现在补充</button>}
      <button type="button" onClick={() => onOpen(group.key)}>查看事项<Icon name="forward" size={14} /></button>
    </footer>
  </article>;
}
