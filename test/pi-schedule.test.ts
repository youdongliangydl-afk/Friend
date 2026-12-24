import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PiSchedule, validScheduleSpec } from '../src/pi/schedule';

const minute = 60_000;
const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime();

function fixture(now = local(2026, 11, 16, 9)) {
  const db = new DatabaseSync(':memory:');
  const state = { now };
  return { db, state, schedule: new PiSchedule(db, () => state.now) };
}

test('the desktop stays awake only for a real upcoming occurrence', () => {
  const { db, schedule, state } = fixture();
  try {
    assert.equal(schedule.hasUpcoming(), false);
    schedule.set('once', { kind: 'once', at: state.now + minute });
    assert.equal(schedule.hasUpcoming(), true);
    schedule.pause('once');
    assert.equal(schedule.hasUpcoming(), false);
    schedule.set('once', { kind: 'once', at: state.now + minute });
    state.now += minute;
    schedule.tick();
    assert.equal(schedule.hasUpcoming(), false);
  } finally {
    db.close();
  }
});

test('only structured valid schedules are accepted; calendar schedules use the local timezone', () => {
  const { db, state, schedule } = fixture();
  try {
    assert.equal(validScheduleSpec('每天 9 点'), false);
    for (const spec of [
      { kind: 'daily', time: '24:00' },
      { kind: 'daily', time: '9:00' },
      { kind: 'weekly', time: '09:00', weekday: 7 },
      { kind: 'weekly', time: '09:00', weekdays: [1, 1] },
      { kind: 'weekly', time: '09:00', weekday: 1, weekdays: [2] },
      { kind: 'interval', everyMinutes: 4 },
      { kind: 'once', at: NaN },
      { kind: 'daily', time: '09:00', everyMinutes: 5 },
    ])
      assert.equal(validScheduleSpec(spec), false, JSON.stringify(spec));
    assert.throws(() => schedule.set('past', { kind: 'once', at: state.now - 1 }));
    assert.equal(
      schedule.set('daily', { kind: 'daily', time: '08:45' }).nextRunAt,
      local(2026, 11, 17, 8, 45),
    );
    assert.equal(
      schedule.set('weekly', { kind: 'weekly', time: '09:00', weekday: 1 }).nextRunAt,
      local(2026, 11, 23, 9),
    );
    assert.equal(
      schedule.set('weekly-many', { kind: 'weekly', time: '08:00', weekdays: [1, 3, 5] }).nextRunAt,
      local(2026, 11, 18, 8),
    );
    state.now = local(2026, 11, 20, 10); // Friday
    assert.equal(
      schedule.set('workdays', { kind: 'weekdays', time: '09:00' }).nextRunAt,
      local(2026, 11, 23, 9),
    );
  } finally {
    db.close();
  }
});

test('tick claims each occurrence once and keeps the original interval cadence after completion', () => {
  const { db, state, schedule } = fixture();
  try {
    const start = state.now;
    schedule.set('interval', { kind: 'interval', everyMinutes: 5 });
    state.now = start + 5 * minute + 1200;
    const first = schedule.tick();
    assert.equal(first.runs.length, 1);
    assert.equal(first.runs[0].scheduledAt, start + 5 * minute);
    assert.equal(schedule.next('interval'), start + 10 * minute);
    assert.deepEqual(schedule.tick(), { runs: [], missed: [] });
    assert.equal(schedule.manual('interval'), undefined);
    state.now = start + 10 * minute;
    const busy = schedule.tick();
    assert.equal(busy.runs.length, 0);
    assert.equal(busy.missed.length, 1);
    assert.equal(busy.missed[0].reason, 'busy');
    assert.equal(schedule.next('interval'), start + 15 * minute);
    assert.equal(schedule.finish(first.runs[0].id, 'success'), true);
    assert.equal(schedule.finish(first.runs[0].id, 'success'), false);
    state.now = start + 15 * minute;
    assert.equal(schedule.tick().runs.length, 1);
  } finally {
    db.close();
  }
});

