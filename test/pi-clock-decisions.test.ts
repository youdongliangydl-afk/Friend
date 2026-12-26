import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-clock-decisions-'));
  const host = new PiHost(root, '', {
    ready: Promise.resolve(),
    get: () => ({
      profiles: [], permission: 'ask', defaultMode: 'followUp', webConfigured: false, webProvider: 'duckduckgo',
    }),
    model: () => { throw Error('Unexpected model invocation'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let now = Date.now();
  const app = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions, () => now);
  t.after(async () => {
    app.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const add = () => {
    const s = host.create();
    s.quota = { state: 'waiting', queuedAt: now, resetAt: now + 600_000 };
    s.quotaScope = { entryId: randomUUID(), userRequestId: randomUUID() };
    host.catalog.save(s);
    return s;
  };
  const token = (s: StoredSession) => {
    const visible = app.snapshot().sessions.find((row) => row.id === s.id)!;
    assert.ok(visible.quota?.token);
    assert.equal(host.view(s.id).session.quota?.token, visible.quota.token);
    assert.equal('quotaScope' in visible, false);
    const row = host.catalog.db.prepare('SELECT data FROM sessions WHERE id=?').get(s.id)!;
    assert.equal(String(row.data).includes(visible.quota.token), false);
    return visible.quota.token;
  };
  const batch = (...sessions: StoredSession[]) => ({
    type: 'quotaConfirm' as const, ids: sessions.map((s) => s.id), tokens: sessions.map(token),
  });
  return { app, host, add, token, batch, advance: () => { now += 300_000; } };
}

test('C06 startup freezes the original quota cohort before the window can cancel or stop a member', async t => {
  const f = fixture(t);
  const a = f.add(), b = f.add(), c = f.add();
  let shown!: ReturnType<typeof f.batch>;
  await f.app.start(async () => {
    shown = f.batch(c);
    assert.deepEqual([a, b, c].map(s => s.quota?.state), ['confirm', 'confirm', 'confirm']);
    assert.throws(() => f.app.quota.handle(shown));
    f.app.quota.handle({ type: 'quota', id: a.id, op: 'cancel', token: f.token(a) });
    f.host.stop(b.id);
  });
  assert.equal(a.quota, undefined);
  assert.equal(b.quota, undefined);
  assert.equal(c.quota?.state, 'confirm');
  assert.throws(() => f.app.quota.handle(shown), 'decisions shown before credentials must expire');
  f.app.quota.handle(f.batch(c));
  assert.equal(c.quota?.state, 'waiting');
});

test('C06 batch validation and SQLite rollback preserve the exact prior waits, then a fresh selection works', async t => {
  const f = fixture(t);
  const a = f.add(), b = f.add();
  await f.app.start();
  const current = f.batch(a,b);
  const [ta, tb] = current.tokens;
  const original = [a.quota, b.quota];
  for (const invalid of [
    { ...current, tokens: undefined }, { ...current, tokens: [ta] },
    { ...current, tokens: [ta, ta] }, { ...current, tokens: [tb, ta] },
    { ...current, ids: [a.id, a.id], tokens: [ta, ta] },
  ]) assert.throws(() => f.app.quota.handle(invalid));
  const db = f.host.catalog.db;
  db.exec(`CREATE TEMP TRIGGER fail_quota BEFORE INSERT ON sessions
    WHEN NEW.id='${b.id}' AND json_extract(NEW.data,'$.quota.state')='waiting'
    BEGIN SELECT RAISE(ABORT,'controlled quota failure'); END`);
  assert.throws(() => f.app.quota.handle(current), /controlled quota failure/);
  db.exec('DROP TRIGGER fail_quota');
  for (const [i, s] of [a, b].entries()) {
    assert.equal(s.quota, original[i]);
    const row = db.prepare("SELECT json_extract(data,'$.quota.state') AS state FROM sessions WHERE id=?").get(s.id)!;
    assert.equal(row.state, 'confirm');
  }
  // Changing only one Pi entry must reject the entire previous batch.
  b.quotaScope!.entryId = randomUUID();
  f.host.catalog.save(b);
  assert.throws(() => f.app.quota.handle(current));
  assert.deepEqual([a.quota?.state, b.quota?.state], ['confirm', 'confirm']);
  f.app.quota.handle(f.batch(a));
  assert.deepEqual([a.quota?.state, b.quota?.state], ['waiting', 'confirm']);
  assert.throws(() => f.app.quota.handle({ type: 'quota', id: a.id, op: 'cancel', token: ta }));
  f.app.quota.handle(f.batch(b));
  assert.equal(b.quota?.state, 'waiting');
});

test('C06 single waits reject a missing token, identical replacement, authorization change and stale wake', async t => {
  const f = fixture(t);
  const s = f.add();
  await f.app.start();
  const action = { type: 'quota' as const, id: s.id, op: 'cancel' as const };
  const initial = f.token(s);
  assert.throws(() => f.app.quota.handle(action));
  s.quota = { ...s.quota! };
  f.host.catalog.save(s);
  assert.throws(() => f.app.quota.handle({ ...action, token: initial }));
  const replacement = f.token(s);
  s.effectEpoch = (s.effectEpoch || 0) + 1;
  f.host.catalog.save(s);
  assert.throws(() => f.app.quota.handle({ ...action, token: replacement }));
  const current = f.token(s);
  f.app.suspend();
  const asleep = f.token(s);
  f.app.resume();
  for (const token of [current, asleep]) assert.throws(() => f.app.quota.handle({ ...action, token }));
  f.app.quota.handle({ ...action, token: f.token(s) });
  assert.equal(s.quota, undefined);
});

test('C06 queue admission is fenced after a short sleep, permission change, or loss of the live owner', async t => {
  const f = fixture(t);
  const a = f.add();
  await f.app.start();
  const request = randomUUID();
  f.app.recovery.arm(a, request);
  f.app.suspend();
  f.app.resume();
  assert.throws(() => f.app.recovery.dispatch(a, request));
  f.app.recovery.arm(a, request);
  a.effectEpoch = 7;
  assert.throws(() => f.app.recovery.dispatch(a, request));
  const token = f.token(a);
  f.host.catalog.db.prepare('UPDATE pi_execution_lifecycle SET epoch=? WHERE id=1').run(randomUUID());
  assert.throws(() => f.app.quota.handle({ type: 'quota', id: a.id, op: 'cancel', token }));
  assert.equal(f.app.recovery.allowed, false);
  assert.equal(a.quota?.state, 'waiting');
});

test('C06 an old catch-up cannot advance another occurrence or a recreated rule, a fresh click can', async t => {
  const f = fixture(t);
  const s = f.host.create();
  await f.app.start();
  const id = s.id, task = 'chat:' + id;
  const save = () => f.app.chats.act({ type: 'chatSchedule', op: 'save', id,
    config: { prompt: 'synthetic', rule: { kind: 'interval', everyMinutes: 5 } } });
  const missed = () => { f.advance(); f.app.tick('resume'); };
  const packet = () => {
    const current = f.app.snapshot().chatSchedules!.find(row => row.sessionId === id)!;
    assert.ok(current.catchUpToken);
    return { type: 'chatSchedule' as const, op: 'catchUp' as const, id, catchUpToken: current.catchUpToken };
  };
  let sends = 0;
  f.host.send = () => { sends++; throw Error('controlled admission failure'); };
  save(); missed();
  const first = packet();
  assert.deepEqual(first,packet());
  assert.throws(() => f.app.chats.act({ ...first, catchUpToken: undefined }));
  missed();
  assert.throws(() => f.app.chats.act(first));
  const second = packet();
  f.app.chats.act({ type: 'chatSchedule', id, op: 'pause' });
  f.app.chats.act({ type: 'chatSchedule', id, op: 'resume' });
  assert.throws(() => f.app.chats.act(second));
  const beforeEdit = packet();
  save();
  assert.throws(() => f.app.chats.act(beforeEdit));
  const beforeDelete = packet();
  f.app.chats.act({ type: 'chatSchedule', id, op: 'delete' });
  save(); missed();
  assert.throws(() => f.app.chats.act(beforeDelete));
  assert.equal(sends, 0);
  assert.equal(f.app.schedule.catchUp(task, false, randomUUID()), undefined);
  assert.equal(f.app.schedule.history(task).length, 0);
  const fresh = packet();
  assert.throws(() => f.app.chats.act(fresh), /补跑提交失败/);
  assert.equal(sends, 1);
  assert.throws(() => f.app.chats.act(fresh));
  assert.equal(sends, 1);
  assert.throws(() => f.app.chats.act(packet()), /补跑提交失败/);
  assert.equal(sends, 2);
  assert.equal(f.app.schedule.describe(task)?.missed.length, 1);
});
