import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuoteWatch, type QuoteWatchDelivery, type QuoteWatchHost } from '../src/pi/quote-watch';
import type { QuoteWatchAction, QuoteWatchCard as Card } from '../src/pi/quote-watch-contract';
import { QuoteWatchCard } from '../src/pi/renderer/QuoteWatchCard';

const owner = 'owner';
const request = 'quote-request';
const start = 1_798_711_200_000;
const hour = 3_600_000;

function table(transport: number, currency = 'CNY') {
  return ['项目,金额,币种', '灯光,2400,CNY', '运输费,' + transport + ',' + currency, ''].join('\n');
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'quote-watch-'));
  const path = join(dir, '活动报价.csv');
  await writeFile(path, table(480));
  const db = new DatabaseSync(':memory:');
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

  let now = start;
  let actingOwner = owner;
  let selected: string | undefined = path;
  let version = 'quote-v1';
  let verify = true;
  let changed = 0;
  const delivery = (): QuoteWatchDelivery => ({
    title: '活动报价', version, budgetMinor: 300_000, currency: 'CNY',
    lines: [{ label: '灯光', amountMinor: 240_000 }, { label: '运输费', amountMinor: 48_000 }],
  });
  const host: QuoteWatchHost = {
    db, current: id => id === actingOwner, deliveryVersion: (id, req) => id === owner && req === request ? version : undefined,
    delivery: async (id, req) => verify && id === owner && req === request ? delivery() : undefined,
    now: () => now, selectSource: async () => selected, changed: () => { changed++; },
  };
  let service = new QuoteWatch(host);
  const get = () => service.card(owner, request);
  const action = async (op: QuoteWatchAction['op'], fields?: { budgetMinor?: number; deadline?: number }, token = get()!.token) =>
    service.act(owner, request, { op, token, ...fields } as QuoteWatchAction);
  const tick = async (plus = 0, recovery?: 'startup' | 'resume') => {
    now += plus;
    await service.tick(owner, recovery);
  };
  const setup = async (deadline = start + 2 * hour) => {
    await action('start');
    await action('pick');
    await action('confirm', { deadline, budgetMinor: 300_000 });
  };
  return {
    get, action, tick, setup, path, dir, host,
    service: () => service, changed: () => changed,
    setOwner: (id: string) => { actingOwner = id; },
    select: (choice?: string) => { selected = choice; },
    newVersion: () => { version = 'quote-v2'; },
    loseDelivery: () => { verify = false; },
    restart: () => { service.close(); service = new QuoteWatch(host); },
  };
}

test('W25 expects the live approved delivery, its owner, a selected file, and separate consent', async t => {
  const f = await fixture(t);
  assert.equal(f.get()?.stage, 'ready');
  const token = f.get()!.token;
  await assert.rejects(f.service().act('another', request, { op: 'start', token }), /失效/u);
  await assert.rejects(f.action('confirm', { budgetMinor: 300_000, deadline: start + hour }));
  f.loseDelivery();
  await assert.rejects(f.action('start'), /无法核对/u);
  assert.equal(f.get()?.stage, 'ready');
});

test('W25 source choice does not authorize reads and a revised delivery does not authorize stale setup', async t => {
  const f = await fixture(t);
  await f.action('start');
  const cancel = f.get()!.token;
  f.select(undefined);
  await f.action('pick');
  assert.equal(f.get()?.token, cancel);
  f.select(f.path);
  await f.action('pick');
  assert.equal(f.get()?.sourceSelected, true);
  assert.equal(f.get()?.source, '活动报价.csv');
  assert.doesNotMatch(JSON.stringify(f.get()), /\/quote-watch-/u);
  await writeFile(f.path, table(680));
  await f.tick(10_000);
  assert.equal(f.get()?.checked, undefined);
  f.newVersion();
  await assert.rejects(f.action('confirm', { budgetMinor: 300_000, deadline: start + hour }), /明细已变更/u);
  await f.action('dismiss');
  assert.equal(f.get()?.stage, 'ready');
});

