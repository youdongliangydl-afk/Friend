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
import { canDragSession, sessionDrop, byPinAndRecency } from '../src/pi/renderer/session-drag';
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
  assert.deepEqual(sessionDrop(pinned, pinned, false, folder, { kind: 'pin' }),
    { type: 'update', id: chat.id, patch: { pinned: false } });
  assert.deepEqual([chat, other].sort(byPinAndRecency), [other, chat]);
  assert.equal(canDragSession({ ...chat, parentId: 'root' }, false), true);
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
