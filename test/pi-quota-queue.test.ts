import test from 'node:test';
import assert from 'node:assert/strict';
import type { StoredSession } from '../src/pi/catalog';
import type { PiHost } from '../src/pi/host';
import { reviewAdmissionFailure } from '../src/pi/review-interruption';
import { QuotaQueue } from '../src/pi/quota';

function setup(modelError = '请先解锁模型') {
  const sessions = new Map<string, StoredSession>();
  const starts: string[] = [];
  const saves: string[] = [];
  const make = (id: string, queuedAt: number, resetAt: number) => {
    const s = { id, status: 'interrupted', quota: { queuedAt, resetAt, state: 'waiting' } } as StoredSession;
    sessions.set(id, s);
    return s;
  };
  let now = 1000;
  const host = {
    quotaEnabled: true,
    catalog: {
      sessions,
      get: (id: string) => sessions.get(id)!,
      save: (s: StoredSession) => saves.push(s.id),
      transitionQuotas(items: StoredSession[], state: 'confirm' | 'waiting') {
        for (const s of items) {
          s.quota = { ...s.quota!, state };
          saves.push(s.id);
        }
      },
    },
    changed() {},
    cancelQuota(id: string) {
      sessions.get(id)!.quota = undefined;
    },
    resumeQuota(id: string) {
      const s = sessions.get(id)!;
      if (id === 'locked') throw Error(modelError);
      starts.push(id);
      s.quota = undefined;
      s.status = 'starting';
    },
  };
  const q = new QuotaQueue(
    host as unknown as PiHost,
    () => {},
    () => now,
  );
  return { q, host, make, starts, saves, advance: () => (now += 1000) };
}
test('eligible conversations run in arrival order, waiting for the prior Pi run to settle', () => {
  const { q, make, starts, advance } = setup();
  make('future', 1, 1900);
  const second = make('second', 3, 300);
  const first = make('first', 2, 800);
  q.tick();
  q.tick();
  assert.deepEqual(starts, ['first']);
  first.status = 'waiting';
  q.tick();
  assert.throws(() => q.handle({ type: 'quota', id: second.id, op: 'resume' }));
  first.status = 'idle';
  q.tick();
  assert.deepEqual(starts, ['first', 'second']);
  second.status = 'idle';
  q.tick();
  assert.deepEqual(starts, ['first', 'second']);
  advance();
  q.tick();
  assert.deepEqual(starts, ['first', 'second', 'future']);
});
test('multiple interrupted sessions require explicit confirmation and stale batches do not partially commit', () => {
  const { q, make, starts, saves } = setup();
  const a = make('a', 1, 100),
    b = make('b', 2, 100);
  q.tick(true);
  q.tick();
  assert.deepEqual(starts, []);
  assert.deepEqual(saves, ['a', 'b']);
  q.handle({ type: 'quota', op: 'cancel', id: b.id });
  assert.throws(() => q.handle({ type: 'quotaConfirm', ids: ['a', 'b'] }));
  assert.equal(a.quota?.state, 'confirm');
  q.tick(true);
  assert.deepEqual(starts, []);
  q.handle({ type: 'quotaConfirm', ids: ['a'] });
  q.tick();
  q.tick();
  assert.deepEqual(starts, ['a']);
});
test('blocked entries never spin and disabling removes every remaining continuation', () => {
  const { q, host, make, starts } = setup();
  const locked = make('locked', 1, 500);
  make('second', 2, 800);
  q.tick();
  assert.equal(locked.quota?.state, 'blocked');
  assert.match(locked.quota!.reason!, /原模型暂不可用.*模型设置/);
  assert.doesNotMatch(locked.quota!.reason!, /解锁/);
  q.tick();
  q.tick();
  assert.deepEqual(starts, ['second']);
  const pending = make('future', 3, 9000);
  host.quotaEnabled = false;
  q.disable();
  assert.equal(pending.quota, undefined);
  assert.equal(locked.quota, undefined);
});

test('model recovery remains a configuration interruption and only exact model failures change quota guidance', () => {
  for (const message of [
    '请先解锁模型',
    '请先解锁当前模型',
    '模型尚未解锁，请在模型设置中解锁后再发送。',
    '模型正在恢复，请稍后再试。',
    '模型暂不可用，请在模型设置中检查配置或重新测试。',
    '无法读取已保存的 API Key。请在模型设置中重试连接或重新保存密钥。',
  ]) {
    assert.equal(reviewAdmissionFailure(message), 'configuration');
    const { q, make, starts } = setup(message);
    const row = make('locked', 1, 500);
    q.tick();
    q.tick();
    assert.equal(row.quota?.state, 'blocked');
    assert.match(row.quota!.reason!, message.includes('正在恢复') ? /恢复.*稍后/ : /模型暂不可用.*模型设置/);
    assert.doesNotMatch(row.quota!.reason!, /解锁|API Key/);
    assert.deepEqual(starts, []);
  }
  const unrelated = '当前用户桌面尚未解锁或不可用，不能使用前台。';
  assert.equal(reviewAdmissionFailure(unrelated), undefined);
  assert.equal(reviewAdmissionFailure('会话连接已关闭'), 'receipt');
  const { q, make } = setup(unrelated);
  const row = make('locked', 1, 500);
  q.tick();
  assert.equal(row.quota?.reason, '请检查模型、项目和待办后手动继续。');
});
