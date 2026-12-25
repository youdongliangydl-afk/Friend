import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { doroDay } from '../src/pi/doro-day';
import { CapabilityStore } from '../src/pi/capability-store';
import { validatePanel } from '../src/pi/capability-panel';
import type { Task } from '../src/pi/shared';

const now = +new Date(2026, 11, 24, 9, 30);
const tomorrow = +new Date(2026, 11, 25, 9, 30);
test('Doro summarizes only locally relevant tasks, holding interrupted and unverified results for review', () => {
  const task = (id: string, status: Task['status'], extra: Partial<Task> = {}) =>
    ({
      id,
      title: id,
      status,
      summary: 'progress',
      updated: now,
      runs: [],
      pending: [],
      ...extra,
    }) as Task;
  const completed = task('done', 'done', {
    runs: [
      { id: '1', executionDate: '2026-12-24', at: now, status: 'done', summary: 'accepted', sessionId: 's' },
    ],
  });
  const items = [
    task('late', 'scheduled', { next: now - 1000 }),
    task('later', 'scheduled', { next: now + 1000 }),
    task('pending', 'review', { reviewInterrupted: true }),
    task('active', 'running'),
    completed,
    task('tomorrow', 'scheduled', { next: tomorrow }),
    task('paused', 'scheduled', { paused: true, next: now + 1000 }),
    task('old', 'done', { runs: [{ ...completed.runs[0], executionDate: '2026-12-23' }] }),
    task('cancelled', 'cancelled'),
    task('verification', 'stopped', { needsVerification: true }),
  ];
  const day = doroDay(items, now);
  assert.deepEqual(day.counts, { attention: 3, active: 1, planned: 1, done: 1 });
  assert.equal(day.rows.at(-1)?.detail, 'accepted');
  assert.deepEqual(doroDay([completed], tomorrow).rows, []);
  assert.deepEqual(
    doroDay([task('rep', 'scheduled', { next: now + 1000, runs: completed.runs })], now).counts,
    { attention: 0, active: 0, planned: 0, done: 1 },
  );
});
test('Saved panel records are local, validated, versioned and removed on explicit deletion', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const c = new CapabilityStore(db, validatePanel);
  const id = 'quote';
  const def = {
    id,
    name: '报价',
    description: 'calculate',
    code: 'return input.price + 1;',
    panel: {
      title: '报价',
      submit: '计算',
      view: 'auto',
      fields: [{ kind: 'number', key: 'price', label: '单价' }],
    },
    tests: [
      { input: { price: 4 }, expected: 5 },
      { input: { price: 5 }, expected: 6 },
    ],
  };
  await c.define(def);
  const item = { id, version: 1 };
  await c.spaceRecords({ ...item, action: 'pin' });
  assert.ok(c.list().find((v) => v.id === id)?.pinned);
  const first = await c.spaceRecords({ ...item, action: 'save', input: { price: 17 }, name: '套餐' });
  assert.equal(first.entries[0].preview, '18');
  assert.ok(!JSON.stringify(c.inspect(id)).includes('套餐'));
  await assert.rejects(c.spaceRecords({ ...item, action: 'save', input: { price: 'bad' }, name: '套餐' }));
  const restart = new CapabilityStore(db, validatePanel);
  assert.deepEqual(await restart.spaceRecords({ ...item, action: 'list' }), first);
  await restart.define({ ...def, expectedVersion: 1 });
  await assert.rejects(restart.spaceRecords({ ...item, action: 'save', input: { price: 9 }, name: '旧版' }));
  const current = await restart.spaceRecords({ id, version: 2, action: 'list' });
  assert.deepEqual(current.entries[0].input, {});
  assert.equal(current.entries[0].preview, '18');
  restart.manage({ id, action: 'delete', expectedVersion: 2 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_space_entries').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_space_pins').get()?.n, 0);
});
