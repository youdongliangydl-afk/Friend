import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../src/pi/shared';
import {
  WORKSPACE_CACHE,
  clearWorkspace,
  emptyWorkspaceMemory,
  persistWorkspace,
  restoreWorkspace,
  workspaceKey,
} from '../src/pi/renderer/workspace-cache';
import {
  chatTab,
  currentTab,
  emptyDeck,
  homeId,
  reorderTab,
  toggleFilePin,
  visitTab,
  workTab,
} from '../src/pi/renderer/workspace-tabs';

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    kind: 'chat',
    workspace: '/project/' + id,
    title: id,
    created: 1,
    updated: 1,
    model: 'fixture',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
    ...patch,
  };
}
function storage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}
const root = session('root'),
  second = session('second'),
  child = session('child', { parentId: root.id, isChild: true }),
  side = session('side', { parentId: root.id }),
  manager = session('manager', { kind: 'assistant' }),
  task = session('managed', { kind: 'task', parentId: manager.id, taskId: 'matter' });

test('round-trip restores owner-specific decks, order, history, exact file versions, pins, tree and reading', () => {
  const cache = storage(),
    memory = emptyWorkspaceMemory();
  const v1 = workTab(root.id, { tab: 'files', path: '报告.md', messageId: 'version-one' });
  const v2 = workTab(root.id, { tab: 'files', path: '报告.md', messageId: 'version-two' });
  const c = chatTab(child.id, true),
    s = chatTab(side.id, false);
  let deck = emptyDeck;
  for (const tab of [v1, v2, c, s, c]) deck = visitTab(deck, tab);
  deck = toggleFilePin(reorderTab(deck, c.id, v1.id), v1.id);
  memory.decks[root.id] = deck;
  memory.visible.set(root.id, true);
  memory.visible.set(second.id, false);
  memory.reading.set(workspaceKey(root.id, v1.id), { source: true, diff: true, scrollTop: 350 });
  memory.reading.set(workspaceKey(root.id, v2.id), { source: false, scrollTop: 2 });
  memory.trees.set(workspaceKey(root.id, root.id), {
    visible: true,
    folders: new Set(['资料/', '资料/子集/']),
  });
  memory.trees.set(workspaceKey(second.id, second.id), { visible: false, folders: new Set(['独立/']) });
  memory.widths[root.id] = 62;
  memory.widths[second.id] = 38;
  persistWorkspace(cache, [root, second, child, side], memory);
  const restored = restoreWorkspace(cache, [root, second, child, side]);
  assert.deepEqual(restored.decks[root.id], deck);
  assert.equal(currentTab(restored.decks[root.id], root.id).id, c.id);
  assert.deepEqual(restored.widths, memory.widths);
  assert.deepEqual(restored.visible, memory.visible);
  assert.deepEqual(restored.trees, memory.trees);
  assert.deepEqual(restored.reading, memory.reading);
  assert.deepEqual(restored.decks[second.id], emptyDeck);
});

test('web state is blank on restart and persistence cannot serialize raw sensitive content', () => {
  const cache = storage(),
    memory = emptyWorkspaceMemory();
  const web = workTab(root.id, { tab: 'browser', url: 'https://example.org/path?token=URL_SECRET' });
  const file = workTab(root.id, { tab: 'files', path: 'report.md' });
  memory.decks[root.id] = visitTab(visitTab(emptyDeck, file), web);
  memory.reading.set(workspaceKey(root.id, web.id), {
    url: 'https://example.org/?secret=URL_SECRET',
    page: {
      finalUrl: 'https://example.org/?secret=URL_SECRET',
      title: 'PRIVATE_TITLE',
      text: 'PRIVATE_PAGE',
      truncated: false,
    },
  });
  memory.reading.set(workspaceKey(root.id, file.id), {
    source: true,
    ...{ fileBody: 'PRIVATE_BODY', apiKey: 'PRIVATE_KEY' },
  });
  persistWorkspace(cache, [root], memory);
  const raw = cache.getItem(WORKSPACE_CACHE)!;
  assert.doesNotMatch(raw, /URL_SECRET|PRIVATE_TITLE|PRIVATE_PAGE|PRIVATE_BODY|PRIVATE_KEY|https/);
  const restored = restoreWorkspace(cache, [root]);
  const active = currentTab(restored.decks[root.id], root.id);
  assert.deepEqual(active, workTab(root.id, { tab: 'browser' }));
  assert.equal(restored.reading.has(workspaceKey(root.id, active.id)), false);
  assert.deepEqual(restored.reading.get(workspaceKey(root.id, file.id)), { source: true });
});

