import type { CardSnapshot } from './card-model';

type Binding = { saved: CardSnapshot; accepted?: string };
type SessionLinks = {
  slots: Binding[];
  live: Map<string, CardSnapshot | undefined>;
};

// Only bind data the user actually inserted. The durable draft remains complete plain
// text, so history, recovery and export do not depend on an in-memory object or token.
const drafts = new Map<string, SessionLinks>();
const listeners = new Set<() => void>();
let version = 0;
export const cardVersion = () => version;
export function watchCards(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify() {
  version++;
  for (const listener of listeners) listener();
}
const owner = (source: string) => source.slice(0, source.indexOf(':'));
export function pruneCardLinks(ids: ReadonlySet<string>) {
  for (const id of drafts.keys()) if (!ids.has(id)) drafts.delete(id);
}

export function attachCard(snapshot: CardSnapshot, append: (text: string) => void) {
  const id = owner(snapshot.source);
  let links = drafts.get(id);
  if (!links) {
    links = { slots: [], live: new Map() };
    drafts.set(id, links);
  }
  links.slots.push({ saved: snapshot });
  if (snapshot.amount) links.live.set(snapshot.source, snapshot);
  append(snapshot.request + '\n' + snapshot.detail);
  notify();
}

export function publishCalculation(source: string, snapshot?: CardSnapshot) {
  const links = drafts.get(owner(source));
  if (!links?.live.has(source) || links.live.get(source)?.detail === snapshot?.detail) return;
  links.live.set(source, snapshot);
  for (const slot of links.slots) if (slot.saved.source === source) slot.accepted = undefined;
  notify();
}

export function linkedDraft(id: string, text: string) {
  const links = drafts.get(id);
  let body = text;
  // Resolve appended blocks from the end. Even identical receipts from two cards
  // have separate owners, and a matching line in pre-existing prose stays intact.
  const entries = [...(links?.slots ?? [])].reverse().flatMap(slot => {
    const { saved } = slot;
    const start = body.lastIndexOf(saved.detail);
    if (start < 0 || (start && body[start - 1] !== '\n')) return [];
    const end = start + saved.detail.length;
    if (end < body.length && body[end] !== '\n') return [];
    const before = body.slice(0, start);
    const after = body.slice(end);
    body = before ? before.replace(/\n$/, '') + after : after.replace(/^\n/, '');
    const current = links!.live.get(saved.source);
    const mismatch = !!saved.amount && current?.detail !== saved.detail && slot.accepted !== (current?.detail ?? '');
    return [{ saved, slot, current, mismatch }];
  }).reverse();

  // User text never participates in value replacement. Every card contributes its
  // complete saved block once, including a visible source and any changed values.
  const write = (prose: string) => [prose, ...entries.map(e => e.saved.detail)].filter(Boolean).join('\n');
  return {
    entries, body, write,
    blocked: entries.some(entry => entry.mismatch),
    change(index: number, choice: 'keep' | 'update' | 'remove') {
      const entry = entries[index];
      if (!entry || !links) return text;
      if (choice === 'keep') {
        entry.slot.accepted = entry.current?.detail ?? '';
        notify();
        return text;
      }
      if (choice === 'update' && !entry.current) return text;
      const next = [body, ...entries.map((e, i) => i === index ? entry.current?.detail : e.saved.detail)
        .filter((_, i) => choice !== 'remove' || i !== index)].filter(Boolean).join('\n');
      if (next.length > 180000) throw Error('草稿过长，请先缩短文字。');
      if (choice === 'remove') links.slots = links.slots.filter(slot => slot !== entry.slot);
      else {
        entry.slot.saved = entry.current!;
        entry.slot.accepted = undefined;
      }
      notify();
      return next;
    },
  };
}

// Drop detached blocks after an edit or send. Never evict another session's draft.
export function retainLinks(id: string, slots: readonly Binding[]) {
  const links = drafts.get(id);
  if (!links) return;
  links.slots = links.slots.filter(slot => slots.includes(slot));
  for (const source of links.live.keys())
    if (!links.slots.some(slot => slot.saved.source === source)) links.live.delete(source);
  if (!links.slots.length) drafts.delete(id);
}
