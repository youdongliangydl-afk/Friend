import type { Message, MessageQuote } from './shared';

export function searchableBody(message: Message) {
  if (message.role === 'user') return message.text;
  return message.text
    .split(/^```[^\n]*$/m)
    .map((block, index) =>
      index % 2
        ? block
        : block
            .replace(/!?\[([^\[\]\n]*)\]\([^()\n]*\)/g, '$1')
            .replace(/\*\*([^*\n]+)\*\*/g, '$1')
            .replace(/`([^`\n]+)`/g, '$1')
            .replace(/^#{1,6}[ \t]+/gm, ''),
    )
    .join('\n');
}

const maxQuote = 12000;
const spaces = (s: string) => s.replace(/\s+/gu, ' ').trim();

export function isQuote(value: unknown): value is MessageQuote {
  const x = value as Partial<MessageQuote> | null;
  return (
    !!x &&
    typeof x.id === 'string' &&
    !!x.id &&
    x.id.length <= 180 &&
    (x.role === 'user' || x.role === 'assistant') &&
    typeof x.text === 'string' &&
    !!x.text.trim() &&
    x.text.length <= maxQuote &&
    (x.clipped === undefined || x.clipped === true)
  );
}
export function quoteMessage(message: Message, selection?: string): MessageQuote {
  const role = message.role;
  const text = (selection ?? message.text).trim();
  if (!text || role === 'tool' || message.running) throw Error('请选择一段完整的消息文字。');
  let part = text.slice(0, maxQuote);
  if (/[\uD800-\uDBFF]$/.test(part)) part = part.slice(0, -1);
  return { id: message.id, role, text: part, ...(part.length < text.length && { clipped: true }) };
}
export function resolveQuote(candidate: MessageQuote, messages: Message[]): MessageQuote {
  if (!isQuote(candidate)) throw Error('引用内容无效，请移除后重新引用。');
  const m = messages.find((m) => m.id === candidate.id);
  if (
    !m ||
    m.running ||
    m.role !== candidate.role ||
    !(
      m.text.includes(candidate.text) ||
      spaces(searchableBody({ ...m, role: 'assistant' })).includes(spaces(candidate.text))
    )
  )
    throw Error('找不到原消息或内容已变化，请移除后重新引用。');
  return {
    id: m.id,
    role: candidate.role,
    text: candidate.text,
    ...(candidate.clipped && { clipped: true }),
  };
}

// Persist the explicit reference next to the Pi message. A typed blockquote must remain plain text.
export function quoteSuffix(ref: MessageQuote) {
  return (
    '\n\n[引用' +
    (ref.role === 'assistant' ? '助手' : '用户') +
    '消息，仅作上下文' +
    (ref.clipped ? '，已截取' : '') +
    ']\n> ' +
    ref.text.split('\n').join('\n> ') +
    '\n[引用结束]'
  );
}
export function quotedBody(text: string, ref?: MessageQuote) {
  return ref ? text + quoteSuffix(ref) : text;
}
export function readQuote(message: unknown, text: string) {
  const ref = (message as { forestReplyTo?: unknown }).forestReplyTo;
  if (isQuote(ref)) {
    const suffix = quoteSuffix(ref);
    if (text.endsWith(suffix)) return { text: text.slice(0, -suffix.length), replyTo: ref };
  }
  return { text };
}
