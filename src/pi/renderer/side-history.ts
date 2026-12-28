import type { Session, View } from '../shared';

/** Only fold the exact prefix copied into this branch. A stale anchor must
 * never hide newer replies or change the command/composer's full view. */
export function sideHistory(view: View, sessions: readonly Session[], parent?: View) {
  const { session, messages } = view;
  if (session.kind !== 'chat' || session.isChild || !session.parentId ||
    session.archived || session.managed || session.taskId || session.projectDiagnosis) return;
  // Use the Work-visible snapshot only. A parent might now be managed or private.
  const source = sessions.find(s => s.id === session.parentId && s.kind === 'chat' &&
    !s.managed && !s.taskId && !s.privateAssignmentHistory && !s.projectDiagnosis);
  let end = -1;
  if (session.sideHistoryEnd) {
    end = messages.findLastIndex(m => (m.entryId ?? m.id) === session.sideHistoryEnd);
  } else if (source && parent && parent.session.id === source.id) {
    // Old side tabs have no saved boundary. Only fold an identical prefix of
    // the already-visible parent, never a turn inferred from a title or date.
    for (const [index, message] of messages.entries()) {
      const original = parent.messages[index];
      if (!original || original.id !== message.id || original.entryId !== message.entryId ||
          original.role !== message.role || original.text !== message.text || message.running) break;
      end = index;
    }
  }
  if (end < 0) return;
  const recent = messages.slice(end + 1);
  return {
    title: source?.title,
    recent,
    empty: recent.length === 0 && session.status === 'idle' && !view.delta && !view.pending.length &&
      !view.queue.length && !view.unresolved?.length && !view.submission && !session.error &&
      !session.quota && !view.compaction && !view.widgetPreview,
  };
}