test('malformed and expired entries are pruned using actual ordinary session ownership', () => {
  const cache = storage(),
    memory = emptyWorkspaceMemory();
  const v = workTab(root.id, { tab: 'files', path: 'report.md', messageId: 'version-one' });
  const stale = session('stale', { parentId: root.id, isChild: true });
  const wrong = session('wrong', { parentId: second.id, isChild: true });
  memory.decks[root.id] = [
    v,
    chatTab(child.id, true),
    chatTab(wrong.id, true),
    chatTab(stale.id, true),
    chatTab(side.id, true),
    workTab(root.id, { tab: 'files', path: '../outside.md' }),
    workTab(root.id, { tab: 'files', path: 'https://secret.example/?key=secret' }),
  ].reduce((d, t) => visitTab(d, t), emptyDeck);
  memory.decks[manager.id] = visitTab(emptyDeck, workTab(task.id, { tab: 'files', path: 'internal.md' }));
  memory.trees.set(workspaceKey(root.id, wrong.id), { visible: true, folders: new Set(['private/']) });
  memory.widths[root.id] = 800;
  memory.reading.set(workspaceKey(root.id, v.id), { scrollTop: -200, dir: '../unsafe' });
  persistWorkspace(cache, [root, second, child, side, wrong, manager, task], memory);
  const persisted = cache.getItem(WORKSPACE_CACHE)!;
  assert.doesNotMatch(persisted, /wrong|stale|outside|unsafe|secret|internal|manager/);
  assert.deepEqual(restoreWorkspace(cache, [root]).decks[root.id].tabs, [v]);
  assert.deepEqual(restoreWorkspace(cache, [root]).reading.get(workspaceKey(root.id, v.id)), {
    scrollTop: 0,
  });
  assert.equal(restoreWorkspace(cache, [root]).widths[root.id], 70);
  assert.equal(restoreWorkspace(cache, [{ ...root, archived: true }]).decks[root.id], undefined);
  cache.setItem(WORKSPACE_CACHE, 'not-json');
  assert.deepEqual(restoreWorkspace(cache, [root]), emptyWorkspaceMemory());
  cache.setItem(WORKSPACE_CACHE, JSON.stringify({ version: 0, roots: { root: { open: true } } }));
  assert.deepEqual(restoreWorkspace(cache, [root]), emptyWorkspaceMemory());
  cache.setItem(
    WORKSPACE_CACHE,
    JSON.stringify({
      version: 1,
      roots: {
        root: {
          open: 'yes',
          deck: { tabs: [null, 1], history: ['missing', homeId] },
          reading: { [homeId]: { scrollTop: 'wrong' } },
        },
      },
    }),
  );
  const restored = restoreWorkspace(cache, [root]);
  assert.equal(restored.visible.get(root.id), false);
  assert.equal(currentTab(restored.decks[root.id], root.id).id, homeId);
  clearWorkspace(cache);
  assert.equal(cache.getItem(WORKSPACE_CACHE), null);
});

test('a chat table only restores its validated owner and message reference, without cell data', () => {
  const cache = storage();
  const memory = emptyWorkspaceMemory();
  const table = {tab:'table' as const, messageId:'answer', tableKey:'0f0e0d0c0b0a0908'};
  const valid = workTab(root.id,table);
  memory.decks[root.id] = [workTab(root.id,{...table,...{cells:'PRIVATE_CELLS'}}),
    workTab(root.id,{...table,tableKey:'BAD_KEY'}), workTab(child.id,table)]
    .reduce((deck,tab) => visitTab(deck,tab),emptyDeck);
  persistWorkspace(cache,[root,child],memory);
  assert.doesNotMatch(cache.getItem(WORKSPACE_CACHE)!, /PRIVATE_CELLS|BAD_KEY/);
  assert.deepEqual(restoreWorkspace(cache,[root,child]).decks[root.id], visitTab(emptyDeck,valid));
});
