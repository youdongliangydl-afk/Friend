import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Session } from '../src/pi/shared';
import type { WaitStatus } from '../src/pi/wait-view';
import { WaitResults } from '../src/pi/renderer/WaitResults';
import { waitSummaryScope, type WaitView } from '../src/pi/renderer/work-wait';

const session: Session = {
  id: 'opaque-parent',
  kind: 'chat',
  title: '工作',
  workspace: '/synthetic/example',
  permission: 'ask',
  created: 1,
  updated: 1,
  archived: false,
  pinned: false,
  model: 'local-fixture',
  agentMode: 'ptc',
  status: 'idle',
};
const target: WaitStatus['targets'][number] = {
  child: 'opaque-child',
  request: 'opaque-request',
  title: '核对库存',
  state: 'ready',
  readable: true,
};
const wait: WaitStatus = {
  id: 'opaque-wait',
  policy: 'single',
  state: 'held',
  authorized: false,
  targets: [target],
};
const view = (patch: Partial<WaitView> = {}, changes: Partial<Session> = {}): WaitView => ({
  session: { ...session, ...changes },
  messages: [],
  tools: [],
  pending: [],
  queue: [],
  delta: '',
  ...patch,
});
const html = (waitStatus: WaitStatus[], changes: Partial<Session> = {}, patch: Partial<WaitView> = {}) =>
  renderToStaticMarkup(createElement(WaitResults, { view: view({ waitStatus, ...patch }, changes) }));

test('C Work · ordinary PTC and standard modes allow an explicit choice, regardless of draft text', () => {
  for (const agentMode of ['ptc', 'standard', 'create', undefined]) {
    const scope = waitSummaryScope(view({}, { agentMode }));
    assert.ok(scope);
    assert.equal(waitSummaryScope(view({}, { agentMode, draft: '重开后只读汇总', restoredDraft: true })), scope);
  }
  const initial = waitSummaryScope(view());
  assert.notEqual(waitSummaryScope(view(), 'changed-default'), initial);
  for (const changes of [
    { id: 'other' },
    { workspace: '/another' },
    { profileId: 'next' },
    { agentMode: 'standard' },
    { model: 'changed' },
    { branch: 'new' },
    { permission: 'auto' as const },
  ]) {
    const scope = waitSummaryScope(view({}, changes));
    assert.ok(scope);
    assert.notEqual(scope, initial);
  }
  assert.notEqual(
    waitSummaryScope(view({ messages: [{ id: 'next', at: 2, role: 'user', text: '原文' }] })),
    initial,
  );
});

test('C Work · no new summary choice during an active turn or in another authority domain', () => {
  const changes: Partial<Session>[] = [
    { kind: 'assistant' },
    { kind: 'task' },
    { taskId: 'task' },
    { parentId: 'parent' },
    { isChild: true },
    { projectDiagnosis: true },
    { privateAssignmentHistory: true },
    { detachedAssignment: true },
    { managed: true },
    { takeover: true },
    { delegationRoot: '/synthetic/project' },
    { archived: true },
    { agentMode: 'custom-mode' },
    { workMode: 'goal' },
    { workMode: 'plan' },
    { status: 'waiting' },
    { status: 'interrupted' },
    { status: 'running' },
    { status: 'starting' },
    { status: 'failed' },
    { quota: { queuedAt: 1, resetAt: 100, state: 'confirm' } },
  ];
  for (const change of changes)
    assert.equal(waitSummaryScope(view({}, change)), undefined, JSON.stringify(change));
  for (const patch of [
    { delta: 'pending' },
    { reloadingInstructions: true },
    { submission: { id: 'original', at: 1, recorded: true } },
    { unresolved: [{ id: 'unknown', at: 1, target: 'synthetic' }] },
    ...(['waiting', 'pending', 'summarizing'] as const).map((state) => ({ waitStatus: [{ ...wait, state }] })),
  ])
    assert.equal(waitSummaryScope(view(patch)), undefined);
});

test('C01/C03 · quiet details disclose only labels on render and keep authorized reads separate from delivery', () => {
  assert.equal(html([]), '');
  assert.equal(html([{ ...wait, state: 'received', targets: [{ ...target, readable: false }] }]), '');
  for (const change of [
    { parentId: 'other' },
    { managed: true },
    { archived: true },
    { privateAssignmentHistory: true as const },
  ])
    assert.equal(html([wait], change), '');
  const one = html([{ ...wait, authorized: false, targets: [{ ...target, title: '库存 <img src=x>' }] }]);
  assert.match(one, /data-wait-status="held"/);
  assert.match(one, /aria-label="查看原结果"/);
  assert.match(one, /库存 &lt;img src=x&gt;/);
  assert.doesNotMatch(one, /<details[^>]* open|<img|opaque-|synthetic|role="alert"|data-wait-result/);
  const group = html([
    {
      ...wait,
      policy: 'any',
      state: 'pending',
      targets: [target, { ...target, child: 'other', request: 'r', readable: false, state: 'pending' }],
    },
  ]);
  assert.match(group, /任一项返回/);
  assert.match(group, /子任务待处理/);
  assert.doesNotMatch(group, /opaque-/);
});

test('C04/C05 · keep uncertain launches and their accessible original evidence visible without an inferred retry', () => {
  const pending = html([
    { ...wait, policy: 'spawn', state: 'interrupted', targets: [{ ...target, readable: false }] },
  ]);
  assert.match(pending, /原派工待核对/);
  assert.doesNotMatch(pending, /查看原结果|重跑|重新派发/);
  const recovered = html(
    [{ ...wait, policy: 'spawn' }],
    {},
    { unresolved: [{ id: 'unknown', at: 1, target: 'pending' }] },
  );
  assert.match(recovered, /data-wait-policy="spawn"/);
  assert.match(recovered, /查看原结果/);
  for (const state of ['timeout', 'interrupted', 'cancelled', 'invalid'] as const) {
    const ended = html([{ ...wait, state }]);
    assert.match(ended, /查看原结果/);
    assert.doesNotMatch(ended, /已成功|已收件|已完成|正在汇总/);
  }
});
