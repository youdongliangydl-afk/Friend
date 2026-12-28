import type { Message, Task } from '../shared';
import type { ReceiptCard } from './assistant-desk';
import { personalReportMessage } from './personal-delivery-report';
import { personalMatches } from './personal-matter-view';

export type MainHit = { id: string; at: number; text: string };
export type MainIndex = { byMatter: Map<string, MainHit[]>; conversation: MainHit[] };

export function handoffId(t: Pick<Task, 'id'>) { return 'work-handoff-' + t.id; }

/** UI receipts are derived from live tasks. They never enter the model's history,
 * report matching, unread counters, or durable message store. */
export function handoffTimeline(messages: Message[], tasks: Task[]) {
  const cards = new Map<string, Task>();
  const additions: Message[] = [];
  for (const task of tasks) {
    if (!task.handoff || task.takeover || task.status === 'cancelled' || task.projectParticipation) continue;
    const id = handoffId(task);
    cards.set(id, task);
    additions.push({ id, at: task.created, text: task.topic, role: 'assistant' });
  }
  if (!additions.length) return { messages, cards };
  additions.sort((a, b) => a.at - b.at);
  const timeline: Message[] = [];
  let i = 0;
  for (const message of messages) {
    while (i < additions.length && additions[i].at < message.at) timeline.push(additions[i++]);
    timeline.push(message);
  }
  timeline.push(...additions.slice(i));
  return { messages: timeline, cards };
}

/** Search the words already available in Personal. A tool result, a task
 * summary, a model-only instruction and an inaccessible report are not text
 * the user can read in the main conversation. */
export function mainIndex(messages: readonly Message[], reports: ReadonlyMap<string, ReceiptCard[]>,
  restricted: readonly string[] = []): MainIndex {
  const byMatter = new Map<string, MainHit[]>();
  const conversation: MainHit[] = [];
  const blocked = new Set(restricted);
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i];
    if (message.role === 'tool' || message.tool || message.taskOrigin || message.priorWorkspace ||
        message.personalTurn?.kind === 'coordination' || message.running || message.error ||
        message.emptyFailure || message.truncated || !message.text.trim()) continue;
    const cards = reports.get(message.id);
    if (message.personalDelivery && (!cards || cards.length !== message.personalDelivery.items.length)) continue;
    if (cards?.some(c => c.task.takeover || c.task.projectParticipation?.withdrawn ||
        blocked.has(c.task.matterId))) continue;
    const visible = personalReportMessage(message, cards);
    if (message.personalDelivery && !visible.personalDelivery) continue;
    const hit = { id: message.id, at: message.at, text: visible.text };
    conversation.push(hit);
    if (message.role !== 'assistant' || !cards?.length) continue;
    // Never match one project's words under a different matter.
    const keys = new Set(cards.map(c => c.task.matterId));
    if (keys.size !== 1) continue;
    const key = cards[0].task.matterId;
    const matches = byMatter.get(key) ?? [];
    matches.push(hit);
    byMatter.set(key, matches);
  }
  return { byMatter, conversation };
}

export function textHits(index: MainIndex | undefined, term: string) {
  return term.trim() && index ? index.conversation.filter(h => personalMatches(term, h.text)).slice(0, 12) : [];
}

export function excerpt(text: string, query: string, size = 92) {
  const plain = text.replace(/\s+/gu, ' ').trim();
  if (plain.length <= size) return plain;
  const offset = plain.toLocaleLowerCase().indexOf(query.trim().split(/\s+/)[0].toLocaleLowerCase());
  const start = Math.max(0, Math.min(plain.length - size, offset - Math.floor(size / 3)));
  return (start ? '…' : '') + plain.slice(start, start + size) + (start + size < plain.length ? '…' : '');
}

/** Background handoff reviews do not always have a free-form model reply.
 * Only a completed, current review can supply the local result in its place. */
export function handoffResult(task: Task) {
  if (!task.handoff || task.takeover || task.projectParticipation || task.status !== 'done' ||
      task.needsVerification || !task.currentRunId || !task.summary.trim()) return;
  if (task.runs.filter(r => r.status === 'done' && r.id === task.currentRunId &&
      r.sessionId === task.sessionId && r.delegationId === task.delegationId && r.summary === task.summary).length !== 1) return;
  return { id: handoffId(task), at: task.updated, text: task.summary };
}
