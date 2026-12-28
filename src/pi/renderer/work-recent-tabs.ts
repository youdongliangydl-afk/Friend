import type { Deck, WorkspaceTab } from './workspace-tabs';

// Tabs are ordered by pin/drag in the strip; the menu uses visit history.
// Keep the most recent representative of each display name, never a second
// shortcut for a destination already at the top of this same menu.
export function recentWorkTabs(deck: Deck, name: (tab: WorkspaceTab) => string) {
  const byId = new Map(deck.tabs.map(t => [t.id, t]));
  const seen = new Set<string>();
  const result: WorkspaceTab[] = [];
  for (let i = deck.history.length - 1; i >= 0 && result.length < 3; i--) {
    const tab = byId.get(deck.history[i]);
    if (!tab || ['browser', 'activity', 'delivery'].includes(tab.selection?.tab ?? '')) continue;
    const label = name(tab);
    if (seen.has(label)) continue;
    seen.add(label);
    result.push(tab);
  }
  return result;
}
