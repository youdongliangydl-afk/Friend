import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CalendarWatch } from '../src/pi/doro-watch';
import type { CalendarState } from '../src/pi/doro-calendar';

type Event = CalendarState['events'][number];

const HOUR = 60 * 60 * 1000;
const OWNER = 'owner-a';
const NOW = new Date(2026, 5, 10, 9, 0, 0).getTime();
const TODAY = new Date(2026, 5, 10, 0, 0, 0).getTime();
const TOMORROW = new Date(2026, 5, 11, 0, 0, 0).getTime();

const at = (hour: number, minute = 0, dayOffset = 0) =>
  new Date(2026, 5, 10 + dayOffset, hour, minute, 0, 0).getTime();

const ev = (title: string, start: number, minutes = 60, allDay = false): Event => ({
  title,
  start,
  end: start + minutes * 60_000,
  allDay,
});

const state = (events: Event[], extra: Partial<CalendarState> = {}): CalendarState => ({
  connected: true,
  fileName: 'calendar.ics',
  checkedAt: NOW,
  events,
  ...extra,
});

test('首个有效样本只建立基线，且只保存哈希、触发时间与本地日期', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const secret = '董事会-机密议题';
  const sample = state([ev(secret, at(10))]);

  assert.equal(watch.observe(OWNER, sample, NOW), false);
  assert.equal(watch.observe(OWNER, sample, NOW + 60_000), false);

  const row = db.prepare('SELECT * FROM pi_doro_watch').get() as Record<string, unknown> | undefined;
  assert.ok(row);
  assert.deepEqual(Object.keys(row).sort(), ['day', 'hash', 'last_at', 'owner']);
  assert.equal(row.owner, OWNER);
  assert.equal(row.day, '2026-06-10');
  assert.equal(row.last_at, null);
  assert.match(String(row.hash), /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(secret));
});

test('忽略事件顺序变化与非当日日程', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const morning = ev('晨会', at(10));
  const review = ev('评审', at(14));
  const nextDay = ev('明天', at(10, 0, 1));
  const prevDay = ev('昨天', at(10, 0, -1));

  assert.equal(watch.observe(OWNER, state([morning, review, nextDay, prevDay]), NOW), false);
  assert.equal(watch.observe(OWNER, state([review, prevDay, morning, nextDay]), NOW + 1000), false);
  assert.equal(watch.observe(OWNER, state([morning, review]), NOW + 2000), false);
  assert.equal(
    watch.observe(OWNER, state([morning, review, ev('明天改', at(11, 0, 1)), prevDay]), NOW + 3000),
    false,
  );
  assert.equal(
    watch.observe(OWNER, state([morning, review, nextDay, ev('昨天改', at(11, 0, -1))]), NOW + 4000),
    false,
  );
  assert.equal(watch.observe(OWNER, state([morning, ev('评审改', at(14))]), NOW + 5000), true);
});

const changeCases: { name: string; before: Event[]; after: Event[] }[] = [
  {
    name: '新增',
    before: [ev('会议', at(10))],
    after: [ev('会议', at(10)), ev('新增', at(12))],
  },
  {
    name: '删除',
    before: [ev('会议', at(10)), ev('评审', at(14))],
    after: [ev('会议', at(10))],
  },
  {
    name: '改标题',
    before: [ev('会议', at(10))],
    after: [ev('会议（改）', at(10))],
  },
  {
    name: '改开始时间',
    before: [ev('会议', at(10))],
    after: [{ ...ev('会议', at(10)), start: at(10, 30), end: at(11, 30) }],
  },
  {
    name: '改结束时间',
    before: [ev('会议', at(10))],
    after: [{ ...ev('会议', at(10)), end: at(11, 30) }],
  },
];

for (const { name, before, after } of changeCases) {
  test(`当日${name}触发一次自动刷新建议`, (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const watch = new CalendarWatch(db);

    assert.equal(watch.observe(OWNER, state(before), NOW), false);
    assert.equal(watch.observe(OWNER, state(after), NOW + 1000), true);
    assert.equal(watch.observe(OWNER, state(after), NOW + 2000), false);
    assert.equal(watch.observe(OWNER, state(before), NOW + 1000 + HOUR), true);
  });
}

test('全天事件计入当日，修改标题会触发', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const allDay: Event = { title: '全天活动', start: TODAY, end: TOMORROW, allDay: true };

  assert.equal(watch.observe(OWNER, state([allDay]), NOW), false);
  assert.equal(watch.observe(OWNER, state([{ ...allDay, title: '全天活动（改）' }]), NOW + 1000), true);
});

