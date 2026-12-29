import assert from 'node:assert/strict';
import test from 'node:test';
import type { Preparation } from '../src/pi/companion-contract';
import type { PersonalDecision } from '../src/pi/personal-board-contract';
import type { PersonalContinuityView } from '../src/pi/personal-continuity-contract';
import { confirmationCount, unreadPreparations, visiblePreparations } from '../src/pi/renderer/preparation-gallery';

const sample: Preparation = {
  id: 'id1', sessionId: 'session', title: '结果', reason: '有更新', source: '资料', body: '正文',
  created: 1, state: 'ready', published: 10, expires: 20, priority: 'normal', version: 2,
};

test('only current, unexpired, standalone preparations are unread and an update reopens its own dot', () => {
  const rows = [sample, { ...sample, id: 'id2', published: 12 }, { ...sample, id: 'expired', expires: 15 },
    { ...sample, id: 'goal', goalId: 'g' }, { ...sample, id: 'adopted', state: 'adopted' as const }];
  const ready = visiblePreparations(rows, 15);
  assert.deepEqual(ready.map(item => item.id), ['id2', 'id1']);
  assert.deepEqual([...unreadPreparations(ready, {})], ['id2', 'id1']);
  assert.deepEqual([...unreadPreparations(ready, { id2: 2 })], ['id1']);
  assert.deepEqual([...unreadPreparations(ready, { id2: 2, id1: 1 })], ['id1']);
  assert.equal(unreadPreparations(ready, { id2: 2, id1: 2 }).size, 0);
  assert.equal(visiblePreparations(rows, 20).length, 0);
  assert.equal(sample.expires, 20);
});

test('count each actionable confirmation once, never requests for information or unverified operations', () => {
  const decision: PersonalDecision = {
    id: 'a', title: '是否继续', token: 'token', state: 'pending', choices: [], detail: '需要本人确认', canCheck: false,
  };
  const nonActionable: PersonalDecision[] = [
    { ...decision, id: 'missing', kind: 'missing' },
    { ...decision, id: 'files', chatReply: 'files' },
    { ...decision, id: 'input', chatReply: 'answer' },
    { ...decision, id: 'unchecked', state: 'uncertain', canCheck: true },
    { ...decision, id: 'sent', state: 'submitting' },
    { ...decision, id: 'stale', updated: true },
    { ...decision, id: 'revoked', matterId: 'restricted' },
  ];
  const plan: PersonalContinuityView = {
    id: 'follow', token: 'token', matterId: 'available', project: 'demo', title: '跟进', at: 5,
    expiresAt: 20, status: 'proposed', sources: [], comparisons: [],
  };
  assert.equal(confirmationCount(nonActionable, [], ['restricted'], 10), 0);
  assert.equal(confirmationCount([decision, decision], [plan, plan], ['restricted'], 10), 2);
  assert.equal(confirmationCount([decision], [plan], [], 20), 1);
  assert.equal(confirmationCount([], [plan], ['available'], 10), 0);
});
