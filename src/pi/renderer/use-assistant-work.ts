import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../shared';
import { desktopPrefs } from '../preferences';
import { resolveWorkLocation, workIndexFor, workRecentKey, workRecents, workScopeKey, watchWorkRead,
  type WorkDestination, type WorkLocation } from './assistant-work-model';

/** Never paint an old result while React is scheduling the new effect. */
export function useWorkRead<T>(read: (() => Promise<T>) | undefined) {
  const [state, setState] = useState<{ read: () => Promise<T>; value?: T; error?: true }>();
  useEffect(() => {
    setState(undefined);
    if (!read) return;
    return watchWorkRead(read, (result) => setState({ read, ...result }));
  }, [read]);
  return state?.read === read ? state : undefined;
}

function previous(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

/**
 * This is view state, not a Work session. Only owner-bound IDs survive a visit.
 * Membership and authorization changes invalidate the prior projection at render
 * time. Unrelated token deltas must not restart a list read every few ms.
 */
export function useAssistantWork(snapshot?: Snapshot) {
  const enabled = !!snapshot && desktopPrefs(snapshot.settings).assistantEnabled;
  const ownerId = enabled ? snapshot.assistantId : undefined;
  const [selection, setSelection] = useState<WorkDestination>();
  const [recent, setRecent] = useState<{key: string; raw: string}>();
  const recentMemory = useRef<typeof recent>(undefined);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((r) => r + 1), []);
  const close = useCallback(() => setSelection(undefined), []);
  const scope = useMemo(() => workScopeKey(snapshot), [snapshot]);
  const progress = useMemo(() => snapshot && JSON.stringify([
    snapshot.tasks.map((t) => [t.id, t.updated, t.status, t.currentRunId, t.runs?.length, t.files?.length,
      t.matterControl, t.pending?.map(p => [p.id, p.revision]), t.needsVerification, t.deliveryProgress]),
    snapshot.matters?.map((m) => [m.id, m.updated]),
    snapshot.sessions.filter((s) => s.taskId || s.id === ownerId).map((s) => [s.id, s.status, s.lastReplyId, s.quota?.state]),
  ]), [snapshot, ownerId]);
  const read = useMemo(() => ownerId ? async () => {
    const result = await window.friendPi.assistantWork({ op: 'list', ownerId });
    return workIndexFor(ownerId, result);
  } : undefined, [ownerId, scope, progress, revision]);
  const result = useWorkRead(read);
  const index = result?.value;
  const target = enabled && selection?.ownerId === (ownerId ?? '') &&
    (!index || !selection.projectId || selection.projectId === index.projectId) ? selection : undefined;
  const open = useCallback((location?: WorkLocation) => {
    if (!enabled) return;
    const next = { ownerId: ownerId ?? '', projectId: index?.projectId ?? '', location };
    if (location && (!index || !resolveWorkLocation(index, next))) return;
    if (!location && !selection) refresh();
    setSelection(next);
  }, [index, enabled, ownerId, selection, refresh]);
  useEffect(() => {
    recentMemory.current = undefined;
    setRecent(undefined);
    if (!ownerId) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [ownerId, refresh]);
  useEffect(() => {
    if (!enabled || (selection && !target)) close();
  }, [selection, target, enabled, close]);
  const key = index && workRecentKey(index);
  const recents = useMemo(() => index && key
    ? workRecents(index, recent?.key === key ? recent.raw : previous(key)) : [], [index, key, recent]);
  const visited = useCallback((location: WorkLocation) => {
    if (!index || !key) return;
    const memory = recentMemory.current;
    const saved = previous(key) ?? (memory?.key === key ? memory.raw : null);
    const raw = JSON.stringify(workRecents(index, saved, location));
    if (memory?.key === key && memory.raw === raw && saved === raw) return;
    recentMemory.current = { key, raw };
    setRecent(recentMemory.current);
    try { localStorage.setItem(key, raw); } catch { /* In-memory history still works. */ }
  }, [index, key]);
  // Match project filters by the authorized Work session's identity, never
  // by a non-unique display name. Keep paths out of the read-only index.
  const handoffProjects = useMemo(() => new Map(snapshot?.tasks
    .filter(t => t.handoff && !t.takeover)
    .map(t => [t.sessionId, snapshot.sessions.find(s => s.id === t.sessionId)?.temporary ?
      'temporary' : t.workspace])), [snapshot]);
  return { enabled, ownerId, target, index, handoffProjects, failed: result?.error, open, close, refresh, recents, visited };
}

export type AssistantWorkController = Omit<ReturnType<typeof useAssistantWork>, 'handoffProjects'> & {
  handoffProjects?: ReadonlyMap<string, string>;
};
