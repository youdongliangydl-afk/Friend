import type { Session } from '../shared';
import { canOpenWorkRepository } from '../work-repository-guard';
import type { ReadingState } from './Workbench';
import type { TreeState } from './ProjectTree';
import { chatTab, emptyDeck, homeId, workTab, type Deck, type WorkspaceTab } from './workspace-tabs';

export const WORKSPACE_CACHE = 'friend-pi-workspace-v1';
const MAX_SCROLL = 10_000_000;

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
export interface WorkspaceMemory {
  decks: Record<string, Deck>;
  visible: Map<string, boolean>;
  reading: Map<string, ReadingState>;
  trees: Map<string, TreeState>;
  widths: Record<string, number>;
}
export function workspaceKey(owner: string, target: string) {
  return JSON.stringify([owner, target]);
}
export function ordinaryOwner(session: Session | undefined): session is Session {
  return !!session && session.kind === 'chat' && !session.taskId && !session.archived;
}
/** Only standalone, unmanaged, active chats may move to another project. */
export function independentChat(session: Session | undefined): session is Session {
  return (
    !!session &&
    session.kind === 'chat' &&
    !session.archived &&
    !session.managed &&
    !session.isChild &&
    !session.taskId
  );
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 512 && !/[\s\x00-\x1f]/.test(value);
}
function regularPath(value: unknown, session: Session): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f]/.test(value))
    return false;
  // A workspace-relative path or an absolute path inside this exact workspace.
  if (/^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//') || value.split('/').includes('..'))
    return false;
  return !value.startsWith('/') || value.startsWith(session.workspace.replace(/\/$/, '') + '/');
}
function width(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(30, Math.min(70, value)) : undefined;
}
function related(owner: string, target: string, sessions: Map<string, Session>) {
  const seen = new Set<string>();
  let current = sessions.get(target);
  while (ordinaryOwner(current) && !seen.has(current.id)) {
    if (current.id === owner) return true;
    seen.add(current.id);
    current = current.parentId ? sessions.get(current.parentId) : undefined;
  }
  return false;
}
function restoreTab(value: unknown, owner: string, sessions: Map<string, Session>): WorkspaceTab | undefined {
  const { type, sessionId, selection } = object(value);
  if (typeof sessionId !== 'string' || !related(owner, sessionId, sessions)) return;
  const session = sessions.get(sessionId)!;
  if (type === 'child' || type === 'side') {
    if (sessionId === owner || !!session.isChild !== (type === 'child')) return;
    return chatTab(sessionId, type === 'child');
  }
  if (type !== 'work') return;
  const { tab, path, messageId, turnId } = object(selection);
  switch (tab) {
    case 'table': {
      const { tableKey } = object(selection);
      if (sessionId !== owner || !identifier(messageId) || typeof tableKey !== 'string' ||
          !/^[a-f0-9]{16}$/u.test(tableKey)) return;
      return workTab(sessionId, { tab, messageId, tableKey });
    }
    case 'plan':
      if (typeof messageId !== 'string' || !/^[a-f0-9-]{36}$/.test(messageId)) return;
      return workTab(sessionId, { tab, messageId });
    case 'files':
      if (path === undefined) return messageId === undefined ? workTab(sessionId, { tab }) : undefined;
      if (!regularPath(path, session) || (messageId !== undefined && !identifier(messageId))) return;
      return {
        ...workTab(sessionId, { tab, path, messageId }),
        ...(object(value).pinned === true ? { pinned: true } : {}),
      };
    case 'changes':
      if (turnId !== undefined && !identifier(turnId)) return;
      return workTab(sessionId, turnId === undefined ? { tab } : { tab, turnId });
    case 'repository':
      return sessionId === owner && canOpenWorkRepository(session) ? workTab(sessionId, { tab }) : undefined;
    case 'activity':
    case 'delivery':
    case 'browser':
      // Browser URLs and snapshots never make it into the restart cache. A restored web tab is blank.
      return workTab(sessionId, { tab });
  }
}
function cleanReading(value: unknown, session: Session): ReadingState {
  const { source, diff, dir, scrollTop, collapsedChanges } = object(value);
  const reading: ReadingState = {};
  if (typeof source === 'boolean') reading.source = source;
  if (typeof diff === 'boolean') reading.diff = diff;
  if (regularPath(dir, session) && !dir.startsWith('/')) reading.dir = dir;
  if (typeof scrollTop === 'number' && Number.isFinite(scrollTop))
    reading.scrollTop = Math.max(0, Math.min(MAX_SCROLL, scrollTop));
  if (Array.isArray(collapsedChanges))
    reading.collapsedChanges = [...new Set(collapsedChanges.filter(identifier))];
  return reading;
}
function cleanTree(value: unknown, session: Session) {
  const { visible, folders } = object(value);
  return {
    visible: visible === true,
    folders: [
      ...new Set(
        array(folders).filter(
          (p): p is string => regularPath(p, session) && !p.startsWith('/') && p.endsWith('/'),
        ),
      ),
    ],
  };
}

