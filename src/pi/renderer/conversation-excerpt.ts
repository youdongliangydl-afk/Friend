import type { Message, Session } from '../shared';

const MAX_CHOICES = 6;
const MAX_ANSWERS = 20;
const TITLE_LIMIT = 80;
const BODY_LIMIT = 3000;
const TITLE_PREFIX = '引用对话：';
const TITLE_SUFFIX = '（仅作资料）';

/** A standalone, idle chat conversation whose completed answers can be quoted. */
export function canQuoteChat(session: Session): boolean {
  return (
    session.kind === 'chat' &&
    !session.archived &&
    !session.managed &&
    !session.isChild &&
    !session.parentId &&
    !session.taskId &&
    !session.takeover &&
    session.status === 'idle'
  );
}

/** Quotable source conversations for the current one: same workspace, or both temporary. */
export function conversationChoices(current: Session, sessions: Session[], query: string): Session[] {
  if (!canQuoteChat(current)) return [];
  const needle = query.trim().toLowerCase();
  return sessions
    .filter(
      (s) =>
        s.id !== current.id &&
        canQuoteChat(s) &&
        !!s.lastReplyId &&
        (s.workspace === current.workspace || (!!s.temporary && !!current.temporary)) &&
        (!needle || s.title.toLowerCase().includes(needle)),
    )
    .sort((a, b) => b.updated - a.updated)
    .slice(0, MAX_CHOICES);
}

/** Completed, non-error assistant answers with text, newest first. */
export function answerChoices(messages: Message[]): Message[] {
  return messages
    .map((message, index) => ({ message, index }))
    .filter(
      ({ message }) =>
        message.role === 'assistant' &&
        message.finalAnswer === true &&
        !message.running &&
        !message.error &&
        message.text.trim().length > 0,
    )
    .sort((a, b) => b.message.at - a.message.at || b.index - a.index)
    .slice(0, MAX_ANSWERS)
    .map(({ message }) => message);
}

/** Plain-text markdown draft quoting one answer, safe to preview and edit. */
export function excerptDraft(title: string, text: string): string {
  const cleanTitle = title.replace(/\s+/g, ' ').trim() || '未命名对话';
  const budget = TITLE_LIMIT - Array.from(TITLE_PREFIX + TITLE_SUFFIX).length;
  const titleChars = Array.from(cleanTitle);
  const boundedTitle =
    titleChars.length > budget ? titleChars.slice(0, budget - 1).join('') + '…' : cleanTitle;
  const heading = TITLE_PREFIX + boundedTitle + TITLE_SUFFIX;

  const normalized = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  const bodyChars = Array.from(normalized);
  const clipped = bodyChars.length > BODY_LIMIT;
  const body = clipped ? bodyChars.slice(0, BODY_LIMIT).join('') : normalized;
  const quoted = body
    .split('\n')
    .map((line) => (line ? '> ' + line : '>'))
    .join('\n');

  const draft = body ? `> ${heading}\n>\n${quoted}` : `> ${heading}`;
  return clipped
    ? `${draft}\n\n（引文超过 ${BODY_LIMIT} Unicode 字符，已截断，仅保留前 ${BODY_LIMIT} 字符。）`
    : draft;
}
