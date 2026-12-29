/** A link locates a session. It never carries a grant or a transcript. */
export const conversationLink = (id: string) => 'friend://conversation/' + id;

export function parseConversationLink(value: string) {
  return /^friend:\/\/conversation\/([A-Za-z0-9_-]{1,180})\/?$/i.exec(value.trim())?.[1];
}

export type ConversationRef = { id: string; version: string };
export type ConversationSource = ConversationRef & { title: string; project: string; updated: number };
export type ConversationLine = { role: 'user' | 'assistant'; text: string };
export const referenceUnavailable = '无权访问、找不到原会话或来源已变化，请移除后重新选择。';
export const referenceLimit = 8;
export const referenceName = (index: number) => '〔会话' + (index + 1) + '〕';

export function referenceQuestion(text: string) {
  return text.replace(/〔会话\d+〕|@〔[^〔〕\r\n]{1,170}〕|【语音转写】/gu, '')
    .replace(/friend:\/\/conversation\/[a-z0-9_-]+\/?/giu, '').trim();
}
export function requireReferenceQuestion(text: string) {
  if (!/[\p{L}\p{N}]/u.test(referenceQuestion(text)))
    throw Error('引用只提供资料。请再写下想问的问题或希望我做的事。');
}