test('W26 confirms two stable snapshots; older quote revision cannot change a separately authorized watch', async t => {
  const f = await fixture(t);
  await f.setup();
  await Promise.all([f.tick(), f.tick()]);
  assert.equal(f.get()?.stage, 'checking');
  await f.tick(5_000);
  assert.equal(f.get()?.checked?.totalMinor, 288_000);
  f.newVersion();
  await writeFile(f.path, table(680));
  await f.tick(hour);
  assert.equal(f.get()?.trigger, undefined);
  await f.tick(5_000);
  const card = f.get()!;
  assert.equal(card.stage, 'triggered');
  assert.equal(card.trigger?.overMinor, 8_000);
  assert.equal(card.trigger?.previousTotalMinor, 288_000);
  assert.equal(card.trigger?.totalMinor, 308_000);
  assert.deepEqual(card.trigger?.increases, [{ label: '运输费', fromMinor: 48_000, toMinor: 68_000 }]);
  const changeCount = f.changed();
  f.restart();
  await f.tick(hour, 'startup');
  assert.deepEqual(f.get()?.trigger, card.trigger);
  assert.equal(f.changed(), changeCount);
  await assert.rejects(f.action('budget', { budgetMinor: 320_000 }));
});

test('W27 budget edits invalidate an in-flight old threshold and preserve the deadline', async t => {
  const f = await fixture(t);
  await f.setup();
  await writeFile(f.path, table(680));
  await f.tick();
  const old = f.get()!;
  await f.action('budget', { budgetMinor: 320_000 });
  assert.equal(f.get()?.deadline, old.deadline);
  assert.equal(f.get()?.budgetMinor, 320_000);
  await assert.rejects(f.action('budget', { budgetMinor: 300_000 }, old.token));
  await f.tick(5_000);
  await f.tick(5_000);
  assert.equal(f.get()?.checked?.totalMinor, 308_000);
  assert.equal(f.get()?.trigger, undefined);
});

test('W28 skip preserves the next check; pause stops reads until manual resume; end is final', async t => {
  const f = await fixture(t);
  await f.setup(start + 4 * hour);
  await f.tick();
  assert.equal(f.get()?.canSkip, true);
  await f.action('skip');
  assert.equal(f.get()?.nextAt, start + hour);
  assert.equal(f.get()?.canSkip, false);
  await writeFile(f.path, table(680));
  await f.tick(5_000);
  assert.equal(f.get()?.checked, undefined);
  await f.action('pause');
  await f.tick(hour, 'resume');
  assert.equal(f.get()?.checked, undefined);
  assert.equal(f.get()?.stage, 'paused');
  await f.action('resume');
  await f.tick();
  await f.action('end');
  await f.tick(hour);
  assert.equal(f.get()?.stage, 'ended');
  assert.equal(f.get()?.checked, undefined);
  await assert.rejects(f.action('resume'));
});

test('W29 revoked source and late results stay stopped until the same file is picked and confirmed again', async t => {
  const f = await fixture(t);
  await f.setup();
  await writeFile(f.path, table(680));
  const inFlight = f.tick();
  f.service().invalidate(owner);
  await inFlight;
  assert.equal(f.get()?.stage, 'revoked');
  await f.tick(5_000);
  assert.equal(f.get()?.trigger, undefined);
  await f.action('reauthorize');
  assert.equal(f.get()?.sourceSelected, false);
  const other = join(f.dir, '另一份报价.csv');
  await writeFile(other, table(900));
  f.select(other);
  await assert.rejects(f.action('pick'), /原报价表/u);
  f.select(f.path);
  await f.action('pick');
  const end = f.get()!.deadline!;
  await assert.rejects(f.action('confirm', { deadline: end + hour, budgetMinor: 300_000 }));
  await f.action('confirm', { deadline: end, budgetMinor: 300_000 });
  await f.tick();
  await f.tick(5_000);
  assert.equal(f.get()?.stage, 'triggered');
});

test('W29 treats replacement or symlink as a revoked file even with a matching name', async t => {
  const f = await fixture(t);
  await f.setup();
  const other = join(f.dir, 'moved.csv');
  await rename(f.path, other);
  await symlink(other, f.path);
  await f.tick();
  assert.equal(f.get()?.stage, 'revoked');
  assert.equal(f.get()?.checked, undefined);
  await f.action('reauthorize');
  await assert.rejects(f.action('pick'), /原报价表/u);
});

