import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PiCatalog } from '../src/pi/catalog';
import { defaultAgentProfiles } from '../src/pi/agent-profiles';
import type { Session, Settings, Snapshot, View } from '../src/pi/shared';
import {
  byPinAndRecency, canDragSession, finishProjectMove, inPinArea, previousProjectName, projectDestinations, sessionDrop,
} from '../src/pi/renderer/session-drag';
import { readOrganization, organize } from '../src/pi/renderer/sidebar-organization';
import { sideHistory } from '../src/pi/renderer/side-history';
import { scopeSnapshot } from '../src/pi/renderer/product-workspace-mode';

const css = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { SessionRolePicker } = await import('../src/pi/renderer/SessionRolePicker');
const { SideChatHistory } = await import('../src/pi/renderer/SideChatHistory');
const { CapabilitySources } = await import('../src/pi/renderer/CapabilitySources');
const { ConversationFinder } = await import('../src/pi/renderer/ConversationFinder');
const { ProductModeSwitch } = await import('../src/pi/renderer/ProductModeSwitch');
const { WorkspaceSidebar } = await import('../src/pi/renderer/WorkspaceSidebar');
css.deregister();

const settings: Settings = {
  profiles: [{ id: 'local', model: 'basic', baseUrl: '', locked: false, active: true }],
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
};
const chat: Session = {
  id: 'first', kind: 'chat', title: '行程安排', workspace: '/project/route', permission: 'ask',
  pinned: false, created: 1, updated: 2, archived: false, status: 'idle', model: 'basic',
};
const view: View = {
  session: chat, delta: '', tools: [], pending: [], queue: [],
  messages: [{ id: 'm1', role: 'user', text: '待整理材料', at: 1 }],
};
const noop = () => {};
const act = async () => ({});
const folder = readOrganization({
  sections: [{ id: 'draft', name: '初稿' }, { id: 'review', name: '审核' }],
  projectSection: { '/project/route': 'draft' },
});

test('dragging between sections and back only updates the session grouping, even with the project grouped', () => {
  const first = sessionDrop(chat, chat, false, folder, { kind: 'section', id: 'draft' });
  assert.ok(first?.type === 'move');
  const draft = organize(folder, first);
  assert.deepEqual(draft.sessionSection, { first: 'draft' });
  const second = sessionDrop({ ...chat, section: 'draft' }, chat, false, draft, { kind: 'section', id: 'review' });
  assert.ok(second?.type === 'move');
  const review = readOrganization(JSON.parse(JSON.stringify(organize(draft, second))));
  assert.deepEqual(review.sessionSection, { first: 'review' });
  const back = sessionDrop({ ...chat, section: 'review' }, chat, false, review, { kind: 'home' });
  assert.ok(back?.type === 'move');
  assert.deepEqual(organize(review, back), folder);
  assert.deepEqual(sessionDrop(chat, chat, false, folder, { kind: 'create' }),
    { type: 'create', target: { session: chat.id } });
});

test('pin drag produces a single-field patch and ranks visible rows across projects', () => {
  const pin = sessionDrop(chat, chat, false, folder, { kind: 'pin' });
  assert.deepEqual(pin, { type: 'update', id: chat.id, patch: { pinned: true } });
  const pinned = { ...chat, pinned: true };
  const other = { ...chat, workspace: '/project/plan', id: 'later', updated: 50 };
  assert.deepEqual([other, pinned].sort(byPinAndRecency), [pinned, other]);
  assert.equal(sessionDrop(pinned, pinned, false, folder, { kind: 'pin' }), undefined);
  assert.deepEqual([chat, other].sort(byPinAndRecency), [other, chat]);
  assert.equal(canDragSession({ ...chat, parentId: 'root' }, false), true);
});

test('pinning uses the live area above the local project heading, clipped to the sidebar', () => {
  const rect = { left: 10, right: 210, top: 20, bottom: 800 };
  assert.equal(inPinArea(35, 35, rect, 300, 210), true);
  assert.equal(inPinArea(209, 299, rect, 300, 210), true);
  assert.equal(inPinArea(35, 300, rect, 300, 210), false);
  assert.equal(inPinArea(35, 350, rect, 300, 210), false);
  assert.equal(inPinArea(35, 350, rect, 402, 210), true);
  assert.equal(inPinArea(210, 120, rect, 300, 210), false);
  assert.equal(inPinArea(9, 120, rect, 300, 210), false);
  assert.equal(inPinArea(150, 19, rect, 300, 210), false);
  assert.equal(inPinArea(150, 800, rect, 850, 210), false);
  // Long lists can scroll their heading above the stationary mode switch.
  assert.equal(inPinArea(110, 205, rect, -180, 210), true);
  assert.equal(inPinArea(110, 212, rect, -180, 210), false);
});

