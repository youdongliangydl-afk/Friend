import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPrefs, desktopPatch } from '../src/pi/preferences';
import {
  chatTab,
  closeTab,
  currentTab,
  emptyDeck,
  visitTab,
  reorderTab,
  toggleFilePin,
  workTab,
} from '../src/pi/renderer/workspace-tabs';
test('tabs retain recent child, changes and exact versions even for identical file names', () => {
  const sub = chatTab('child', true),
    diff = workTab('root', { tab: 'changes' });
  const v1 = workTab('root', { tab: 'files', path: 'a.md', messageId: 'first' });
  const v2 = workTab('root', { tab: 'files', path: 'a.md', messageId: 'second' });
  const other = workTab('child', { tab: 'files', path: 'a.md', messageId: 'first' });
  let d = emptyDeck;
  for (const tab of [sub, diff, v1, v2, other, sub, v1]) d = visitTab(d, tab);
  assert.equal(d.tabs.length, 5);
  d = closeTab(d, v1.id);
  assert.equal(currentTab(d, 'root').id, sub.id);
  d = closeTab(d, sub.id);
  assert.equal(currentTab(d, 'root').id, other.id);
  d = visitTab(d, v1, false);
  assert.equal(d.tabs.length, 3);
  assert.ok(!d.tabs.includes(other));
  d = visitTab(d, v2, true, true);
  assert.equal(d.tabs.length, 2);
  assert.equal(currentTab(d, 'root').id, v2.id);
});

test('single-preview mode reuses the latest unpinned file while pinned versions survive', () => {
  const first = workTab('root', { tab: 'files', path: 'report.md', messageId: 'v1' });
  const second = workTab('root', { tab: 'files', path: 'report.md', messageId: 'v2' });
  const third = workTab('root', { tab: 'files', path: 'notes.md' });
  let deck = toggleFilePin(visitTab(emptyDeck, first), first.id);
  deck = visitTab(deck, second, false, true);
  assert.deepEqual(
    deck.tabs.map((tab) => tab.id),
    [first.id, second.id],
  );
  deck = visitTab(deck, first, false);
  deck = visitTab(deck, third, false);
  assert.deepEqual(
    deck.tabs.map((tab) => tab.id),
    [first.id, third.id],
  );
  assert.equal(deck.tabs[0].pinned, true);
  deck = toggleFilePin(deck, first.id);
  deck = visitTab(deck, first, false);
  deck = visitTab(deck, second, false);
  assert.deepEqual(
    deck.tabs.map((tab) => tab.id),
    [third.id, second.id],
  );
});
test('old settings keep defaults and malformed preferences cannot be passed through IPC', () => {
  assert.equal(desktopPrefs().sendKey, 'enter');
  assert.equal(desktopPrefs().theme, 'system');
  assert.deepEqual(desktopPatch({ notifications: 'main', progressNotifications: true, childLimit: 3 }), {
    childLimit: 3,
  });
  for (const v of [
    { theme: 'bad' },
    { wrapFiles: 'yes' },
    { childLimit: -1 },
    { permission: 'allPermissions' },
    [],
    null,
  ])
    assert.throws(() => desktopPatch(v));
});

test('moving tabs preserves the active identity and the most recently visited tab', () => {
  const first = workTab('a', { tab: 'files', path: 'a.md' }),
    second = chatTab('b', true);
  const original = visitTab(visitTab(emptyDeck, first), second);
  const moved = reorderTab(original, second.id, first.id);
  assert.deepEqual(moved.tabs, [second, first]);
  assert.deepEqual(original.tabs, [first, second]);
  assert.equal(currentTab(moved, 'a').id, second.id);
  assert.equal(currentTab(closeTab(moved, second.id), 'a').id, first.id);
  assert.equal(reorderTab(moved, first.id, 'unknown'), moved);
});

test('opening a diagnostic reuses the current file tab, updates the line and retains pinned versions', () => {
  const doc = workTab('a', { tab: 'files', path: 'src/a.ts' });
  const snapshot = workTab('a', { tab: 'files', path: 'src/a.ts', messageId: 'version' });
  const pinned = toggleFilePin(visitTab(emptyDeck, doc), doc.id);
  const deck = visitTab(visitTab(pinned, snapshot), workTab('a', { tab: 'files', path: 'src/a.ts', line: 18 }));
  assert.equal(deck.tabs.length, 2);
  assert.equal(currentTab(deck, 'a').selection?.line, 18);
  assert.equal(currentTab(deck, 'a').pinned, true);
  assert.equal(deck.tabs[1], snapshot);
  assert.equal(currentTab(visitTab(deck, doc), 'a').selection?.line, undefined);
  assert.equal(currentTab(pinned, 'a').selection?.line, undefined);
});
