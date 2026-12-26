import type { Message } from '../shared';
import { isWaitOwner, type WaitView } from './work-wait';

/** Only main can attest the delivery. Match its two entries against this exact visible branch.
 * Tool names, provider call IDs and reply text alone cannot establish that a wait was recovered. */
export function recoveredWaitSteps(view: WaitView): ReadonlySet<Message> | undefined {
  const proofs = view.waitStatus?.flatMap((wait) =>
    wait.recovered
      ? [{ wait, cancelledEntry: wait.recovered.cancelledEntry, replyEntry: wait.recovered.replyEntry }]
      : [],
  );
  if (!proofs?.length || !isWaitOwner(view.session)) return;
  const claims = new Map<string, number>();
  for (const { cancelledEntry, replyEntry } of proofs) {
    for (const id of [cancelledEntry, replyEntry]) {
      if (id) claims.set(id, (claims.get(id) ?? 0) + 1);
    }
  }
  const entries = new Map<string, { message: Message; index: number; turn: number } | null>();
  let turn = 0;
  for (const [index, message] of view.messages.entries()) {
    if (message.role === 'user') turn++;
    const id = message.entryId;
    if (!id || claims.get(id) !== 1) continue;
    entries.set(id, entries.has(id) ? null : { message, index, turn });
  }
  const resolved = new Set<Message>();
  for (const { wait, cancelledEntry, replyEntry } of proofs) {
    const { policy, authorized, state, summaryIncomplete } = wait;
    if (authorized !== true || state !== 'received' || policy === 'spawn' || summaryIncomplete) continue;
    const from = entries.get(cancelledEntry);
    const to = entries.get(replyEntry);
    if (!from || !to || !from.turn || from.turn !== to.turn || from.index >= to.index) continue;
    const tool = from.message;
    const reply = to.message;
    if (
      tool.role !== 'tool' ||
      tool.tool !== (policy === 'single' ? 'wait_agent' : 'list_agents') ||
      tool.priorWorkspace ||
      tool.running ||
      !tool.error ||
      tool.text !== '操作已取消' ||
      (tool.outcome !== undefined && tool.outcome !== 'cancelled')
    )
      continue;
    if (
      reply.role !== 'assistant' ||
      !Number.isFinite(reply.backgroundStart) ||
      reply.finalAnswer !== true ||
      reply.priorWorkspace ||
      reply.running ||
      reply.error ||
      reply.emptyFailure ||
      reply.lengthTruncated ||
      !reply.text.trim()
    )
      continue;
    resolved.add(tool);
  }
  return resolved.size ? resolved : undefined;
}

/** Only an already delivered ANY result can make an unfinished peer optional.
 * Keep the failed tool row, child session and all unrelated action items. */
export function optionalWaitPeers(
  view: WaitView,
  messages: readonly Message[],
  recovered?: ReadonlySet<Message>,
): ReadonlySet<string> | undefined {
  if (!recovered?.size) return;
  const completed = new Set(messages.filter(m => recovered.has(m)).map(m => m.entryId));
  const optional = new Set<string>();
  for (const w of view.waitStatus ?? []) {
    if (w.policy !== 'any' || !w.recovered || !completed.has(w.recovered.cancelledEntry) ||
        w.targets.filter(t => t.state === 'received').length !== 1) continue;
    for (const t of w.targets) {
      if (t.state === 'interrupted' && !t.readable && t.request) optional.add(t.child);
    }
  }
  return optional.size ? optional : undefined;
}
