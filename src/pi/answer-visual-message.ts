import type { Message, View } from './shared';

/** Use Pi's final receipt where present. Older imports have only transcript boundaries. */
export function completedVisualMessage(message: Message, messages: readonly Message[], status: View['session']['status']) {
  if (message.role !== 'assistant' || message.running || message.error || message.lengthTruncated ||
      message.priorWorkspace || !message.text.trim()) return false;
  if (message.finalAnswer) return true;
  const index = messages.findIndex(item => item.id === message.id);
  if (index < 0) return false;
  for (const next of messages.slice(index + 1)) {
    if (next.role === 'user' || next.backgroundStart !== undefined) return true;
    if (next.role === 'tool' || next.role === 'assistant') return false;
  }
  return status === 'idle';
}