test('W30 unstable and malformed reads retain the last trusted value and cannot trigger', async t => {
  const f = await fixture(t);
  await f.setup();
  await f.tick();
  await f.tick(5_000);
  const checked = f.get()?.checked;
  await writeFile(f.path, table(680));
  await f.tick(hour);
  await writeFile(f.path, table(690));
  await f.tick(5_000);
  assert.equal(f.get()?.unavailable, 'changing');
  assert.deepEqual(f.get()?.checked, checked);
  await writeFile(f.path, table(690, 'USD'));
  await f.tick(5_000);
  assert.equal(f.get()?.unavailable, 'format');
  assert.equal(f.get()?.trigger, undefined);
  assert.deepEqual(f.get()?.checked, checked);
  await writeFile(f.path, table(680));
  await f.tick(5_000);
  await f.tick(5_000);
  assert.equal(f.get()?.stage, 'triggered');
});

test('W31 restart expires without reading and records the missed time', async t => {
  const f = await fixture(t);
  await f.setup(start + hour);
  await f.tick();
  await f.tick(5_000);
  await writeFile(f.path, table(680));
  f.restart();
  await f.tick(2 * hour, 'startup');
  assert.equal(f.get()?.stage, 'expired');
  assert.equal(f.get()?.stoppedAt, start + hour);
  assert.deepEqual(f.get()?.offline, { from: start, to: start + hour });
  assert.equal(f.get()?.checked?.totalMinor, 288_000);
  assert.equal(f.get()?.trigger, undefined);
  f.service().clear(owner);
  assert.equal(f.get()?.stage, 'ready');
});

test('W31 within the deadline recovery checks only latest and records the missed time', async t => {
  const f = await fixture(t);
  await f.setup(start + 4 * hour);
  await f.tick();
  await f.tick(5_000);
  await writeFile(f.path, table(680));
  f.restart();
  await f.tick(2 * hour, 'resume');
  await writeFile(f.path, table(480));
  await f.tick();
  await f.tick(5_000);
  assert.equal(f.get()?.stage, 'scheduled');
  assert.deepEqual(f.get()?.offline, { from: start, to: start + 2 * hour + 5_000 });
  assert.equal(f.get()?.checked?.totalMinor, 288_000);
  assert.equal(f.get()?.trigger, undefined);
});

test('renders the local-only quote scope, confirmed outcome and disabled expiry actions', () => {
  const draw = (card: Card) => renderToStaticMarkup(React.createElement(QuoteWatchCard, { card, act: async () => {} }));
  const base = { token: 'challenge', budgetMinor: 300_000, source: '活动报价.csv' };
  const setup = draw({ ...base, stage: 'setup', sourceSelected: true });
  for (const label of ['只读来源', '预算（元）', '截止时间', '每小时', '仅通知本人一次', '确认只读盯价'])
    assert.match(setup, new RegExp(label === '预算（元）' ? '预算' : label, 'u'));
  const trigger = draw({ ...base, stage: 'triggered', trigger: {
    at: start, previousTotalMinor: 288_000, totalMinor: 308_000, overMinor: 8_000,
    increases: [{ label: '运输费', fromMinor: 48_000, toMinor: 68_000 }],
  } });
  assert.match(trigger, /超出预算 80 元.*盯价已结束.*运输费.*\+200 元/u);
  assert.doesNotMatch(trigger, /再次|重新|<button|challenge/u);
  const expiry = draw({ ...base, stage: 'expired', deadline: start, offline: { from: start - hour, to: start } });
  assert.match(expiry, /已到期.*离线未核对/u);
  assert.doesNotMatch(expiry, /<button|challenge/u);
});

test('W25 a late delivery verification cannot restore an invalidated setup', async t => {
  const f = await fixture(t);
  const verify = f.host.delivery(owner, request);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.host.delivery = async () => { await held; return verify; };
  const pending = assert.rejects(f.action('start'), /无法核对/u);
  f.service().invalidate(owner);
  release();
  await pending;
  assert.equal(f.get()?.stage, 'ready');
});

test('W29 manual resume checks exact file identity before scheduling', async t => {
  const f = await fixture(t);
  await f.setup();
  await f.action('pause');
  await rename(f.path, join(f.dir, 'previous.csv'));
  await writeFile(f.path, table(680));
  await f.action('resume');
  assert.equal(f.get()?.stage, 'revoked');
  assert.equal(f.get()?.nextAt, undefined);
});

