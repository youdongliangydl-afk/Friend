import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BriefStore } from '../src/pi/doro-brief';
import { DoroCalendar } from '../src/pi/doro-calendar';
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
test('Daily briefing is opt-in, claims once per local day across restarts and permits explicit retry after interruption', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new BriefStore(db);
  assert.equal(store.claim('A', now), false);
  assert.throws(() => store.save('A', '24:00', true));
  store.save('A', '09:30', true);
  assert.equal(store.claim('A', now - 60000), false);
  assert.equal(store.claim('A', now), true);
  assert.equal(store.claim('A', now + 1, true), false);
  const resumed = new BriefStore(db);
  assert.equal(resumed.view('A').status, 'failed');
  assert.equal(resumed.claim('A', now + 1000), false);
  assert.equal(resumed.claim('A', now + 1000, true), true);
  resumed.finish('A', now, now + 1100, 'old');
  assert.equal(resumed.view('A').status, 'running');
  resumed.finish('A', now + 1000, now + 1200, 'fresh');
  assert.equal(resumed.view('A').text, 'fresh');
  assert.equal(resumed.claim('A', now + 4000), false);
  assert.equal(resumed.claim('A', tomorrow + 3600000), true);
  resumed.clear('A');
  resumed.finish('A', tomorrow + 3600000, tomorrow + 3601000, 'must not return');
  assert.deepEqual(resumed.view('A'), { enabled: false, status: 'idle', tasks: [], time: '08:30' });
});
test('Calendar grants are owner-bound, honor exceptions and time zones, reject symlinks, and never use stale events', async (t) => {
  const db = new DatabaseSync(':memory:');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'doro-cal-')));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cal = new DoroCalendar(db);
  const file = join(dir, 'input.ics');
  const write = (content: string) => writeFileSync(file, content.replace(/\n/g, '\r\n'));
  const input = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:daily',
    'SUMMARY:每日约定',
    'DESCRIPTION:NOT_SHARED',
    'DTSTART:20261223T120000',
    'DTEND:20261223T130000',
    'RRULE:FREQ=DAILY;COUNT=5',
    'EXDATE:20261225T120000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:x',
    'SUMMARY:取消',
    'STATUS:CANCELLED',
    'DTSTART:20261224T110000',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:y',
    'SUMMARY:全天',
    'DTSTART;VALUE=DATE:20261224',
    'DTEND;VALUE=DATE:20261225',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:z',
    'SUMMARY:东京',
    'DTSTART;TZID=Asia/Tokyo:20261225T130000',
    'DTEND;TZID=Asia/Tokyo:20261225T140000',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\n');
  write(input);
  const value = await cal.choose('A', file, now, () => true);
  assert.equal(value.events.filter((e) => e.title === '每日约定').length, 3);
  assert.equal(value.events.find((e) => e.title === '东京')?.start, Date.UTC(2026, 11, 25, 4));
  assert.equal(value.events.find((e) => e.title === '全天')?.start, +new Date(2026, 11, 24));
  assert.equal(value.events.length, 5);
  assert.ok(!JSON.stringify(value).includes('NOT_SHARED'));
  assert.equal((await cal.read('B', now)).connected, false);
  await assert.rejects(cal.choose('B', file, now, () => false));
  assert.equal((await cal.read('B', now)).connected, false);
  write('invalid');
  const bad = await cal.read('A', now);
  assert.ok(bad.warning);
  assert.equal(bad.events.length, 0);
  write(input);
  const read = cal.read('A', now);
  cal.clear('A');
  assert.equal((await read).connected, false);
  unlinkSync(file);
  writeFileSync(join(dir, 'other.ics'), input);
  symlinkSync('other.ics', file);
  await assert.rejects(cal.choose('A', file, now, () => true));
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