test('cross-project drop selects one existing destination without copying permissions or a third root', () => {
  const current = { ...chat, previousWorkspace: '/project/older', permission: 'auto' as const };
  const other: Session = { ...chat, id: 'other', workspace: '/project/second', permission: 'allPermissions' };
  const third: Session = { ...chat, id: 'third', workspace: '/project/third' };
  const visible = [current, other, third];
  const original = structuredClone(visible);
  const scope = { destinations: projectDestinations(visible, () => false), scheduled: false };
  const target = { kind: 'project', workspace: other.workspace } as const;
  const expected = { type: 'moveProject', workspace: other.workspace };
  assert.deepEqual(sessionDrop(current, current, false, folder, target, scope), expected);
  assert.deepEqual(sessionDrop(current, { ...current, status: 'interrupted' }, false, folder, target, scope), expected);
  assert.equal(sessionDrop(current, current, false, folder, { kind: 'project', workspace: current.workspace }, scope), undefined);
  assert.equal(sessionDrop(current, current, false, folder, { kind: 'project', workspace: current.previousWorkspace }, scope), undefined);
  for (const workspace of ['/project', current.workspace + '/nested']) {
    const nested = { ...scope, destinations: new Set([workspace]) };
    assert.equal(sessionDrop(current, current, false, folder, { kind: 'project', workspace }, nested), undefined);
  }
  assert.equal(sessionDrop(current, current, false, folder, target), undefined);
  assert.equal(sessionDrop(current, current, false, folder, target, { ...scope, scheduled: true }), undefined);
  assert.equal(sessionDrop(current, current, false, folder, target, { ...scope, destinations: new Set() }), undefined);
  assert.equal(sessionDrop(current, current, true, folder, target, scope), undefined);
  assert.equal(sessionDrop(current, chat, false, folder, target, scope), undefined);
  assert.equal(sessionDrop(current, { ...current, permission: 'ask' }, false, folder, target, scope), undefined);
  assert.equal(sessionDrop(current, { ...current, previousWorkspace: undefined }, false, folder, target, scope), undefined);
  for (const status of ['starting', 'running', 'waiting'] as const)
    assert.equal(sessionDrop(current, { ...current, status }, false, folder, target, scope), undefined);
  assert.deepEqual(visible, original);
});

test('temporary, delegated and otherwise special roots are not project move sources or destinations', () => {
  const target = { kind: 'project', workspace: '/project/target' } as const;
  const scope = { destinations: new Set([target.workspace]), scheduled: false };
  const blocked: Partial<Session>[] = [
    { temporary: true }, { parentId: 'parent' }, { kind: 'assistant' }, { kind: 'task' },
    { archived: true }, { isChild: true }, { projectDiagnosis: true }, { taskId: 't' },
    { managed: true }, { takeover: true }, { privateAssignmentHistory: true },
    { delegationRoot: '/private' }, { detachedAssignment: true }, { reclaimedFork: true },
    { workspace: 'relative' }, { workspace: '/project/../private' }, { workspace: '__forest-temporary__' },
  ];
  for (const extra of blocked) {
    const source = { ...chat, ...extra };
    assert.equal(projectDestinations([source], () => false).size, 0);
    assert.equal(sessionDrop(source, source, false, folder, target, scope), undefined);
  }
  assert.equal(projectDestinations([chat], () => true).size, 0);
  const paused = { ...chat, quota: { resetAt: 12, queuedAt: 1, state: 'waiting' as const } };
  assert.equal(sessionDrop(paused, paused, false, folder, target, scope), undefined);
  // Temporary chats and plain forks retain non-authorizing pin and section controls.
  for (const source of [{ ...chat, temporary: true }, { ...chat, parentId: 'fork-root' }]) {
    assert.equal(sessionDrop(source, source, false, folder, { kind: 'pin' })?.type, 'update');
    assert.equal(sessionDrop(source, source, false, folder, { kind: 'section', id: 'draft' })?.type, 'move');
  }
});

test('successful project move releases only the original grouping, respecting edits made while waiting', () => {
  const target = { session: chat.id };
  const draft = organize(folder, { type: 'move', id: 'draft', target });
  const newer = organize(draft, { type: 'move', id: 'review', target: { session: 'another' } });
  const done = finishProjectMove(newer, chat.id, 'draft');
  assert.deepEqual(done.sessionSection, { another: 'review' });
  assert.deepEqual(done.projectSection, folder.projectSection);
  assert.deepEqual(newer.sessionSection, { first: 'draft', another: 'review' });
  const regrouped = organize(newer, { type: 'move', id: 'review', target });
  assert.equal(finishProjectMove(regrouped, chat.id, 'draft'), regrouped);
  assert.equal(finishProjectMove(newer, chat.id, undefined), newer);
});