test('sleep recovery aggregates missed occurrences and manual retries do not change the next time', () => {
  const { db, state, schedule } = fixture();
  try {
    const start = state.now;
    schedule.set('task', { kind: 'interval', everyMinutes: 5 });
    state.now = start + 17 * minute;
    const wake = schedule.tick({ recovery: 'resume' });
    assert.equal(wake.runs.length, 0);
    assert.equal(wake.missed.length, 1);
    const [missed] = wake.missed;
    assert.equal(missed.count, 3);
    assert.equal(missed.scheduledAt, start + 5 * minute);
    assert.equal(missed.lastScheduledAt, start + 15 * minute);
    assert.equal(schedule.next('task'), start + 20 * minute);
    assert.deepEqual(schedule.tick({ recovery: 'resume' }), { runs: [], missed: [] });
    assert.deepEqual(schedule.describe('task')?.missed, [missed]);
    assert.equal(schedule.manual('task', true), undefined);
    const retry = schedule.manual('task')!;
    assert.equal(retry.kind, 'manual');
    assert.equal(retry.scheduledAt, missed.lastScheduledAt);
    assert.equal(schedule.manual('task'), undefined);
    schedule.finish(retry.id, 'failed');
    assert.deepEqual(schedule.describe('task')?.missed, [missed]);
    const again = schedule.manual('task')!;
    state.now = start + 20 * minute;
    const nextMiss = schedule.tick().missed[0];
    assert.equal(nextMiss.reason, 'busy');
    schedule.finish(again.id, 'success');
    assert.deepEqual(schedule.describe('task')?.missed, [nextMiss]);
    assert.equal(schedule.next('task'), start + 25 * minute);
  } finally {
    db.close();
  }
});

test('pause and resume are independent, one-shot tasks never fire twice, and remove releases future slots', () => {
  const { db, state, schedule } = fixture();
  try {
    const start = state.now;
    schedule.set('pause', { kind: 'interval', everyMinutes: 5 });
    schedule.set('once', { kind: 'once', at: start + 5 * minute });
    assert.equal(schedule.pause('pause')?.paused, true);
    assert.equal(schedule.next('pause'), undefined);
    state.now += 5 * minute;
    const [once] = schedule.tick().runs;
    assert.equal(once.taskId, 'once');
    assert.equal(schedule.next('once'), undefined);
    schedule.finish(once.id, 'success');
    assert.deepEqual(schedule.tick(), { runs: [], missed: [] });
    state.now += 20 * minute;
    assert.equal(schedule.resume('pause')?.nextRunAt, state.now + 5 * minute);
    assert.equal(schedule.describe('pause')?.missed.length, 0);
    const old = schedule.manual('pause')!;
    assert.equal(schedule.remove('pause'), true);
    assert.equal(schedule.describe('pause'), undefined);
    schedule.set('pause', { kind: 'interval', everyMinutes: 5 });
    assert.equal(schedule.manual('pause'), undefined);
    schedule.finish(old.id, 'success');
    assert.ok(schedule.manual('pause'));
    schedule.clear();
    assert.deepEqual(schedule.list(), []);
  } finally {
    db.close();
  }
});

test('claims and overdue time survive file DB restart; uncertain automatic execution is never automatically dispatched again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-schedule-'));
  const path = join(dir, 'schedule.sqlite');
  let now = local(2026, 11, 16, 9);
  const start = now;
  let db = new DatabaseSync(path);
  try {
    let schedule = new PiSchedule(db, () => now);
    schedule.set('task', { kind: 'interval', everyMinutes: 5 });
    schedule.set('once', { kind: 'once', at: start + 7 * minute });
    now += 5 * minute;
    const claim = schedule.tick().runs[0];
    db.close();
    db = new DatabaseSync(path);
    schedule = new PiSchedule(db, () => now);
    now = start + 16 * minute;
    const recovery = schedule.tick({ recovery: 'startup' });
    assert.equal(recovery.runs.length, 0);
    assert.deepEqual(
      recovery.missed.map((m) => [m.taskId, m.reason, m.count]),
      [
        ['task', 'interrupted', 1],
        ['once', 'startup', 1],
        ['task', 'startup', 2],
      ],
    );
    assert.equal(schedule.next('task'), start + 20 * minute);
    assert.equal(schedule.next('once'), undefined);
    assert.equal(schedule.finish(claim.id, 'success'), false);
    assert.equal(schedule.describe('task')?.missed.length, 2);
    const manual = schedule.manual('task')!;
    assert.deepEqual(schedule.tick({ recovery: 'startup' }), { runs: [], missed: [] });
    assert.equal(schedule.describe('task')?.activeRun?.id, manual.id);
    db.close();
    db = new DatabaseSync(path);
    schedule = new PiSchedule(db, () => now);
    assert.deepEqual(schedule.tick({ recovery: 'startup' }), { runs: [], missed: [] });
    assert.equal(schedule.describe('task')?.activeRun, undefined);
    assert.equal(schedule.describe('task')?.missed.length, 2);
    const retry = schedule.manual('task')!;
    schedule.finish(retry.id, 'success');
    assert.deepEqual(schedule.describe('task')?.missed, []);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normal overdue ticks and unrelated busy tasks do not dispatch missed work', () => {
  const { db, state, schedule } = fixture();
  try {
    const start = state.now;
    schedule.set('late', { kind: 'once', at: start + minute });
    schedule.set('busy', { kind: 'once', at: start + 3 * minute });
    state.now = start + 3 * minute;
    const result = schedule.tick({ busy: (id) => id === 'busy' });
    assert.equal(result.runs.length, 0);
    assert.deepEqual(
      result.missed.map((m) => [m.taskId, m.reason]),
      [
        ['late', 'late'],
        ['busy', 'busy'],
      ],
    );
  } finally {
    db.close();
  }
});

