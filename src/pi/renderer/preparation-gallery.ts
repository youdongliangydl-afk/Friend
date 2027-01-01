import { useEffect, useMemo, useState } from 'react';
import type { CompanionRun, CompanionView, Preparation } from '../companion-contract';
import type { PersonalDecision } from '../personal-board-contract';
import type { PersonalContinuityView } from '../personal-continuity-contract';
import { errorText } from './personal-bridge';
import { reviewableDrafts } from './personal-watch';

export const day = 86_400_000;

// Keep the same illustration in the gallery, preview, receipt and retained item.
export function coverFor(id: string) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return ['lake', 'notes', 'arch', 'clock', 'letter', 'lighthouse'][hash % 6];
}

export function visiblePreparations(items: readonly Preparation[], now: number) {
  return items.filter(item => item.state === 'ready' && !item.goalId && !item.watchId && item.expires > now)
    .sort((a, b) => b.published - a.published);
}

export function confirmationCount(decisions: readonly PersonalDecision[], continuity: readonly PersonalContinuityView[],
  unavailable: readonly string[], now: number) {
  const blocked = new Set(unavailable);
  const asks = decisions.filter(d => d.state === 'pending' && !d.updated && d.compare?.state !== 'uncertain' &&
    (!d.matterId || !blocked.has(d.matterId)) && d.kind !== 'missing' && d.chatReply !== 'files' &&
    !(d.chatReply === 'answer' && !d.choices.length));
  const proposals = continuity.filter(p => p.status === 'proposed' && p.expiresAt > now && !blocked.has(p.matterId));
  return new Set(asks.map(d => d.id)).size + new Set(proposals.map(p => p.id)).size;
}

type Seen = Record<string, number>;
function readSeen(key: string): Seen {
  if (typeof window === 'undefined') return {};
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* The gallery remains usable without persistent browser storage. */ }
  return {};
}

export function unreadPreparations(ready: readonly Preparation[], seen: Seen) {
  return new Set(ready.filter(item => seen[item.id] !== item.version).map(item => item.id));
}

type Ignored = { owner: string; id: string; version: number; until: number; committing?: true };
export function usePreparationGallery(view: CompanionView | undefined, run: CompanionRun,
  continuity?: readonly PersonalContinuityView[]) {
  const key = 'friend:prepared-seen:' + view?.owner;
  const stored = useMemo(() => readSeen(key), [key]);
  const [session, setSession] = useState<{ key: string; seen: Seen }>();
  const seen = session?.key === key ? session.seen : stored;
  const [ignored, setIgnored] = useState<Ignored>();
  const [issue, setIssue] = useState<{ key: string; text: string; watchId?: string }>();
  const [, refresh] = useState(0);
  const now = Date.now();
  const ready = visiblePreparations(view?.preparations ?? [], now);
  // Watch drafts share read marks and the undo timer but never appear as
  // recommendations or contribute to the gallery's unread count.
  const drafts = (view?.watches ?? []).flatMap(w => reviewableDrafts(w, now))
    .filter(draft => draft.state === 'ready');
  const actionable = ready.concat(drafts);
  const preview = view?.outgoing?.preview;
  const deadlines = ready.flatMap(item => [item.expires - day, item.expires]);
  for (const item of drafts) deadlines.push(item.expires);
  for (const watch of view?.watches ?? []) {
    deadlines.push(watch.deadline);
    const due = watch.result?.replyDeadline?.at;
    if (due !== undefined) {
      deadlines.push(due);
      if (watch.result?.replyReminderAt !== undefined && due > now) deadlines.push(now + (due - now - 1) % 60_000 + 1);
    }
  }
  if (preview) deadlines.push(preview.expires);
  for (const alert of view?.alerts ?? []) if (alert.conflict) deadlines.push(alert.conflict.until);
  for (const plan of continuity ?? []) if (plan.status === 'proposed') deadlines.push(plan.expiresAt);
  const next = deadlines.reduce((at, t) => t > now ? Math.min(at, t) : at, Infinity);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const handle = setTimeout(() => refresh(n => n + 1), Math.max(1, Math.min(next - Date.now(), 2_147_483_647)));
    return () => clearTimeout(handle);
  }, [next]);

  function markRead(item: Preparation) {
    if (!view || !actionable.includes(item) || seen[item.id] === item.version || item.expires <= Date.now()) return;
    // Persist opaque IDs and versions only. A replacement reuses its ID and first publication date.
    const next = Object.fromEntries(actionable.filter(row => row === item || seen[row.id] === row.version)
      .map(row => [row.id, row.version]));
    setSession({ key, seen: next });
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* In-memory read marks still apply. */ }
  }

  // Ignoring retires the private session. Give the user a short undo window *before* asking the host to retire it.
  const hidden = ignored && ignored.owner === view?.owner ?
    actionable.find(p => p.id === ignored.id && p.version === ignored.version) : undefined;
  useEffect(() => {
    if (!ignored) return;
    if (!hidden) { setIgnored(undefined); return; }
    if (ignored.committing) return;
    const handle = setTimeout(() => {
      if (hidden.expires <= Date.now()) { setIgnored(undefined); return; }
      const committing = { ...ignored, committing: true as const };
      setIgnored(committing);
      void run({ op: 'ignore', id: ignored.id, version: ignored.version })
        .catch(error => setIssue({ key, text: errorText(error), watchId: hidden.watchId }))
        .finally(() => setIgnored(current => current === committing ? undefined : current));
    }, Math.max(0, ignored.until - Date.now()));
    return () => clearTimeout(handle);
  }, [hidden, ignored, key, run]);

  return {
    now, hidden, unread: unreadPreparations(ready, seen), markRead,
    issue: issue?.key === key && !issue.watchId ? issue.text : '',
    watchIssue: issue?.key === key && issue.watchId ? { id: issue.watchId, text: issue.text } : undefined,
    undo: ignored?.committing ? undefined : () => setIgnored(undefined),
    ignore(item: Preparation) {
      if (!view || !actionable.includes(item) || hidden || item.expires <= Date.now()) return;
      setIssue(undefined);
      setIgnored({ owner: view.owner, id: item.id, version: item.version, until: Date.now() + 6000 });
    },
  };
}
