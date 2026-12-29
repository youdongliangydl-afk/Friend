import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { newChatWorkspace, sidebarStatus, sidebarTime } from '../src/pi/renderer/sidebar-row';
import { readSidebarWidth, sidebarWidthKey } from '../src/pi/renderer/SidebarChrome';
import { StartProjectPicker, WorkProjectLabel } from '../src/pi/renderer/WorkProjectLabel';
import { sessionDrop } from '../src/pi/renderer/session-drag';
import { organizationKey } from '../src/pi/renderer/sidebar-organization';
import type { Session, View } from '../src/pi/shared';

const session: Session = {
  kind: 'chat', status: 'running', id: 'chat', title: '内容校对', workspace: '/examples/春天',
  permission: 'ask', pinned: false, archived: false, created: 1, updated: 3, model: 'fixture',
};

test('new chats inherit only the active ordinary project, never previous or assistant directories', () => {
  assert.equal(newChatWorkspace({ ...session, previousWorkspace: '/older' }), session.workspace);
  assert.equal(newChatWorkspace(undefined), undefined);
  const blocked: Partial<Session>[] = [
    { kind: 'assistant' }, { temporary: true }, { archived: true }, { kind: 'task' }, { taskId: 'task' },
    { isChild: true }, { takeover: true }, { managed: true }, { projectDiagnosis: true },
    { delegationRoot: '/other' }, { privateAssignmentHistory: true }, { detachedAssignment: true },
    { reclaimedFork: true },
  ];
  for (const mark of blocked) assert.equal(newChatWorkspace({ ...session, ...mark }), undefined);
});

test('the scoped chooser preserves homonyms, aliases, draft and the temporary option', t => {
  const existing = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (existing) Object.defineProperty(globalThis, 'localStorage', existing);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const store = new Map([[organizationKey, JSON.stringify({
    projectNames: { '/examples/春天': '行程', '/other/春天': '行程', '/secret': '私人项目' },
    sections: [{ id: 'old', name: '旧工作区' }], projectSection: { '/examples/春天': 'old' },
  })]]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null,
  } });
  const current = { ...session, draft: '尚未提交' };
  const sessions = [current, { ...session, id: 'other', workspace: '/other/春天' },
    { ...session, id: 'secret', workspace: '/secret', managed: true }];
  const original = structuredClone(sessions);
  const picker = renderToStaticMarkup(h(StartProjectPicker, { session: current, sessions,
    change: async () => assert.fail('cannot move a conversation on render'),
    browse: () => assert.fail('cannot request access on render') }));
  assert.match(picker, /aria-label="所属项目"/);
  assert.match(picker, /行程 · examples/);
  assert.match(picker, /行程 · other/);
  assert.match(picker, /临时会话/);
  assert.doesNotMatch(picker, /旧工作区|私人项目|secret|尚未提交/);
  assert.deepEqual(sessions, original);
  assert.match(renderToStaticMarkup(h(WorkProjectLabel, { session })), />行程</);
  const temp = renderToStaticMarkup(h(WorkProjectLabel, { session: { ...session, temporary: true } }));
  assert.match(temp, /临时会话/);
  assert.doesNotMatch(temp, /examples|春天|行程/);
  for (const value of ['218', '269', '350', '216', '351', '-1', 'junk', '300.5', '']) {
    store.set(sidebarWidthKey, value);
    assert.equal(readSidebarWidth(), ['218', '269', '350'].includes(value) ? Number(value) : 232);
  }
});

test('calendar labels use the local date and roll over at midnight', () => {
  const now = new Date(2027, 0, 1, 0, 0, 12);
  assert.equal(sidebarTime(+now - 5000, now), '现在');
  assert.equal(sidebarTime(+now - 15000, now), '昨天');
  assert.equal(sidebarTime(+now - 2 * 86400000, now), '周三');
  assert.equal(sidebarTime(+new Date(2026, 11, 18), now), '2026/12/18');
  assert.equal(sidebarTime(NaN, now), '');
});

test('live second-line hints never reuse earlier turns, unrelated plans, or old project state', () => {
  const view: View = {
    session, delta: '', pending: [], queue: [], tools: [],
    messages: [{ id: 'step', role: 'tool', at: 2, text: '', tool: 'edit', running: true }],
  };
  assert.equal(sidebarStatus(session, view), '正在编辑文件');
  assert.equal(sidebarStatus(session, { ...view, hidePersonalActivity: true }), '正在执行');
  assert.equal(sidebarStatus(session, { ...view, session: { ...session, workspace: '/other' } }), '正在执行');
  assert.equal(sidebarStatus(session, { ...view, session: { ...session, id: 'other' } }), '正在执行');
  view.messages.push({ id: 'next', role: 'user', at: 3, text: '下一项' });
  assert.equal(sidebarStatus(session, view), '正在执行');
  assert.equal(sidebarStatus({ ...session, status: 'idle' }, view), '');
  const waiting = { ...session, status: 'waiting' as const };
  assert.equal(sidebarStatus(waiting), '待确认');
  assert.equal(sidebarStatus(waiting, { ...view, session: waiting, pending: [
    { id: 'approval', kind: 'approval', title: '审批', detail: '待定' },
  ] }), '等待批准');
});

test('a pin dropped back into its own project never requests a new directory grant', () => {
  for (const temporary of [true, false]) {
    const pinned = { ...session, pinned: true, temporary };
    const target = { kind: 'project' as const, workspace: temporary ? '__forest-temporary__' : session.workspace };
    assert.deepEqual(sessionDrop(pinned, pinned, false, target),
      { type: 'update', id: pinned.id, patch: { pinned: false } });
    assert.equal(sessionDrop(pinned, session, false, target), undefined);
    assert.equal(sessionDrop(pinned, pinned, true, target), undefined);
  }
});

test('background activity uses only public status labels, never arguments, question text or old steps', async () => {
  const { workActivityLabel } = await import('../src/pi/work-activity');
  const live = { pending: new Map(), compacting: false, delta: '',
    messages: [{ id: 'x', role: 'tool' as const, tool: 'read', text: 'private details', running: true, at: 1 }] };
  assert.equal(workActivityLabel(session, live), '正在读取文件');
  assert.equal(workActivityLabel({ ...session, managed: true }, live), undefined);
  assert.equal(workActivityLabel({ ...session, kind: 'assistant' }, live), undefined);
  assert.equal(workActivityLabel({ ...session, status: 'idle' }, live), undefined);
  assert.equal(workActivityLabel(session, { ...live, delta: 'private text' }), '正在生成回复');
  assert.equal(workActivityLabel(session, { ...live, compacting: true }), '正在压缩上下文');
  live.messages[0].tool = 'custom private name';
  assert.equal(workActivityLabel(session, live), '正在使用工具');
  live.pending.set('a', { kind: 'approval', risk: 'execute', title: 'private operation' });
  assert.equal(workActivityLabel({ ...session, status: 'waiting' }, live), '待批准命令执行');
  assert.equal(sidebarStatus({ ...session, status: 'waiting', workActivity: '待批准命令执行' }), '待批准命令执行');
});
