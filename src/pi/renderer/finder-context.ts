import type { Message } from '../shared';
import { toolFailed } from './progress';
import { isTurnQuestion } from './turn-preview';

export type ChatFilter = 'all' | 'user' | 'assistant' | 'tool' | 'toolError' | 'marked';

export type MatchContext = {
  role: Message['role'];
  failed?: boolean;
  turn?: { id: string; number: number };
};

export function conversationContexts(messages: readonly Message[]) {
  const result = new Map<string, MatchContext>();
  let turn: MatchContext['turn'];
  let number = 0;
  for (const message of messages) {
    if (message.backgroundStart !== undefined || message.role === 'user') turn = undefined;
    if (isTurnQuestion(message)) turn = { id: message.id, number: ++number };
    result.set(message.id, {
      role: message.role,
      ...(message.role === 'tool' && (message.error === true || toolFailed(message)) && { failed: true }),
      turn,
    });
  }
  result.set('streaming', { role: 'assistant', turn });
  return result;
}

export function includesContext(
  filter: ChatFilter,
  context: MatchContext | undefined,
  marks: ReadonlySet<string>,
) {
  if (filter === 'all') return true;
  if (filter === 'marked') return !!context?.turn && marks.has(context.turn.id);
  if (filter === 'toolError') return context?.role === 'tool' && context.failed === true;
  return context?.role === filter;
}

export function listsMessages(filter: ChatFilter) {
  return filter === 'marked' || filter === 'tool' || filter === 'toolError';
}

export function matchSnippet(text: string, start: number, length: number) {
  const before = text.slice(Math.max(0, start - 28), start).replace(/^[\uDC00-\uDFFF]/u, '');
  const after = text.slice(start + length, start + length + 50).replace(/[\uD800-\uDBFF]$/u, '');
  return {
    before: (start > 28 ? '…' : '') + before,
    match: text.slice(start, start + length),
    after: after + (start + length + 50 < text.length ? '…' : ''),
  };
}
