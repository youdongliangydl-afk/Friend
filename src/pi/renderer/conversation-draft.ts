import {
  type ConversationSource, type ConversationRef, referenceLimit, referenceName,
  referenceUnavailable, requireReferenceQuestion,
} from '../conversation-reference';

type Selection = { source: ConversationSource; origin: 'link' | 'mention' };
export type DraftReference = { tag: string; start: number; end: number; selected?: Selection };
// Only explicit UI choices bind a tag to a session. Autosave stores the label alone.
// A plain paste, an exported message or a restart can never silently grant a read.
const drafts = new Map<string, Map<string, Selection>>();
const tags = /@〔[^〔〕\r\n]{1,170}〕/gu;

export function conversationTags(owner: string, text: string): DraftReference[] {
  const slots = drafts.get(owner);
  return Array.from(text.matchAll(tags), match => ({
    tag: match[0], start: match.index, end: match.index + match[0].length, selected: slots?.get(match[0]),
  }));
}

export function retainConversationTags(owner: string, text: string) {
  const slots = drafts.get(owner);
  if (!slots) return;
  for (const key of slots.keys()) if (!text.includes(key)) slots.delete(key);
  if (!slots.size) drafts.delete(owner);
}

export function pruneConversationDrafts(ids: Set<string>) {
  for (const id of drafts.keys()) if (!ids.has(id)) drafts.delete(id);
}

export function insertConversation(owner: string, text: string, start: number, end: number, selection: Selection, inline = false) {
  const without = text.slice(0, start) + text.slice(end);
  const rows = conversationTags(owner, without);
  if (rows.some(item => item.selected?.source.id === selection.source.id)) throw Error('这条会话已在草稿中。');
  if (rows.length >= referenceLimit) throw Error('每条消息最多引用 ' + referenceLimit + ' 个完整会话。');
  const name = selection.source.title.replace(/[〔〕\s]+/gu, ' ').trim() || '未命名会话';
  let tag = '@〔' + name + '〕';
  for (let n = 2; without.includes(tag); n++) tag = '@〔' + name + ' · ' + n + '〕';
  const inserted = inline ? tag : tag + ' ';
  const value = text.slice(0, start) + inserted + text.slice(end);
  if (value.length > 180_000) throw Error('草稿过长，请先缩短文字。');
  const slots = drafts.get(owner) ?? new Map<string, Selection>();
  slots.set(tag, selection);
  drafts.set(owner, slots);
  return { value, position: start + inserted.length, title: tag.slice(2, -1) };
}

export function conversationSubmission(owner: string, draft: string) {
  const conversationRefs: ConversationRef[] = [];
  const text = draft.replace(tags, tag => {
    const selected = drafts.get(owner)?.get(tag);
    if (!selected) throw Error(referenceUnavailable);
    const { id, version } = selected.source;
    const existing = conversationRefs.findIndex(item => item.id === id);
    if (existing >= 0) return referenceName(existing);
    conversationRefs.push({ id, version });
    return referenceName(conversationRefs.length - 1);
  });
  if (!conversationRefs.length) return { text };
  requireReferenceQuestion(text);
  return { text, conversationRefs };
}
