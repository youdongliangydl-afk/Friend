import { useEffect, useState } from 'react';
import { safeReadTargetPath, type Session } from '../shared';
import { addPageArea, matchesArea, withPageAreas, type DraftArea, type PageAreaReference } from './page-area-reference';
import { ordinaryWorkDisplay } from './work-preview-model';

type Owner = Pick<Session, 'id' | 'workspace'>;
export type CodeReference = Readonly<{
  id: string;
  owner: string;
  workspace: string;
  path: string;
  revision: string;
  first: number;
  last: number;
  text: string;
}>;

export function codePath(path: string) {
  return safeReadTargetPath(path) && !path.includes('\\') && path.split('/').every(part => part && part !== '.');
}

// Range offsets and JS string indexes both count UTF-16 code units. A line
// separator belongs to the preceding line, including when selected in full.
export function codeSlice(source: string, start: number, end: number) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) return;
  const text = source.slice(start, end);
  if (!text.trim()) return;
  let first = 1, last = 1;
  const breaks = /\r\n?|\n/g;
  while (breaks.exec(source) && breaks.lastIndex < end) {
    if (breaks.lastIndex <= start) first++;
    last++;
  }
  return { text, first, last };
}

export function referenceLines(ref: CodeReference) {
  return ref.first === ref.last ? String(ref.first) : ref.first + '–' + ref.last;
}

export type WorkReference = CodeReference | DraftArea;
export function isArea(item: WorkReference): item is DraftArea {
  return 'sessionId' in item;
}

function matches(owner: Owner, item: WorkReference) {
  if (isArea(item)) return matchesArea(owner, item);
  return item.owner === owner.id && item.workspace === owner.workspace && !!item.revision && codePath(item.path);
}

// Only explicit sends serialize the frozen selection. A fence longer than
// any embedded run keeps source containing Markdown fences inside the quote.
export function withCodeReferences(owner: Owner, message: string, items: readonly CodeReference[]) {
  if (!items.length) return message;
  const parts = message ? [message] : [];
  for (const item of items) {
    if (!matches(owner, item)) throw Error('会话或项目已切换，请重新引用代码。');
    let length = 3;
    for (const run of item.text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
    const fence = '`'.repeat(length);
    parts.push('引用代码 ' + item.path + ':' + referenceLines(item) + '\n' + fence + '\n' + item.text + '\n' + fence);
  }
  const result = parts.join('\n\n');
  if (result.length > 180_000) throw Error('消息过长，请缩短正文或引用片段。');
  return result;
}

export function withWorkReferences(owner: Owner, message: string, items: readonly WorkReference[]) {
  const code = withCodeReferences(owner, message, items.filter((item): item is CodeReference => !isArea(item)));
  const areas = items.filter(isArea);
  return areas.length ? withPageAreas(owner, code, areas) : code;
}

const empty: WorkReference[] = [];
export type CodeDraft = {
  items: readonly WorkReference[];
  add: (item: CodeReference) => void;
  addArea: (item: PageAreaReference, draft: string) => string;
  remove: (items: readonly WorkReference[]) => void;
};

// Keep source out of autosaved plaintext and localStorage. Switching chats
// parks the selection. A workspace change invalidates the old binding.
export function useCodeDraft(owner: Session | undefined, sessions?: Session[]): CodeDraft | undefined {
  const [byId, setById] = useState(() => new Map<string, WorkReference[]>());
  useEffect(() => {
    if (!sessions) return;
    setById(previous => {
      if (!previous.size) return previous;
      const next = new Map(previous);
      for (const [id, items] of previous) {
        const current = sessions.find(s => s.id === id);
        if (!current || !ordinaryWorkDisplay(current) || !matches(current, items[0])) next.delete(id);
      }
      return next.size === previous.size ? previous : next;
    });
  }, [sessions]);
  if (!owner || !ordinaryWorkDisplay(owner)) return;
  const parked = byId.get(owner.id);
  const items = parked && matches(owner, parked[0]) ? parked : empty;
  return {
    items,
    add(item) {
      withWorkReferences(owner, '', [...items, item]);
      setById(current => {
        const previous = current.get(owner.id);
        const before = previous && matches(owner, previous[0]) ? previous : empty;
        return new Map(current).set(owner.id, [...before, item]);
      });
    },
    addArea(area, draft) {
      const previous = items.find(item => item.id === area.id);
      const { item, text } = addPageArea(owner, draft, area, previous && isArea(previous) ? previous : undefined);
      const replace = (before: WorkReference[]) => previous
        ? before.map(ref => ref === previous ? item : ref) : [...before, item];
      withWorkReferences(owner, text, replace(items));
      setById(current => {
        const parked = current.get(owner.id);
        const before = parked && matches(owner, parked[0]) ? parked : empty;
        return new Map(current).set(owner.id, replace(before));
      });
      return text;
    },
    remove(sent) {
      setById(current => {
        const previous = current.get(owner.id);
        if (!previous) return current;
        // A second selection made while the IPC call is pending stays in the draft.
        const kept = previous.filter(item => !sent.includes(item));
        if (kept.length === previous.length) return current;
        const next = new Map(current);
        if (kept.length) next.set(owner.id, kept);
        else next.delete(owner.id);
        return next;
      });
    },
  };
}