test('W31 closes immediately after confirming and still records the offline interval', async t => {
  const f = await fixture(t);
  await f.setup(start + hour);
  f.restart();
  await f.tick(2 * hour, 'startup');
  assert.equal(f.get()?.stage, 'expired');
  assert.deepEqual(f.get()?.offline, { from: start, to: start + hour });
});

test('W26 verifies a final total without counting it as a new purchase', async t => {
  const f = await fixture(t);
  await writeFile(f.path, '项目,金额（元）\n灯光,2400\n运输费,480\n合计,2880\n');
  await f.setup();
  await f.tick();
  await f.tick(5_000);
  assert.equal(f.get()?.stage, 'scheduled');
  assert.equal(f.get()?.checked?.totalMinor, 288_000);
  assert.equal(f.get()?.trigger, undefined);

  await writeFile(f.path, '项目,金额,币种\n灯光,2400,CNY\n运输费,680,CNY\n总 计：,3080,\n');
  await f.tick(hour);
  await f.tick(5_000);
  assert.equal(f.get()?.trigger?.totalMinor, 308_000);
  assert.equal(f.get()?.trigger?.overMinor, 8_000);
  assert.deepEqual(f.get()?.trigger?.increases, [{ label: '运输费', fromMinor: 48_000, toMinor: 68_000 }]);
});

test('W26 rejects contradictory, ambiguous, or unsupported summary rows', async t => {
  const layouts = [
    '灯光,2400\n运输费,680\n合计,2880',
    '灯光,2400\n运输费,680\n合计,3080\n总计,3080',
    '合计,3080\n灯光,2400\n运输费,680',
    '灯光,2400\n小计,2400\n运输费,680\n合计,3080',
    '灯光,2400\n场地组小计（第一期）,2400\n运输费,680',
    '灯光,2400\n运输费,680\n价税合计,3080',
    '灯光,2400\n运输费,680\nSubtotal,3080',
    '灯光,2400\n运输费,680\n合计,=SUM(B2:B3)',
    '合计,3080',
  ];
  const f = await fixture(t);
  await f.setup();
  await f.tick();
  await f.tick(5_000);
  const last = f.get()?.checked;
  for (const [index, layout] of layouts.entries()) {
    await writeFile(f.path, '项目,金额（元）\n' + layout + '\n');
    await f.tick(index === 0 ? hour : 5_000);
    assert.equal(f.get()?.stage, 'unstable', layout);
    assert.equal(f.get()?.unavailable, 'format', layout);
    assert.deepEqual(f.get()?.checked, last, layout);
    assert.equal(f.get()?.trigger, undefined, layout);
  }
});

test('W29 revoking a directory only stops sources under its exact path, including in-flight reads', async t => {
  const f = await fixture(t);
  const base = await realpath(f.dir);
  const doomed = join(base, 'quotes');
  const surviving = join(base, 'quotes-archive');
  await mkdir(doomed);
  await mkdir(surviving);
  const first = join(doomed, '当日报价.csv');
  const second = join(surviving, '当日报价.csv');
  await writeFile(first, table(480));
  await writeFile(second, table(480));
  f.select(first);
  await f.setup();

  const other = 'another-approved-quote';
  const delivery = f.host.delivery;
  const version = f.host.deliveryVersion;
  f.host.delivery = (id, req) => delivery(id, req === other ? request : req);
  f.host.deliveryVersion = (id, req) => version(id, req === other ? request : req);
  const card = () => f.service().card(owner, other);
  const act = (action: Omit<QuoteWatchAction, 'token'> & { deadline?: number; budgetMinor?: number }) =>
    f.service().act(owner, other, { ...action, token: card()!.token } as QuoteWatchAction);
  f.select(second);
  await act({ op: 'start' });
  await act({ op: 'pick' });
  await act({ op: 'confirm', deadline: start + hour, budgetMinor: 300_000 });

  await writeFile(first, table(680));
  await writeFile(second, table(680));
  const pending = f.tick();
  f.service().invalidate(owner, doomed);
  await pending;
  await f.tick(5_000);
  assert.equal(f.get()?.stage, 'revoked');
  assert.equal(f.get()?.trigger, undefined);
  assert.equal(card()?.stage, 'triggered');
  assert.equal(card()?.trigger?.overMinor, 8_000);
});