/** The same allowlist and ownership checks apply to storage read and write. */
function cleanCache(value: unknown, sessions: Session[]) {
  const cache = object(value);
  if (cache.version !== 1) return [];
  const sessionMap = new Map(sessions.map((session) => [session.id, session]));
  const roots = object(cache.roots);
  return sessions
    .filter(ordinaryOwner)
    .filter((session) => Object.hasOwn(roots, session.id))
    .map((owner) => {
      const root = object(roots[owner.id]);
      const deck = object(root.deck);
      const tabs = new Map<string, WorkspaceTab>();
      const aliases = new Map([[homeId, homeId]]);
      for (const raw of array(deck.tabs)) {
        const original = object(raw).id;
        const tab = restoreTab(raw, owner.id, sessionMap);
        if (!tab || typeof original !== 'string' || original === homeId) continue;
        aliases.set(original, tab.id);
        tabs.set(tab.id, tab);
      }
      const history = new Set<string>();
      for (const raw of array(deck.history)) {
        const id = typeof raw === 'string' ? aliases.get(raw) : undefined;
        if (!id) continue;
        history.delete(id);
        history.add(id);
      }
      const reading = new Map<string, ReadingState>();
      for (const [original, memory] of Object.entries(object(root.reading))) {
        const id = aliases.get(original);
        const tab = id ? tabs.get(id) : undefined;
        if (!id || (id !== homeId && (!tab || tab.type !== 'work' || tab.selection?.tab === 'browser')))
          continue;
        reading.set(id, cleanReading(memory, tab ? sessionMap.get(tab.sessionId)! : owner));
      }
      const trees = new Map<string, ReturnType<typeof cleanTree>>();
      for (const [id, tree] of Object.entries(object(root.trees)))
        if (related(owner.id, id, sessionMap)) trees.set(id, cleanTree(tree, sessionMap.get(id)!));
      const rootMemory = {
        open: root.open === true,
        width: width(root.width),
        deck: { tabs: [...tabs.values()], history: [...history] },
        reading: Object.fromEntries(reading),
        trees: Object.fromEntries(trees),
      };
      return [owner.id, rootMemory] as const;
    });
}

export function emptyWorkspaceMemory(): WorkspaceMemory {
  return { decks: {}, visible: new Map(), reading: new Map(), trees: new Map(), widths: {} };
}
export function restoreWorkspace(storage: Storage, sessions: Session[]): WorkspaceMemory {
  const memory = emptyWorkspaceMemory();
  try {
    for (const [owner, root] of cleanCache(
      JSON.parse(storage.getItem(WORKSPACE_CACHE) ?? 'null'),
      sessions,
    )) {
      memory.visible.set(owner, root.open);
      memory.decks[owner] = root.deck;
      if (root.width !== undefined) memory.widths[owner] = root.width;
      for (const [id, state] of Object.entries(root.reading))
        memory.reading.set(workspaceKey(owner, id), state);
      for (const [id, tree] of Object.entries(root.trees))
        memory.trees.set(workspaceKey(owner, id), { visible: tree.visible, folders: new Set(tree.folders) });
    }
  } catch {
    /* Unreadable or obsolete storage is ignored. */
  }
  return memory;
}
export function persistWorkspace(storage: Storage, sessions: Session[], memory: WorkspaceMemory) {
  const roots = Object.fromEntries(
    sessions.filter(ordinaryOwner).map(({ id }) => [
      id,
      {
        open: memory.visible.get(id),
        width: memory.widths[id],
        deck: memory.decks[id] ?? emptyDeck,
        reading: {} as Record<string, ReadingState>,
        trees: {} as Record<string, { visible: boolean; folders: string[] }>,
      },
    ]),
  );
  // Keys from the live workspace are formed from an owner and tab/target session. The old assistant
  // tree keys are deliberately excluded from this cache.
  function put<T>(
    items: Map<string, T>,
    assign: (owner: (typeof roots)[string], target: string, item: T) => void,
  ) {
    for (const [key, item] of items) {
      if (!key.startsWith('[')) continue;
      const [owner, target] = JSON.parse(key);
      if (Object.hasOwn(roots, owner)) assign(roots[owner], target, item);
    }
  }
  put(memory.reading, (root, id, state) => {
    root.reading[id] = state;
  });
  put(memory.trees, (root, id, state) => {
    root.trees[id] = { visible: state.visible, folders: [...state.folders] };
  });
  for (const [id, root] of Object.entries(roots))
    if (
      root.open === undefined &&
      root.width === undefined &&
      !root.deck.tabs.length &&
      !Object.keys(root.reading).length &&
      !Object.keys(root.trees).length
    )
      delete roots[id];
  try {
    storage.setItem(
      WORKSPACE_CACHE,
      JSON.stringify({ version: 1, roots: Object.fromEntries(cleanCache({ version: 1, roots }, sessions)) }),
    );
  } catch {
    /* Storage quota or unavailable profile must not break the workspace. */
  }
}
function forgetKeys<T>(items: Map<string, T>, owner: string) {
  for (const key of [...items.keys()]) {
    if (key === owner) {
      items.delete(key);
      continue;
    }
    if (!key.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(key);
      if (Array.isArray(parsed) && (parsed[0] === owner || parsed[1] === owner)) items.delete(key);
    } catch {}
  }
}
/** Drops a session's trees and reading positions after its workspace changes. */
export function forgetWorkspaceKeys(
  reading: Map<string, ReadingState>,
  trees: Map<string, TreeState>,
  owner: string,
) {
  forgetKeys(reading, owner);
  forgetKeys(trees, owner);
}
export function clearWorkspace(storage: Storage) {
  try {
    storage.removeItem(WORKSPACE_CACHE);
  } catch {}
}
