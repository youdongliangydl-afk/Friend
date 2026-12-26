import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session, Task } from '../src/pi/shared';
import {
  parseView,
  defaults,
  cutoff,
  orderedProjects,
  reorder,
  matchesView,
  listFilters,
} from '../src/pi/renderer/sidebar-view';

test('sidebar restoration keeps known choices and unique project order', () => {
  const state = parseView({
    display: '__proto__',
    order: ['B', 21, 'B', 'A'],
    sort: 'manual',
    type: 'scheduled',
    status: 'unknown',
    agent: 'child',
  });
  assert.equal(state.display, 'project');
  assert.equal(state.status, 'all');
  assert.deepEqual(listFilters(state), ['定时任务', '子任务']);
  const map = new Map<string, Session[]>([
    ['A', []],
    ['C', []],
    ['B', []],
  ]);
  const recent = new Map([
    ['C', 50],
    ['A', 30],
    ['B', 20],
  ]);
  assert.deepEqual(
    orderedProjects(map, defaults, recent).map(([k]) => k),
    ['C', 'A', 'B'],
  );
  const ordered = orderedProjects(map, state, recent).map(([k]) => k);
  assert.deepEqual(ordered, ['B', 'A', 'C']);
  assert.deepEqual(reorder(ordered, 'C', 'B'), ['C', 'B', 'A']);
  assert.deepEqual(reorder(ordered, 'B', 'C'), ['A', 'C', 'B']);
  assert.deepEqual(reorder(ordered, 'missing', 'A'), ordered);
  assert.deepEqual(parseView(null), defaults);
});
test('sidebar combines session status, delegation, pin, and schedule without treating a branch as a child', () => {
  const session = { kind: 'chat', id: 'id', status: 'idle', updated: 100, parentId: 'parent' } as Session;
  const info = { since: 0, pending: false, unread: false, scheduled: false };
  const matches = (
    view: Partial<typeof defaults>,
    props: Partial<Session> = {},
    data: Partial<typeof info> & { task?: Task } = {},
  ) => matchesView({ ...defaults, ...view }, { ...session, ...props }, { ...info, ...data });
  assert.equal(matches({ agent: 'chat' }), true);
  assert.equal(matches({ agent: 'child' }), false);
  assert.equal(matches({ agent: 'child' }, { isChild: true }), true);
  assert.equal(matches({ agent: 'managed' }, { taskId: 'x' }), true);
  assert.equal(matches({ status: 'finished' }), false);
  assert.equal(matches({ status: 'finished' }, { lastReplyId: 'm1' }), true);
  assert.equal(
    matches(
      { status: 'finished' },
      { lastReplyId: 'm1' },
      { task: { sessionId: 'id', status: 'review' } as Task },
    ),
    false,
  );
  assert.equal(matches({ type: 'pinned', status: 'error' }, { pinned: true, status: 'failed' }), true);
  assert.equal(matches({ type: 'pinned', status: 'error' }, { pinned: true, status: 'idle' }), false);
  assert.equal(matches({ type: 'scheduled', status: 'unread' }, {}, { scheduled: true, unread: true }), true);
  assert.equal(matches({ status: 'pending' }, {}, { pending: true }), true);
  assert.equal(matches({ status: 'running' }, { status: 'starting' }), true);
  assert.equal(matches({ type: 'temp' }, { temporary: true }, { since: 101 }), false);
});
test('relative time uses calendar days in local time across month and year boundaries', () => {
  const now = new Date(2027, 0, 2, 15, 32);
  assert.equal(cutoff('today', now), +new Date(2027, 0, 2));
  assert.equal(cutoff('week', now), +new Date(2026, 11, 27));
  assert.equal(cutoff('month', now), +new Date(2026, 11, 4));
  assert.equal(now.getHours(), 15);
});

import { projectPathHints, type Organization } from '../src/pi/renderer/sidebar-organization';

test('A01 only visible homonyms show enough directory context, with no hidden name oracle', () => {
  const org: Organization = {sections:[],pinned:[],projectSection:{},sessionSection:{},
    projectNames:{'/private/报表助手':'报表助手','/shared/api':'统一别名','/shared/site':'统一别名'}};
  const publicPath='/work/报表助手';
  assert.equal(projectPathHints(org,[publicPath,'__forest-temporary__',publicPath]).size,0);
  const roots=['/work/one/common/报表助手','/work/two/common/报表助手','/work/唯一名称','/shared/api','/shared/site'];
  const hints=projectPathHints(org,roots);
  assert.deepEqual([...hints.values()],['one/common','two/common','api','site']);
  assert.equal(hints.has('/private/报表助手'),false);
  assert.deepEqual([...projectPathHints(org,['/work/报表助手','/报表助手']).values()],['work','/']);
});