test('purge removes only the selected task, including running claims and missed history', () => {
  const { db, state, schedule } = fixture();
  try {
    schedule.set('assistant:task', { kind: 'interval', everyMinutes: 5 });
    schedule.set('chat:session', { kind: 'interval', everyMinutes: 10 });
    state.now += 5 * minute;
    const active = schedule.tick().runs[0];
    state.now += 5 * minute;
    schedule.tick({ recovery: 'resume' });
    const chat = schedule.describe('chat:session');
    assert.equal(chat?.missed.length, 1);
    schedule.purge('assistant:task');
    assert.equal(schedule.describe('assistant:task'), undefined);
    assert.equal(schedule.finish(active.id, 'success'), false);
    assert.deepEqual(schedule.describe('chat:session'), chat);
    for (const table of ['pi_schedules', 'pi_schedule_runs', 'pi_schedule_misses']) {
      assert.equal(
        db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE task_id=?`).get('assistant:task')?.count,
        0,
      );
    }
  } finally {
    db.close();
  }
});

test('catchUp claims only the latest missed record and retains resolved history', () => {
  const { db, state, schedule } = fixture();
  try {
    schedule.set('task', { kind: 'interval', everyMinutes: 5 });
    state.now += 5 * minute;
    const first = schedule.tick({ recovery: 'resume' }).missed[0];
    state.now += 5 * minute;
    const second = schedule.tick({ recovery: 'resume' }).missed[0];
    const expectedNext = schedule.next('task');
    const run = schedule.catchUp('task')!;
    assert.equal(run.scheduledAt, second.lastScheduledAt);
    assert.equal(schedule.catchUp('task'), undefined);
    assert.equal(schedule.history('task')[0].status, 'running');
    schedule.finish(run.id, 'success');
    assert.deepEqual(schedule.describe('task')?.missed, [first]);
    assert.equal(schedule.history('task')[0].status, 'success');
    assert.equal(schedule.history('task')[0].finishedAt, state.now);
    assert.deepEqual(
      schedule.missHistory('task').map((m) => [m.id, m.resolvedAt]),
      [
        [second.id, state.now],
        [first.id, undefined],
      ],
    );
    const older = schedule.catchUp('task')!;
    assert.equal(older.scheduledAt, first.lastScheduledAt);
    schedule.finish(older.id, 'success');
    assert.equal(schedule.catchUp('task'), undefined);
    assert.equal(schedule.next('task'), expectedNext);
  } finally {
    db.close();
  }
});

test('task metadata and schedule changes can participate in an outer catalog transaction', () => {
  const { db, schedule } = fixture();
  try {
    db.exec('CREATE TABLE metadata(id TEXT PRIMARY KEY) STRICT; BEGIN IMMEDIATE;');
    db.prepare('INSERT INTO metadata VALUES (?)').run('task');
    schedule.set('task', { kind: 'interval', everyMinutes: 5 });
    assert.ok(schedule.describe('task'));
    db.exec('ROLLBACK');
    assert.equal(schedule.describe('task'), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM metadata').get()?.count, 0);
    schedule.set('task', { kind: 'interval', everyMinutes: 5 });
    db.exec('BEGIN IMMEDIATE');
    assert.equal(schedule.remove('task'), true);
    db.exec('ROLLBACK');
    assert.ok(schedule.describe('task'));
    db.exec('BEGIN IMMEDIATE');
    schedule.purge('task');
    db.exec('ROLLBACK');
    assert.ok(schedule.describe('task'));
  } finally {
    db.close();
  }
});
