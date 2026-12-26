import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { Coordinator } from '../src/pi/coordinator';
import { PiHost } from '../src/pi/host';
import { authorityTables, authorityTriggers } from '../src/pi/wait-authority';
import { waitLedgerTables, waitLedgerTriggers } from '../src/pi/wait-ledger';
import { spawnLedgerTables, spawnLedgerTriggers } from '../src/pi/spawn-ledger';
import { runProgressTables, runProgressTriggers } from '../src/pi/run-progress-store';
import type { Settings } from '../src/pi/shared';
import type { ToWorker } from '../src/pi/wire';

const settings: Settings = {
  profiles: [{ id: 'test', model: 'synthetic', baseUrl: '', locked: false, active: true }],
  permission: 'ask',
  defaultMode: 'followUp',
  webProvider: 'duckduckgo',
  webConfigured: false,
};

async function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'friend-wait-admit-')));
  const host = new PiHost(
    dir,
    '',
    {
      ready: Promise.resolve(),
      get: () => structuredClone(settings),
      model() {
        throw Error('No provider calls in admission tests');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  const app = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions, Date.now);
  await app.start();
  const { catalog } = host;
  const { db } = catalog;
  const s = catalog.create(settings, { title: 'Temporary root' });
  const outgoing: ToWorker[] = [];
  // Keep the actual catalog transaction, grant checks and pre-IPC buffer.
  // No Pi child process or credentials are needed for admission.
  const runner = {
    outgoing,
    ready: false,
    revision: 0,
    remotes: new Map(),
    messages: [],
    callbacks: new Map(),
    pending: new Map(),
    questionTimers: new Map(),
  };
  Reflect.set(host, 'open', () => runner);
  const send = (id: string, grant = false, mode: 'followUp' | 'steer' = 'followUp') =>
    host.send({
      type: 'send',
      id: s.id,
      requestId: id,
      text: 'PRIVATE_BODY 重开后只读汇总',
      mode,
      ...(grant && { waitSummary: true }),
    });
  const grants = () => db.prepare('SELECT * FROM pi_wait_grants').all();
  const following = () => db.prepare('SELECT * FROM pi_wait_followups ORDER BY rowid').all();
  t.after(async () => {
    app.close();
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { s, host, app, catalog, db, send, grants, following, outgoing };
}

test('C05 a production dispatch must supply the actual parent call even when an extension omits metadata', async t => {
  const f = await setup(t);
  const args = { title: 'check', prompt: 'verify' };
  const signal = new AbortController().signal;
  const before = [...f.catalog.sessions.keys()];
  const dispatch = f.host.extension.call!;
  await assert.rejects(Reflect.apply(dispatch, f.host.extension, [f.s, 'spawn_agent', args, signal]));
  // Set a nonempty path without launching anything. Only the admission
  // callback is exercised, and the workerless test adapter cannot be used.
  Reflect.set(f.host, 'workerPath', join(f.host.root, 'unused-worker.mjs'));
  await assert.rejects(f.app.agents.call(f.s, 'spawn_agent', args, signal));
  assert.deepEqual([...f.catalog.sessions.keys()], before);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM commands').get()?.n, 0);
  assert.deepEqual(f.outgoing, []);
});

test('C01 prompt, repeated request and a queued message cannot grant or upgrade an older input', async (t) => {
  const f = await setup(t);
  f.send('plain');
  assert.equal(f.grants().length, 0);
  assert.throws(() => f.send('later', true));
  assert.ok(!f.catalog.has('later', f.s.id));
  f.catalog.mark('plain', f.s.id, 'consumed', 'original');
  f.s.status = 'idle';
  f.send('plain', true);
  assert.equal(f.grants().length, 0);
  assert.equal(f.outgoing.length, 1);
});

test('C01 a grant and two identical followUps retain three exact operations, never raw contents', async (t) => {
  const f = await setup(t);
  f.send('original', true);
  f.send('u1');
  f.send('u2');
  const [g] = f.grants();
  assert.equal(g.revoked, 0);
  assert.equal(g.epoch, f.app.recovery.epoch);
  assert.equal(g.turn, 'original');
  const q = f.following();
  assert.deepEqual(
    q.map((r) => r.request),
    ['u1', 'u2'],
  );
  const operations = [g.operation, ...q.map((r) => r.operation)];
  assert.equal(new Set(operations).size, 3);
  assert.deepEqual(
    operations,
    f.db
      .prepare('SELECT operation_id FROM pi_input_handoffs ORDER BY rowid')
      .all()
      .map((r) => r.operation_id),
  );
  assert.doesNotMatch(JSON.stringify([g, q]), /PRIVATE_BODY|重开后|Temporary root|synthetic|workspaces/);
  assert.ok(f.outgoing.every((i) => !('waitSummary' in i) && !('durableWait' in i)));
  f.catalog.interrupted(f.s.id);
  assert.equal(f.grants()[0].revoked, 0);
  assert.equal(f.catalog.mark('u1', f.s.id, 'discarded'), true);
  assert.equal(f.grants()[0].revoked, 1);
  f.catalog.forget(f.s.id);
  assert.equal(f.grants().length + f.following().length, 0);
});

for (const reason of ['stop', 'steer', 'revoked', 'edited', 'followUp received', 'removed'] as const)
  test('C04 release or revoke the original wait right on ' + reason, async (t) => {
    const f = await setup(t);
    f.send('original', true);
    f.send('second');
    if (reason === 'stop') f.host.stop(f.s.id);
    if (reason === 'steer') f.send('new-scope', false, 'steer');
    if (reason === 'revoked') f.host.extension.invalidateReports!(f.s.id);
    if (reason === 'edited')
      f.db
        .prepare(
          `INSERT INTO pi_input_handoffs(sid,request_id,revision,operation_id,action,phase)
    VALUES(?,'second',2,'edit-test','edit','editing')`,
        )
        .run(f.s.id);
    if (reason === 'followUp received') f.catalog.mark('second', f.s.id, 'consumed', 'new-user-entry');
    if (reason === 'removed') f.db.prepare("DELETE FROM commands WHERE id='second'").run();
    assert.ok(f.grants().every((g) => g.revoked === 1));
    assert.equal(f.outgoing.filter((c) => c.type === 'send' && c.internal).length, 0);
  });

for (const context of [
  'plan',
  'managed',
  'detached',
  'archived',
  'later',
  'queued',
  'internal',
  'asleep',
] as const)
  test('C01 no grant or orphan command for ' + context, async (t) => {
    const f = await setup(t);
    const { s } = f;
    if (context === 'plan') s.workMode = 'plan';
    if (context === 'managed') s.managed = true;
    if (context === 'detached') s.detachedAssignment = true;
    if (context === 'archived') s.archived = true;
    if (context === 'later') s.status = 'interrupted';
    if (context === 'queued')
      f.catalog.admit(s, {
        id: 'other',
        mode: 'followUp',
        text: 'existing',
        attachments: [],
        status: 'queued',
      });
    if (context === 'asleep') f.app.suspend();
    if (context === 'internal')
      assert.throws(() =>
        f.host.send(
          { type: 'send', id: s.id, text: 'x', requestId: 'turn', waitSummary: true },
          undefined,
          true,
        ),
      );
    else assert.throws(() => f.send('turn', true));
    assert.equal(f.grants().length, 0);
    assert.equal(f.catalog.has('turn', s.id), false);
    assert.equal(f.db.prepare("SELECT * FROM pi_input_handoffs WHERE request_id='turn'").get(), undefined);
    assert.deepEqual(f.outgoing, []);
  });

test('C01 an aborted transaction cannot revoke a valid original grant or change the queue', async (t) => {
  const f = await setup(t);
  f.send('original', true);
  const grants = f.grants();
  f.db.exec(
    "CREATE TRIGGER reject_save BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'test error'); END",
  );
  assert.throws(() => f.send('steer', false, 'steer'), /test error/);
  f.db.exec('DROP TRIGGER reject_save');
  assert.deepEqual(f.grants(), grants);
  assert.deepEqual(
    f.catalog.queue(f.s.id).map((q) => q.id),
    ['original'],
  );
  assert.equal(f.outgoing.length, 1);
});

const tables = [...authorityTables, ...waitLedgerTables, ...spawnLedgerTables, ...runProgressTables];
const triggers = [
  ...authorityTriggers,
  ...waitLedgerTriggers,
  ...spawnLedgerTriggers,
  ...runProgressTriggers,
];

test('C05 a v2 profile gains no inferred grant or replay, and v3 cleanup is part of its fingerprint', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-execution-v2-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = new PiCatalog(root);
  const s = first.create(settings, { title: 'Old chat' });
  first.admit(s, {
    id: 'user-message',
    mode: 'followUp',
    text: '重开后只读汇总',
    attachments: [],
    status: 'queued',
  });
  const versions = first.db
    .prepare('SELECT * FROM pi_execution_migrations WHERE version<3 ORDER BY version')
    .all();
  assert.deepEqual(
    versions.map((v) => v.version),
    [1, 2],
  );
  // Remove only the fixture's new structures to replay the v2 -> v3 migration.
  for (const name of triggers) first.db.exec('DROP TRIGGER ' + name);
  for (const name of tables) first.db.exec('DROP TABLE ' + name);
  first.db.exec('DELETE FROM pi_execution_migrations WHERE version=3');
  first.close();
  for (let i = 0; i < 2; i++) {
    const next = new PiCatalog(root);
    try {
      assert.equal(next.queue(s.id)[0].status, 'uncertain');
      assert.equal(next.queue(s.id)[0].id, 'user-message');
      assert.deepEqual(
        next.db.prepare('SELECT * FROM pi_execution_migrations WHERE version<3 ORDER BY version').all(),
        versions,
      );
      for (const name of tables)
        assert.equal(next.db.prepare('SELECT count(*) AS n FROM ' + name).get()?.n, 0);
      if (i) next.db.exec('DROP TRIGGER pi_wait_forget_session');
    } finally {
      next.close();
    }
  }
  assert.throws(() => new PiCatalog(root), /安全打开/);
});
