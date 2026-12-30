import type { Session } from './shared';

// Older side conversations only recorded the last inherited entry. A parent
// alone also describes ordinary forks, rewinds and delegated work.
export function isSideChat(s: Session) {
  return s.kind === 'chat' && !s.isChild && !!s.parentId && !!(s.sideChat || s.sideHistoryEnd);
}

// Earlier clients allowed opening another side chat inside a side chat.
// Only follow links already visible to Work; never load a missing parent.
export function sideChatsFor(owner: string, sessions: readonly Session[]) {
  const byId = new Map(sessions.map(s => [s.id, s]));
  return sessions.filter(s => {
    if (s.archived || !isSideChat(s)) return false;
    const seen = new Set([s.id]);
    let id = s.parentId;
    while (id && !seen.has(id)) {
      if (id === owner) return true;
      seen.add(id);
      const parent = byId.get(id);
      if (!parent || !isSideChat(parent) || parent.workspace !== s.workspace) return false;
      id = parent.parentId;
    }
    return false;
  });
}
