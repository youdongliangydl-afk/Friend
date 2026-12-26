import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type { StoredSession } from '../src/pi/catalog';
import type { Collaboration } from '../src/pi/collaboration';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';

// Count actual IPC arrivals in a separate process. Do not synthesize any
// successful Pi receipt or infer dispatch from an admitted SQLite command.
async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-dispatch-')));
  const worker = join(root, 'probe.mjs'), log = join(root, 'received');
  writeFileSync(log, '');
  writeFileSync(worker, `
    import { appendFileSync } from 'node:fs';
    process.on('message', m => {
      if (m.type === 'close') process.exit(0);
      if (m.type === 'init') process.send({ type: 'ready', inputReceipts: true, effectReceipts: true,
        file: m.file, piSessionId: m.piSessionId, messages: [], tools: [] });
      if (m.type === 'send' || m.type === 'quotaResume') {
        appendFileSync(${JSON.stringify(log)}, (m.id ?? m.entryId) + '\\n');
        process.send({ type: 'settled', aborted: false });
      }
    });
  `);
  const profile = { id: 'p', model: 'test', baseUrl: 'http://127.0.0.1:1/v1', active: true, locked: false };
  const prefs = { autoResumeQuota: true, assistantEnabled: false };
  const settings: Settings = {
    profiles: [profile], desktop: prefs, permission: 'ask', defaultMode: 'followUp',
    webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(root, worker, {
    ready: Promise.resolve(), get: () => settings,
    model: () => ({ model: profile.model, baseUrl: profile.baseUrl, apiKey: 'test' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let now = Date.now();
  const app = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions, () => now);
  t.after(async () => {
    app.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  await app.start();
  const session = (parent?: StoredSession) => {
    const s = host.catalog.create(settings, parent && { workspace: parent.workspace, parentId: parent.id });
    const dir = host.catalog.dir(s.id);
    mkdirSync(dir, { recursive: true });
    s.piSessionId = randomUUID();
    s.file = join(dir, 'test_' + s.piSessionId + '.jsonl');
    const timestamp = new Date().toISOString();
    const header = { type: 'session', id: s.piSessionId, version: 3, timestamp, cwd: s.workspace };
    const reply = { type: 'message', id: 'reply', timestamp, parentId: null,
      message: { role: 'assistant', timestamp: now, stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } };
    writeFileSync(s.file, JSON.stringify(header) + '\n' + JSON.stringify(reply) + '\n');
    host.catalog.save(s);
    return s;
  };
  const owner = session();
  const receive = async () => {
    const limit = Date.now() + 10_000;
    // A rejected dispatch closes its worker asynchronously. The next explicit
    // decision is valid only once that process has retired.
    while (host.pluginBusy(owner.id)) {
      assert.ok(Date.now() < limit, 'worker did not settle');
      await delay(5);
    }
    return readFileSync(log, 'utf8').split('\n').filter(Boolean);
  };
  function schedule() {
    app.chats.act({ type: 'chatSchedule', op: 'save', id: owner.id,
      config: { prompt: 'scheduled', rule: { kind: 'interval', everyMinutes: 5 } } });
    now += 300_000;
    app.tick();
    return app.schedule.describe('chat:' + owner.id)!.activeRun!.id;
  }
  function quota() {
    owner.status = 'interrupted';
    owner.quota = { queuedAt: now - 100, resetAt: now, state: 'waiting' };
    owner.quotaScope = { entryId: 'resume-original' };
    host.catalog.save(owner);
    app.tick();
    return 'resume-original';
  }
  async function legacy() {
    const { reports } = Reflect.get(app, 'agents') as Collaboration;
    const child = session(owner);
    const db = host.catalog.db;
    const add = db.prepare("INSERT INTO commands VALUES(?,?,?,'consumed',NULL)");
    add.run('turn', owner.id, now);
    add.run('child', child.id, now);
    owner.status = 'running';
    reports.track(owner, child, 'child');
    db.prepare("INSERT INTO pi_delegations(owner,child,status,entry) VALUES(?,?,'idle','reply')")
      .run(owner.id, child.id);
    reports.receipts.freeze(owner.id, child, 'child', 'idle', 'reply', 'done');
    owner.status = 'idle';
    reports.settled(owner);
    await setImmediate();
    const row = db.prepare("SELECT delivery FROM pi_child_receipts WHERE owner=? AND phase='reserved'").get(owner.id);
    assert.ok(row?.delivery);
    return String(row.delivery);
  }
  return { app, host, owner, profile, prefs, receive, schedule, quota, legacy };
}

for (const kind of ['schedule', 'quota'] as const) {
  for (const change of ['locked', 'changed', 'unchanged'] as const) {
    test('C06 buffered ' + kind + ' checks ' + change + ' profile before IPC', async t => {
      const f = await fixture(t);
      const request = f[kind]();
      assert.equal(f.owner.status, 'starting');
      if (change === 'locked') f.profile.locked = true;
      if (change === 'changed') f.profile.model = 'replacement';
      if (change !== 'unchanged') await f.host.invalidate();
      assert.deepEqual(await f.receive(), change === 'unchanged' ? [request] : []);
    });
  }
}

for (const reenable of [false, true]) {
  test('C06 disabling auto-resume revokes its buffered request, re-enable=' + reenable, async t => {
    const f = await fixture(t);
    f.quota();
    assert.equal(f.owner.status, 'starting');
    f.prefs.autoResumeQuota = false;
    f.app.quota.disable();
    f.prefs.autoResumeQuota = reenable;
    assert.deepEqual(await f.receive(), []);
  });
}

test('C06 resuming a schedule does not authorize an earlier buffered run', async t => {
  const f = await fixture(t);
  const prior = f.schedule();
  const id = f.owner.id;
  assert.equal(f.owner.status, 'starting');
  for (const op of ['pause', 'resume'] as const) f.app.chats.act({ type: 'chatSchedule', id, op });
  assert.deepEqual(await f.receive(), []);
  // The original unconfirmed send must be resolved before a new explicit catch-up.
  f.host.dequeue(id, prior);
  const token = f.app.chats.list()[0].catchUpToken;
  assert.ok(token);
  f.app.chats.act({ type: 'chatSchedule', id, op: 'catchUp', catchUpToken: token });
  const current = f.app.schedule.describe('chat:' + id)!.activeRun!.id;
  assert.notEqual(current, prior);
  assert.deepEqual(await f.receive(), [current]);
});

for (const change of ['asleep', 'wake', 'close', 'stop', 'revoke', 'lock', 'unchanged']) {
  test('C06 legacy idle-parent report rechecks ' + change + ' before IPC', async t => {
    const f = await fixture(t);
    const delivery = await f.legacy();
    assert.equal(f.owner.status, 'starting');
    if (change === 'asleep' || change === 'wake') f.app.suspend();
    if (change === 'wake') f.app.resume();
    if (change === 'close') f.app.close();
    if (change === 'stop') f.host.stop(f.owner.id);
    if (change === 'revoke') f.host.extension.invalidateReports!(f.owner.id);
    if (change === 'lock') f.profile.locked = true;
    assert.deepEqual(await f.receive(), change === 'unchanged' ? [delivery] : []);
  });
}