test('跨日重叠计入当日，今日边界外的事件忽略', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const spanning: Event = { title: '跨日', start: at(9, 0, -1), end: at(9, 0, 1), allDay: false };
  const endedToday: Event = { title: '昨日结束', start: at(20, 0, -1), end: TODAY, allDay: false };
  const startsTomorrow: Event = { title: '明日开始', start: TOMORROW, end: at(10, 0, 1), allDay: false };

  assert.equal(watch.observe(OWNER, state([spanning, endedToday, startsTomorrow]), NOW), false);
  assert.equal(
    watch.observe(
      OWNER,
      state([{ ...endedToday, title: '昨日结束改' }, spanning, startsTomorrow]),
      NOW + 1000,
    ),
    false,
  );
  assert.equal(
    watch.observe(
      OWNER,
      state([spanning, endedToday, { ...startsTomorrow, title: '明日开始改' }]),
      NOW + 2000,
    ),
    false,
  );
  assert.equal(
    watch.observe(OWNER, state([{ ...spanning, end: at(10, 0, 1) }, endedToday, startsTomorrow]), NOW + 3000),
    true,
  );
});

test('warning 与读失败不触发也不覆盖旧基线', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const base = state([ev('会议', at(10))]);
  const changed = state([ev('会议', at(10)), ev('新增', at(12))]);

  assert.equal(watch.observe(OWNER, base, NOW), false);
  const beforeRow = db.prepare('SELECT hash,last_at,day FROM pi_doro_watch WHERE owner=?').get(OWNER) as
    | Record<string, unknown>
    | undefined;
  assert.ok(beforeRow);

  assert.equal(
    watch.observe(OWNER, { ...changed, warning: '日历不可用，请检查文件或重新连接。' }, NOW + 1000),
    false,
  );
  assert.equal(
    watch.observe(
      OWNER,
      { connected: true, fileName: 'calendar.ics', events: [], warning: '读取失败' },
      NOW + 2000,
    ),
    false,
  );

  const afterRow = db.prepare('SELECT hash,last_at,day FROM pi_doro_watch WHERE owner=?').get(OWNER) as
    | Record<string, unknown>
    | undefined;
  assert.ok(afterRow);
  assert.deepEqual(afterRow, beforeRow);
  assert.equal(watch.observe(OWNER, base, NOW + 3000), false);
  assert.equal(watch.observe(OWNER, changed, NOW + 4000), true);
});

test('断开清空基线，重连后只建立基线', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);

  assert.equal(watch.observe(OWNER, state([ev('会议', at(10))]), NOW), false);
  assert.equal(watch.observe(OWNER, { connected: false, events: [] }, NOW + 1000), false);
  const count = db.prepare('SELECT COUNT(*) AS n FROM pi_doro_watch').get() as
    | Record<string, unknown>
    | undefined;
  assert.equal(Number(count?.n), 0);

  const reconnected = state([ev('新日程', at(11))]);
  assert.equal(watch.observe(OWNER, reconnected, NOW + 2000), false);
  assert.equal(watch.observe(OWNER, reconnected, NOW + 3000), false);
  assert.equal(watch.observe(OWNER, state([ev('新日程改', at(11))]), NOW + 4000), true);
});

test('冷却中变化在到期且仍不同时发一次，变回去不发', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const h0 = state([ev('会议', at(10))]);
  const h1 = state([ev('会议改一', at(10))]);
  const h2 = state([ev('会议改二', at(10), 90)]);
  const h3 = state([ev('会议改三', at(11))]);
  const h4 = state([ev('会议改四', at(12))]);

  assert.equal(watch.observe(OWNER, h0, NOW), false);
  const t1 = NOW + 1000;
  assert.equal(watch.observe(OWNER, h1, t1), true);
  assert.equal(watch.observe(OWNER, h1, t1 + 1), false);
  assert.equal(watch.observe(OWNER, h2, t1 + 10 * 60_000), false);
  assert.equal(watch.observe(OWNER, h3, t1 + 59 * 60_000), false);
  assert.equal(watch.observe(OWNER, h3, t1 + HOUR - 1), false);

  const t2 = t1 + HOUR;
  assert.equal(watch.observe(OWNER, h3, t2), true);
  assert.equal(watch.observe(OWNER, h3, t2 + 1), false);

  assert.equal(watch.observe(OWNER, h4, t2 + 5 * 60_000), false);
  assert.equal(watch.observe(OWNER, h3, t2 + 10 * 60_000), false);
  assert.equal(watch.observe(OWNER, h3, t2 + HOUR), false);
  assert.equal(watch.observe(OWNER, h4, t2 + HOUR + 1), true);
});