test('the previous project hint requires the current eligible session to carry its own explicit grant', () => {
  const moved = { ...chat, previousWorkspace: '/private/previous' };
  assert.equal(previousProjectName(moved, false), 'previous');
  assert.equal(previousProjectName(chat, false), undefined);
  assert.equal(previousProjectName(moved, true), undefined);
  assert.equal(previousProjectName({ ...moved, managed: true }, false), undefined);
  assert.equal(previousProjectName({ ...moved, parentId: 'root' }, false), undefined);
  assert.equal(previousProjectName({ ...moved, previousWorkspace: chat.workspace }, false), undefined);
  assert.equal(previousProjectName({ ...moved, previousWorkspace: 'legacy-label' }, false), undefined);
});

test('stale, revoked, assigned, personal and hidden rows cannot be drag sources or drop payloads', () => {
  const target = { kind: 'section', id: 'review' } as const;
  const blocked: Partial<Session>[] = [
    { kind: 'task' }, { kind: 'assistant' }, { isChild: true }, { managed: true }, { takeover: true },
    { archived: true }, { projectDiagnosis: true }, { privateAssignmentHistory: true },
    { detachedAssignment: true }, { taskId: 'task' }, { delegationRoot: '/other' },
  ];
  for (const extra of blocked) {
    const live = { ...chat, ...extra };
    assert.equal(canDragSession(live, false), false);
    assert.equal(sessionDrop(chat, live, false, folder, target), undefined);
    assert.equal(sessionDrop(chat, live, false, folder, { kind: 'pin' }), undefined);
  }
  for (const live of [undefined, { ...chat, id: 'other' }, { ...chat, workspace: '/other' }, { ...chat, pinned: true }])
    assert.equal(sessionDrop(chat, live, false, folder, target), undefined);
  assert.equal(sessionDrop(chat, chat, true, folder, target), undefined);
  assert.equal(sessionDrop(chat, chat, false, readOrganization({}), target), undefined);
  assert.equal(sessionDrop({ ...chat, section: 'gone' }, chat, false, folder, target), undefined);
});

test('shared mode buttons keep Personal before Work in native focus order for both active modes', () => {
  for (const mode of ['personal', 'work'] as const) {
    const html = renderToStaticMarkup(h(ProductModeSwitch, { mode, pendingDecisions: 2, onChange: noop }));
    const buttons = html.match(/<button\b[^>]*>.*?<\/button>/g) ?? [];
    assert.equal(buttons.length, 2);
    assert.match(buttons[0], /Personal Agent · 待我处理 2/);
    assert.match(buttons[1], />Work Agent<\/button>/);
    assert.doesNotMatch(buttons[1], /待我处理/);
    assert.doesNotMatch(html, /tabindex=|disabled=/i);
    assert.ok(buttons[0].includes(`aria-pressed="${mode === 'personal'}"`));
    assert.ok(buttons[1].includes(`aria-pressed="${mode === 'work'}"`));
  }
});

