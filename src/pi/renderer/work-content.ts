import type { View } from '../shared';
import type { WorkspaceTab, Deck } from './workspace-tabs';
import { workTab, currentTab } from './workspace-tabs';
import { isAppliedFileChange } from './workbench-diff-model';
import type { WorkContentTab } from './WorkTools';
import type { ReadingState } from './Workbench';

type Kind = WorkContentTab['kind'];

export function coverWorkChat(windowWidth: number, available: number = windowWidth) {
  const preferred = Math.max(402, Math.min(650, windowWidth * .335));
  return windowWidth <= 1140 || available - preferred < 450;
}

// Stored decks also contain historical routes. Keep the routes for direct
// links, but do not give empty placeholders a permanent place in the strip.
export function workRoute(deck: Deck, owner: string, hasChanges: boolean) {
  const active = currentTab(deck, owner);
  const usable = (t: WorkspaceTab) => t.type !== 'work' ||
    (!!t.selection?.tab && !['delivery', 'activity'].includes(t.selection.tab) &&
      (t.selection.tab !== 'changes' || t.sessionId !== owner || hasChanges));
  // An explicit click on the fixed Changes tool must reach its empty state too.
  if (active.selection?.tab === 'changes' || usable(active)) return active;
  for (let i = deck.history.length - 1; i >= 0; i--) {
    const candidate = deck.tabs.find(t => t.id === deck.history[i]);
    if (candidate && usable(candidate)) return candidate;
  }
  return workTab(owner, {tab:'files'});
}

export function contentForWork(args: {
  view: View; deck: Deck; current: WorkspaceTab; titles?: ReadonlyMap<string,string>;
  memory: (id:string) => ReadingState | undefined;
  terminal: 'open' | 'hidden' | 'closed';
  showTerminal: () => void;
  visit: (t: WorkspaceTab) => void; close: (id:string) => void;
}) {
  const {view, current, deck, terminal, memory, visit, close} = args;
  const owner = view.session.id;
  const items: WorkContentTab[] = [];
  function add(item: WorkspaceTab, kind:Kind, title?:string, closable = true) {
    if (items.some(t => t.id === item.id)) return;
    items.push({
      id:item.id, kind, title,
      path:item.selection?.path ?? item.selection?.previewPath,
      selected:terminal !== 'open' && current.id === item.id,
      onSelect:()=>visit(item),
      onClose:closable ? ()=>close(item.id) : undefined,
    });
  }
  if (terminal !== 'closed') items.push({
    id:'active-terminal', kind:'terminal', selected:terminal==='open', onSelect:args.showTerminal,
  });
  const changes = view.messages.some(isAppliedFileChange);
  const tabs = deck.tabs.some(t=>t.id===current.id) ? deck.tabs : [...deck.tabs,current];
  const fileName = (path?:string) => path?.split('/').pop();
  for (const t of tabs) {
    if (t.type !== 'work') {
      add(t,'side',args.titles?.get(t.sessionId));
      continue;
    }
    const s = t.selection;
    const m = memory(t.id);
    switch (s?.tab) {
      case 'browser': {
        // A blank URL prompt can still be reached explicitly by the command
        // palette. Never resurrect an empty browser from a previous session.
        if (s.url || m?.page || m?.url) add(t,'browser',m?.page?.title);
        break;
      }
      case 'render':
        if (s.previewPath) add(t,'browser',fileName(s.previewPath));
        break;
      case 'repository':
        add(t,'repository');
        break;
      case 'files':
        if (s.path) add(t,'files',fileName(s.path));
        else if (m?.directoryHasFiles) add(t,'files',undefined,false);
        break;
      case 'table':
        if (s.messageId && s.tableKey) add(t,'files','对话表格');
        break;
      case 'plan':
        if (s.messageId) add(t,'files','计划.md');
        break;
    }
  }
  if (changes) {
    const currentChange = current.sessionId === owner && current.selection?.tab === 'changes';
    add(currentChange ? current : workTab(owner,{tab:'changes'}),'changes',undefined,false);
  }
  const order: Kind[] = ['browser','terminal','files','changes','repository','side'];
  return items.sort((a,b)=>order.indexOf(a.kind)-order.indexOf(b.kind));
}
