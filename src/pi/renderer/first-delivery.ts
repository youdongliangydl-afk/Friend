import type { Message } from '../shared';
import type { ReceiptCard } from './assistant-desk';

// A chat reply, a prepared suggestion and a local draft are not accepted work.
// Use only the host report joined with the current owner's visible run receipts.
export function firstConfirmedDelivery(messages: readonly Message[], reports: ReadonlyMap<string, ReceiptCard[]>) {
  return messages.find(message => {
    const report = message.personalDelivery;
    if (message.role !== 'assistant' || message.running || message.error || message.priorWorkspace ||
        !report || report.id !== message.id || !report.items.length || report.unstarted?.length ||
        (report.verification && report.verification.state !== 'verified')) return false;
    const cards = reports.get(message.id);
    return cards?.length === report.items.length && cards.every((card, index) => {
      const item = report.items[index];
      return card.status === 'done' && item.status !== 'failed' &&
        card.task.id === item.taskId && card.runId === item.runId &&
        card.files.length === item.files.length && card.files.every(file => file.snapshotAvailable === true) &&
        (!card.verification || card.verification.state === 'verified');
    });
  })?.id;
}
