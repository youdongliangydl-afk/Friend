import type { QueueItem, View } from '../shared';

// Older sessions stored a sentence that promised recovery even for a cleared queue.
// Leave real interruption reasons (including unknown side effects) visible.
export function stoppedChat(view: View) {
  const { session } = view;
  return session.status === 'interrupted' && session.kind === 'chat' &&
    !session.quota && !session.archived && !session.isChild && !session.taskId &&
    !session.takeover && !session.managed && !session.privateAssignmentHistory &&
    !session.projectDiagnosis && !view.unresolved?.length && !view.hidePersonalActivity &&
    (session.error === '已停止。' || session.error === '启动已停止' ||
      session.error === '已停止，本次未执行的消息可以取回。');
}

export function stoppedCount(queue: QueueItem[]) {
  const unsent = queue.filter(item => item.unconsumed === true && item.status === 'uncertain').length;
  const unknown = queue.length - unsent;
  if (!queue.length) return '没有待发消息';
  return [unsent && unsent + ' 条消息未发出', unknown && unknown + ' 条消息待核对'].filter(Boolean).join(' · ');
}