test('跨重启幂等', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'doro-watch-'));
  const file = join(dir, 'watch.sqlite');
  let db = new DatabaseSync(file);
  let watch = new CalendarWatch(db);
  t.after(() => {
    try {
      db.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const reopen = () => {
    db.close();
    db = new DatabaseSync(file);
    watch = new CalendarWatch(db);
  };

  const h0 = state([ev('原', at(10))]);
  const h1 = state([ev('改一', at(10))]);
  const h2 = state([ev('改二', at(10))]);
  const h3 = state([ev('改三', at(10))]);

  assert.equal(watch.observe(OWNER, h0, NOW), false);
  const t1 = NOW + 60_000;
  assert.equal(watch.observe(OWNER, h1, t1), true);
  reopen();
  assert.equal(watch.observe(OWNER, h1, t1 + 60_000), false);
  assert.equal(watch.observe(OWNER, h2, t1 + 2 * 60_000), false);
  reopen();
  assert.equal(watch.observe(OWNER, h2, t1 + HOUR - 1), false);
  assert.equal(watch.observe(OWNER, h2, t1 + HOUR), true);
  reopen();
  assert.equal(watch.observe(OWNER, h2, t1 + HOUR + 1), false);
  assert.equal(watch.observe(OWNER, h3, t1 + HOUR + 2), false);
});

test('本地日期变化只建立基线', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);

  assert.equal(watch.observe(OWNER, state([ev('今日', at(10))]), NOW), false);
  const nextNow = new Date(2026, 5, 11, 0, 10, 0).getTime();
  const next = state([ev('次日', at(10, 0, 1))]);
  assert.equal(watch.observe(OWNER, next, nextNow), false);
  const row = db.prepare('SELECT day,last_at FROM pi_doro_watch WHERE owner=?').get(OWNER) as
    | Record<string, unknown>
    | undefined;
  assert.ok(row);
  assert.equal(row.day, '2026-06-11');
  assert.equal(row.last_at, null);
  assert.equal(watch.observe(OWNER, next, nextNow + 1000), false);
  assert.equal(watch.observe(OWNER, state([ev('次日改', at(10, 0, 1))]), nextNow + 2000), true);
});

test('日期变化不重置冷却', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);

  const day1Now = at(23, 50, 0);
  assert.equal(watch.observe(OWNER, state([ev('夜间', at(22))]), day1Now), false);
  assert.equal(watch.observe(OWNER, state([ev('夜间改', at(22))]), day1Now + 1000), true);

  const day2Now = at(0, 10, 1);
  const a = state([ev('次日A', at(10, 0, 1))]);
  const b = state([ev('次日B', at(10, 0, 1))]);
  assert.equal(watch.observe(OWNER, a, day2Now), false);
  assert.equal(watch.observe(OWNER, b, day2Now + 10 * 60_000), false);
  assert.equal(watch.observe(OWNER, b, day2Now + 40 * 60_000), false);
  assert.equal(watch.observe(OWNER, b, day2Now + 40 * 60_000 + 1000), true);
});

test('clear 清除基线且各 owner 互不影响', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const other = 'owner-b';

  assert.equal(watch.observe(OWNER, state([ev('A', at(10))]), NOW), false);
  assert.equal(watch.observe(other, state([ev('B', at(11))]), NOW), false);
  watch.clear(OWNER);
  assert.equal(watch.observe(OWNER, state([ev('A改', at(10))]), NOW + 1000), false);
  assert.equal(watch.observe(OWNER, state([ev('A改二', at(10))]), NOW + 2000), true);
  assert.equal(watch.observe(other, state([ev('B改', at(11))]), NOW + 3000), true);
  assert.doesNotThrow(() => watch.clear('missing'));
  assert.doesNotThrow(() => watch.clear(''));
  assert.doesNotThrow(() => watch.clear(null as unknown as string));
  assert.equal(watch.observe(other, state([ev('B改', at(11))]), NOW + 4000), false);
});

test('无效输入安全失败且不破坏旧基线', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const watch = new CalendarWatch(db);
  const base = state([ev('基线', at(10))]);
  const changed = state([ev('基线改', at(10))]);
  assert.equal(watch.observe(OWNER, base, NOW), false);

  const badStates: unknown[] = [
    null,
    undefined,
    {},
    { connected: 'yes', events: [] },
    { connected: true, events: 'nope' },
    { connected: true, events: {}, warning: 42 },
    { connected: true, events: [], warning: 42 },
    { connected: true, events: [null] },
    { connected: true, events: [{ title: 1, start: at(10), end: at(11), allDay: false }] },
    { connected: true, events: [{ title: 'x', start: Number.NaN, end: at(11), allDay: false }] },
    {
      connected: true,
      events: [{ title: 'x', start: at(10), end: Number.POSITIVE_INFINITY, allDay: false }],
    },
    { connected: true, events: [{ title: 'x', start: at(10), end: at(9), allDay: false }] },
    { connected: true, events: [{ title: 'x', start: at(10), end: at(11), allDay: 'no' }] },
    { connected: true, events: [{ title: 'x', start: at(10), end: at(11) }] },
  ];
  for (const bad of badStates) assert.equal(watch.observe(OWNER, bad as CalendarState, NOW + 1000), false);

  assert.equal(watch.observe('', changed, NOW + 2000), false);
  assert.equal(watch.observe(null as unknown as string, changed, NOW + 2000), false);
  assert.equal(watch.observe(OWNER, changed, Number.NaN), false);
  assert.equal(watch.observe(OWNER, changed, Number.POSITIVE_INFINITY), false);
  assert.equal(watch.observe(OWNER, changed, '123' as unknown as number), false);
  assert.equal(watch.observe(OWNER, changed, 1e30), false);

  assert.equal(watch.observe(OWNER, base, NOW + 3000), false);
  assert.equal(watch.observe(OWNER, changed, NOW + 4000), true);
});
