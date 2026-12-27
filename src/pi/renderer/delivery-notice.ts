import type { View } from '../shared';
import type { ReceiptCard } from './assistant-desk';
import { personalReportMessage, readablePersonalFailure } from './personal-delivery-report';

/** A terminal Personal error belongs next to the relevant answer. Keep a
 * standalone status if no explanatory text exists. Quota has its own actions. */
export function hidePersonalFailureStatus(view: View) {
  const { session } = view;
  if (session.kind !== 'assistant' || session.status !== 'failed' || session.quota) return false;
  const last = view.messages.at(-1);
  return !!session.error?.trim() || (last?.role === 'assistant' && !!last.error);
}

export function conversationNotice(
  view: View,
  personalMainChat: boolean,
  reports?: ReadonlyMap<string, readonly ReceiptCard[]>,
): string | undefined {
  const { session } = view;
  const error = session.error;
  const terminal = session.status === 'failed' || session.status === 'interrupted';
  if (!error?.trim() || session.quota || (view.hidePersonalActivity && !(personalMainChat && terminal))) return;
  const newest = view.messages.at(-1);
  const personal = personalMainChat && session.kind === 'assistant';
  if (session.status === 'failed' && newest?.role === 'assistant' && newest.error) {
    // An empty transport failure is already explained by its own error bubble.
    // A partial answer can be accompanied by a different, actionable notice.
    if (!personal || error.trim() === newest.text.trim() ||
        (newest.emptyFailure && readablePersonalFailure(error) === readablePersonalFailure(newest.text, newest.httpStatus))) return;
  }
  if (!personal) return error;

  // Compare only the final visible, authorised report. An earlier failure,
  // another user turn, or a newer run must not silence a distinct warning.
  const report = newest?.personalDelivery;
  if (session.status === 'failed' && newest?.role === 'assistant' && report?.id === newest.id &&
      !newest.priorWorkspace && !newest.running) {
    const cards = reports?.get(newest.id);
    if (personalReportMessage(newest, cards).personalDelivery && report.items.some(item =>
      item.status === 'failed' && item.failureEvidence === 'system' && item.summary.trim() === error.trim() &&
      cards?.some(card => card.task.id === item.taskId && card.runId === item.runId &&
        (!card.task.currentRunId || card.task.currentRunId === item.runId)))) return;
  }
  return readablePersonalFailure(error);
}
