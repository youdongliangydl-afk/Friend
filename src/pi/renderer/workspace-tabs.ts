import type { WorkbenchSelection } from './Workbench';
export type WorkspaceTab = {
  id: string;
  type: 'child' | 'side' | 'work';
  sessionId: string;
  selection?: WorkbenchSelection;
  pinned?: boolean;
};
export type Deck = { tabs: WorkspaceTab[]; history: string[] };
export const emptyDeck: Deck = { tabs: [], history: [] };
export const homeId = 'overview';
export function workTab(sessionId: string, selection?: WorkbenchSelection): WorkspaceTab {
  const id = selection
    ? JSON.stringify([
        sessionId,
        selection.tab,
        selection.path,
        selection.messageId,
        selection.url,
        ...(selection.tableKey ? ['table', selection.tableKey] : []),
        ...(selection.previewPath ? ['preview', selection.previewPath] : []),
        ...(selection.turnId ? [selection.turnId] : []),
      ])
    : homeId;
  return { id, sessionId, type: 'work', selection };
}
export function chatTab(sessionId: string, child: boolean): WorkspaceTab {
  return { id: 'chat:' + sessionId, sessionId, type: child ? 'child' : 'side' };
}
export function currentTab(deck: Deck, owner: string) {
  return deck.tabs.find((t) => t.id === deck.history.at(-1)) ?? workTab(owner);
}
export function closeTab(deck: Deck, id: string): Deck {
  return { tabs: deck.tabs.filter((t) => t.id !== id), history: deck.history.filter((t) => t !== id) };
}
export function visitTab(deck: Deck, tab: WorkspaceTab, separateFiles = true, replace = false): Deck {
  let tabs = deck.tabs,
    history = deck.history;
  const alreadyOpen = tabs.some((t) => t.id === tab.id);
  const prev = replace
    ? tabs.find((t) => t.id === history.at(-1))
    : !alreadyOpen && !separateFiles && tab.selection?.path
      ? history
          .slice()
          .reverse()
          .map((id) => tabs.find((t) => t.id === id))
          .find((t) => t?.selection?.path && !t.pinned)
      : undefined;
  if (prev && !prev.pinned && prev.id !== tab.id) {
    tabs = tabs.filter((t) => t.id !== prev.id);
    history = history.filter((id) => id !== prev.id);
  }
  if (tab.id !== homeId && !alreadyOpen) tabs = [...tabs, tab];
  // A diagnostic points into an existing document. Move its cursor without
  // duplicating the tab or discarding its pin, order or snapshot identity.
  if (alreadyOpen && tab.selection?.tab === 'files' && tab.selection.path) {
    tabs = tabs.map(t => t.id === tab.id ? { ...t, selection: tab.selection } : t);
  }
  return { tabs, history: [...history.filter((id) => id !== tab.id), tab.id] };
}
export function toggleFilePin(deck: Deck, id: string): Deck {
  return {
    ...deck,
    tabs: deck.tabs.map((tab) =>
      tab.id === id && tab.type === 'work' && tab.selection?.tab === 'files' && tab.selection.path
        ? { ...tab, pinned: !tab.pinned }
        : tab,
    ),
  };
}
export function tabTitle(tab: WorkspaceTab, title?: string, turnNumber?: number) {
  if (tab.type !== 'work')
    return title?.replace(/^子任务 · /, '') || (tab.type === 'side' ? '侧聊' : '子任务');
  if (tab.selection?.path) return tab.selection.path.split('/').at(-1) || tab.selection.path;
  if (tab.selection?.tab === 'changes' && tab.selection.turnId)
    return turnNumber ? `第 ${turnNumber} 轮变更` : '指定轮次变更';
  const labels = { jobs: '终端', table:'对话表格', plan: '计划.md', render:'预览', checks:'检查', changes: '变更', activity: '进度', delivery: '交付', browser: '网页', files: '文件', repository: 'Git' };
  return tab.selection?.tab ? labels[tab.selection.tab] : '概览';
}

export const workspaceViews = [
  ['files', '文件', 'folder', '⌘ P'],
  ['changes', '变更', 'changes', ''],
  ['repository', 'Git', 'source', ''],
  ['activity', '进度', 'plan', ''],
  ['delivery', '交付', 'file', ''],
  ['browser', '网页', 'globe', '⌘ T'],
] as const;

export function reorderTab(deck: Deck, id: string, to: string): Deck {
  const start = deck.tabs.findIndex((t) => t.id === id);
  const end = deck.tabs.findIndex((t) => t.id === to);
  if (start < 0 || end < 0 || start === end) return deck;
  const tabs = [...deck.tabs];
  const [moving] = tabs.splice(start, 1);
  tabs.splice(end, 0, moving);
  return { ...deck, tabs };
}
