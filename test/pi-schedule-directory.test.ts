import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatScheduleView } from '../src/pi/chat-schedule';
import type { Session } from '../src/pi/shared';
import { scheduleDirectory } from '../src/pi/renderer/schedule-directory';

function session(id: string, patch: Partial<Session> = {}): Session {
  return { id, title: id, kind: 'chat', ...patch } as Session;
}
function plan(sessionId: string, patch: Partial<ChatScheduleView> = {}): ChatScheduleView {
  return {
    sessionId, config: { prompt: '测试', rule: { kind: 'daily', time: '10:00' } },
    description: '每天', enabled: true, paused: false, running: false, missedCount: 0, runs: [], ...patch,
  };
}
const failure = { id: 'old', at: 12, status: 'failed' as const, summary: '未找到文件' };
const success = { id: 'new', at: 16, status: 'success' as const, summary: '' };

test('schedule directory orders by next run, isolates paused and finished, and only surfaces unresolved problems', () => {
  const chatSchedules = [
    plan('late', { next: 900 }), plan('miss', { missedCount: 2, next: 300 }),
    plan('paused', { enabled: false, paused: true, runs: [failure] }),
    plan('first', { next: 100, runs: [success, failure] }), plan('done', { enabled: false, runs: [success] }),
    plan('failure', { enabled: false, runs: [failure] }), plan('running', { enabled: false, running: true }),
    plan('interrupted', { next: 240, runs: [{ ...failure, status: 'interrupted' }] }),
    plan('waiting', { running: true, next: 220 }),
  ];
  const sessions = chatSchedules.map(s => session(s.sessionId, s.sessionId === 'waiting' ? { status: 'waiting' } : {}));
  const result = scheduleDirectory({ sessions, chatSchedules });
  const ids = (items: typeof result.active) => items.map(p => p.session.id);
  assert.deepEqual(ids(result.attention), ['waiting', 'interrupted', 'miss', 'failure']);
  assert.match(result.attention[0].issue!, /等待确认/);
  assert.match(result.attention[2].issue!, /错过 2 次/);
  assert.match(result.attention[3].issue!, /未找到文件/);
  assert.deepEqual(ids(result.active), ['first', 'late', 'running']);
  assert.deepEqual(ids(result.paused), ['paused']);
  assert.deepEqual(ids(result.ended), ['done']);
  assert.equal(result.available.length, 0);
});

test('a schedule can only be created for an eligible unscheduled Work conversation', () => {
  const sessions = [
    session('available'), session('archived', { archived: true }), session('task', { taskId: 'a' }),
    session('assistant', { kind: 'assistant' }), session('subtask', { isChild: true }),
  ];
  const items = scheduleDirectory({ sessions, chatSchedules: [plan('archived'), plan('missing')] });
  assert.deepEqual(items.available.map(s => s.id), ['available']);
  assert.deepEqual(items.active, []);
});