test('Work includes draggable ordinary rows only, and the Personal sidebar never exposes them', t => {
  const existing = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  t.after(() => {
    if (existing) Object.defineProperty(globalThis, 'localStorage', existing);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const snapshot = scopeSnapshot({
    settings, tasks: [], sessions: [
      chat,
      { ...chat, id: 'child', parentId: chat.id, isChild: true },
      { ...chat, id: 'managed', managed: true, title: '不应出现的事项' },
      { ...chat, id: 'hidden', parentId: 'managed', title: '不应出现的分支' },
    ],
  } as Snapshot, 'work')!;
  const render = (mode: 'work' | 'personal') => renderToStaticMarkup(h(WorkspaceSidebar, {
    snapshot, mode, personalPage: 'chat', act, seen: {}, selectedId: chat.id, select: noop, onNew: noop,
    onMainChat: noop, onTaskBoard: noop, onResources: noop, onStartAgent: noop, onSchedules: noop,
    onSchedule: noop, onSettings: noop, onCollapse: noop, onSearch: noop, onRename: noop, onFork: noop,
    onCopy: noop, onHandoff: noop, onSwitchProject: noop, onMarkRead: noop, onMarkUnread: noop,
  }));
  const work = render('work');
  assert.match(work, /data-session-id="first"><button[^>]*draggable="true"/);
  assert.doesNotMatch(work, /不应出现/);
  assert.equal(work.match(/draggable="true"/g)?.length, 1);
  assert.doesNotMatch(render('personal'), /draggable="true"|行程安排/);
});

test('role picker explains the built-in choices and enables an explicit return to the general assistant', () => {
  const session = { ...chat, agent: defaultAgentProfiles()[2] };
  const html = renderToStaticMarkup(h(SessionRolePicker, { settings, session, view: { ...view, session }, act }));
  assert.match(html, /下一轮生效/);
  assert.match(html, /恢复通用助理/);
  assert.doesNotMatch(html, /value="" disabled|默认助理/);
  for (const title of ['探索助理', '执行助理', '核验助理', '不改变权限和审批规则']) assert.ok(html.includes(title));
  const waiting = renderToStaticMarkup(h(SessionRolePicker, {
    settings, session, view: { ...view, session: { ...session, status: 'waiting' } }, act,
  }));
  assert.match(waiting, /<select[^>]+disabled/);
});

test('side history collapses only the inherited messages, and main view keeps the full conversation', () => {
  const session = { ...chat, id: 'branch', parentId: chat.id, sideHistoryEnd: 'm1' };
  const render = (active: boolean, messages = view.messages) => renderToStaticMarkup(h(SideChatHistory, {
    active, view: { ...view, messages, session }, sessions: [chat],
    children: shown => h('p', null, shown.messages.map(m => m.text).join(' ')),
  }));
  const first = render(true);
  assert.match(first, /来自「行程安排」/);
  assert.match(first, /历史消息与文件记录/);
  assert.match(first, /新问题/);
  assert.doesNotMatch(first, /待整理材料/);
  const fresh = render(true, [...view.messages, { ...view.messages[0], id: 'm2', text: '新的问题' }]);
  assert.match(fresh, /新的问题/);
  assert.doesNotMatch(fresh, /待整理材料/);
  assert.match(render(false), /待整理材料/);
});

test('old side tabs require matching visible parent IDs to collapse any history', () => {
  const branch = {
    ...view, session: { ...chat, id: 'old-side', parentId: chat.id },
    messages: [...view.messages, { ...view.messages[0], id: 'side-only' }],
  };
  assert.equal(sideHistory(branch, [], view), undefined);
  assert.equal(sideHistory(branch, [chat]), undefined);
  assert.deepEqual(sideHistory(branch, [chat], view)?.recent.map(m => m.id), ['side-only']);
  const stale = { ...branch, session: { ...branch.session, sideHistoryEnd: 'missing' } };
  assert.equal(sideHistory(stale, [chat], view), undefined);
});

test('finder has one scoped search input, filter and keyboard navigation within the controls', () => {
  const markup = renderToStaticMarkup(h(ConversationFinder, {
    view, initialQuery: '材料', onRevealChat: noop, onProjectMatch: noop, onClose: noop,
  }));
  assert.equal(markup.match(/<input/g)?.length, 1);
  for (const label of ['会话内容筛选', '搜索当前会话', '上一个结果', '下一个结果', '会话匹配列表', '关闭查找'])
    assert.ok(markup.includes('aria-label="' + label + '"'));
  const personal = renderToStaticMarkup(h(ConversationFinder, {
    view: { ...view, session: { ...chat, kind: 'assistant' } }, onRevealChat: noop, onProjectMatch: noop, onClose: noop,
  }));
  assert.doesNotMatch(personal, /在项目文件中搜索/);
});

test('create from settings always uses a fresh temporary session and leaves existing modes and permissions alone', t => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), '.capability-start-')));
  const catalog = new PiCatalog(root);
  t.after(() => { catalog.close(); rmSync(root, { recursive: true, force: true }); });
  const before = catalog.create(settings);
  const original = structuredClone(before);
  const created = catalog.create(settings, { capabilitySession: true });
  assert.notEqual(created.id, before.id);
  assert.equal(created.temporary, true);
  assert.equal(created.agentMode, 'create');
  assert.equal(created.permission, settings.permission);
  assert.equal(created.draft, undefined);
  assert.equal(catalog.modes.defaultId, original.agentMode);
  assert.deepEqual(catalog.get(before.id), original);
  assert.throws(() => catalog.create(settings, { capabilitySession: true, workspace: before.workspace }));
  const markup = renderToStaticMarkup(h(CapabilitySources, { busy: false, create: noop, install: noop }));
  assert.match(markup, /进入创造模式/);
  assert.match(markup, /选择 SKILL.md/);
  assert.match(markup, /可信/);
});
