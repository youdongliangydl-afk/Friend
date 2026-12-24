import { searchableBody } from './message-quote';
import { setImmediate } from 'node:timers/promises';
import type { Message, SearchHit, SearchPage, View } from './shared';

// A search projects the same public Pi branch as the transcript. Never index raw JSONL,
// host instructions, tool payloads, draft contents, attachment bodies or archived branches.
export function matchMessages(query: string, id: string, messages: Message[]): SearchHit | undefined {
  if (!query) return;
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  // Keep one result per conversation. Further hits are navigated in the conversation itself.
  for (let index = messages.length - 1; index >= 0; index--) {
    const m = messages[index];
    if ((m.role !== 'user' && m.role !== 'assistant') || m.running) continue;
    const parts = [searchableBody(m), ...(m.materials ?? []).map((x) => x.name)];
    for (const part of parts) {
      const found = literal.exec(part);
      if (!found) continue;
      const start = Math.max(0, found.index - 32),
        end = found.index + found[0].length + 62;
      const excerpt = (
        (start ? '…' : '') +
        part.slice(start, end).replace(/\s+/gu, ' ') +
        (end < part.length ? '…' : '')
      ).trim();
      return { id, messageId: m.id, excerpt, at: m.at, role: m.role };
    }
  }
}

export async function searchMessages(
  query: string,
  ids: string[],
  read: (id: string) => Pick<View, 'messages' | 'session'>,
): Promise<SearchPage> {
  if (
    typeof query !== 'string' ||
    query.length > 200 ||
    !query.trim() ||
    !Array.isArray(ids) ||
    ids.length > 8 ||
    ids.some((id) => typeof id !== 'string' || !id || id.length > 144)
  )
    throw Error('无效的搜索条件');
  const hits: SearchHit[] = [];
  let skipped = 0;
  for (const id of new Set(ids)) {
    await setImmediate();
    try {
      const view = read(id);
      if (
        view.session.id !== id ||
        (!view.messages.length && view.session.status === 'failed' && view.session.error)
      ) {
        skipped++;
        continue;
      }
      const hit = matchMessages(query.trim(), id, view.messages);
      if (hit) hits.push(hit);
    } catch {
      skipped++;
    }
  }
  return { hits, skipped };
}
