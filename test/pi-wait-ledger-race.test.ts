import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiCatalog } from '../src/pi/catalog';
import { databaseFile } from '../src/pi/profile-location';
import { installWaitLedger, WaitLedger, waitLedgerTables, waitLedgerTriggers, type WaitSignal } from '../src/pi/wait-ledger';
import type { LedgerJob, LedgerReport } from './pi-wait-ledger-process';

const entry = fileURLToPath(new URL('./pi-wait-ledger-process.ts', import.meta.url));
const evidence = process.env.FRIEND_WAIT_LEDGER_EVIDENCE;
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const a = { child: 'child-a', request: 'request-a' }, b = { child: 'child-b', request: 'request-b' };

function fixture(t: TestContext, policy: 'single' | 'all' | 'any' = 'single') {
  const dir = realpathSync.native(mkdtempSync(join(evidence ?? tmpdir(), 'wait-ledger-')));
  if (!evidence) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalog = new PiCatalog(dir);
  const db = catalog.db;
  installWaitLedger(db);
  for (const [sid, id] of [['owner', 'turn'], [a.child, a.request], [b.child, b.request]])
    db.prepare("INSERT INTO commands VALUES(?,?,10,'consumed',NULL)").run(id, sid);
  const waits = new WaitLedger(db);
  const record = waits.register({
    owner: 'owner', turn: 'turn', callId: 'wait-call', scope: hash(['verified']), epoch: 'original',
    policy, collect: true, authorized: true, created: 100, deadline: 300, targets: policy === 'single' ? [a] : [a, b],
  });
  const fact = (target: typeof a): WaitSignal => ({
    ...target, source: 'child', scope: record.scope, status: 'idle', at: 80,
    key: hash([record.id, target.child, target.request]), ref: hash([target.request, 'stable-entry']),
  });
  const input = (tag: string, action: LedgerJob['action'], extra?: Partial<LedgerJob>): LedgerJob =>
    ({ tag, action, id: record.id, now: 150, ...extra });
  const read = (job: LedgerJob): LedgerReport => JSON.parse(readFileSync(join(dir, job.tag + '.json'), 'utf8'));
  const args = (job: LedgerJob) => [dir, JSON.stringify(job)];
  const env = { HOME: dir, PATH: process.env.PATH };
  const exit = (job: LedgerJob, code: number | null, signal: string | null, stderr: string) => {
    writeFileSync(join(dir, job.tag + '.exit.json'), JSON.stringify({ signal, code }) + '\n');
    if (job.cut) assert.equal(signal, 'SIGKILL', stderr);
    else assert.equal(code, 0, stderr);
    return read(job);
  };
  const run = (job: LedgerJob) => {
    const child = spawnSync(process.execPath, ['--import', 'tsx', entry, ...args(job)],
      { env, timeout: 20_000, encoding: 'utf8' });
    if (child.error) throw child.error;
    return exit(job, child.status, child.signal, child.stderr);
  };
  const race = async (jobs: LedgerJob[]) => {
    const actors = jobs.map(job => {
      const child = fork(entry, args(job), {
        execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], timeout: 30_000,
      });
      let stderr = '';
      child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const ready = once(child, 'message', { signal: AbortSignal.timeout(25_000) });
      const done = once(child, 'exit');
      return { child, ready, done, capture: (code: number | null, sig: string | null) => exit(job, code, sig, stderr) };
    });
    try {
      const statuses = await Promise.all(actors.map(actor => actor.ready));
      assert.ok(statuses.every(([value]) => value === 'ready'));
      for (const actor of actors) actor.child.send('go');
      return await Promise.all(actors.map(async actor => {
        const [code, signal] = await actor.done;
        return actor.capture(code, signal);
      }));
    } finally {
      for (const actor of actors)
        if (actor.child.exitCode === null && actor.child.signalCode === null) actor.child.kill('SIGKILL');
    }
  };
  const twice = (name: string, action: LedgerJob['action'] = 'observe') => {
    const r1 = run(input(name + '-1', action, { now: 175 }));
    const r2 = run(input(name + '-2', action, { now: 180 }));
    assert.notEqual(r1.pid, r2.pid);
    assert.deepEqual(r1.wait, r2.wait);
    assert.equal(r1.localWrites, r2.localWrites);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    t.diagnostic(JSON.stringify({ name, id: record.id, delivery: r2.wait?.delivery,
      state: r2.wait?.state, admission: r2.wait?.admission, confirmed: r2.wait?.ready.length,
      localWrites: r2.localWrites, commands: r2.commands.length, receipts: r2.events.filter(e => e.entry_id).length }));
    return r2;
  };
  t.after(() => catalog.close());
  return { db, dir, waits, record, fact, input, run, race, twice };
}

test('C01 C02 C03 a killed partial ALL survives two opens, then simultaneous duplicate signals and claims send once', async t => {
  const f = fixture(t, 'all');
  const before = f.run(f.input('partial', 'settle', { signal: f.fact(b), cut: 'fact' }));
  assert.equal(before.inTransaction, false);
  const held = f.twice('waiting');
  assert.equal(held.wait?.deadline, f.record.deadline);
  assert.deepEqual(held.wait?.ready, [b.child]);
  assert.equal(held.localWrites, 0);
  const attempts = await f.race(Array.from({ length: 4 }, (_, n) =>
    f.input('same-' + n, 'claim', { signal: f.fact(a) })));
  assert.equal(attempts.filter(r => r.outcome === 'accepted').length, 1);
  assert.equal(attempts.filter(r => r.outcome === 'duplicate').length, 3);
  assert.equal(attempts.filter(r => r.won).length, 1);
  const final = f.twice('completed', 'recover');
  assert.equal(final.wait?.admission, 'received');
  assert.equal(final.localWrites, 1);
  assert.equal(final.commands.length, 1);
  assert.equal(final.facts.length, 2);
  assert.deepEqual(final.wait?.ready, [a.child, b.child]);
});

test('C02 C03 a simultaneous same-key conflict preserves the winner and is never a second wake', async t => {
  const f = fixture(t);
  const first = f.fact(a);
  const results = await f.race([
    f.input('first-event', 'settle', { signal: first }),
    f.input('changed-event', 'settle', { signal: { ...first, ref: hash(['different']) } }),
  ]);
  assert.deepEqual(results.map(r => r.outcome).sort(), ['accepted', 'conflict']);
  const after = f.twice('conflict');
  assert.equal(after.conflicts, 1);
  assert.equal(after.facts.length, 1);
  assert.equal(after.facts[0].ref, results.find(r => r.outcome === 'accepted')!.facts[0].ref);
  assert.equal(after.localWrites, 0);
  assert.equal(after.wait?.admission, 'offered');
});

test('C03 two distinct first-finishers compete for ANY, only one wins the slot and receives the report', async t => {
  const f = fixture(t, 'any');
  const results = await f.race([a, b].map(target => f.input(target.child, 'claim', { signal: f.fact(target) })));
  assert.deepEqual(results.map(r => r.outcome).sort(), ['accepted', 'closed']);
  const after = f.twice('any', 'recover');
  assert.equal(after.facts.length, 1);
  assert.equal(after.localWrites, 1);
  assert.equal(after.wait?.admission, 'received');
});

test('C04 expire, completion and cancellation at the deadline have a deterministic winner', async t => {
  const f = fixture(t);
  const now = f.record.deadline;
  await f.race([
    f.input('expiry', 'expire', { now }), f.input('stop', 'stop', { now }),
    f.input('signal', 'claim', { now, signal: { ...f.fact(a), at: now } }),
  ]);
  const after = f.twice('tie', 'recover');
  assert.equal(after.wait?.state, 'timeout');
  assert.equal(after.wait?.settledAt, now);
  assert.equal(after.facts.length, 0);
  assert.equal(after.localWrites, 0);
});

test('C04 stop before dispatch fences a concurrent valid signal regardless of scheduling', async t => {
  const f = fixture(t);
  await f.race([
    f.input('stop', 'stop'),
    f.input('signal', 'settle', { signal: f.fact(a) }),
  ]);
  const result = f.twice('cancelled', 'recover');
  assert.ok(result.wait?.state === 'cancelled' || (result.wait?.state === 'ready' && result.wait.admission === 'held'));
  assert.equal(result.localWrites, 0);
  assert.equal(result.commands.length, 0);
});

for (const cut of ['fact', 'claim', 'before-commit', 'admitted', 'effect', 'receipt'] as const)
  test('C01 C04 SIGKILL at ' + cut + ' followed by two independent app connections', t => {
    const f = fixture(t);
    const before = f.run(f.input(cut, 'claim', { signal: f.fact(a), cut }));
    const recovery = f.twice('reopen-' + cut, 'recover');
    assert.equal(recovery.wait?.delivery, before.wait?.delivery);
    assert.equal(recovery.wait?.epoch, 'original');
    assert.equal(recovery.commands.length, 1);
    const ambiguous = cut === 'admitted' || cut === 'effect';
    assert.equal(recovery.localWrites, cut === 'admitted' ? 0 : 1);
    assert.equal(recovery.wait?.admission, ambiguous ? 'held' : 'received');
    assert.equal(recovery.events[0].entry_id, ambiguous ? null : 'synthetic-parent-entry');
    assert.equal(before.inTransaction, cut === 'before-commit');
  });

test('C01 killed ledger installation rolls back all new DDL and two clean boots preserve the old profile', t => {
  const dir = realpathSync.native(mkdtempSync(join(evidence ?? tmpdir(), 'wait-migration-')));
  if (!evidence) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = databaseFile(dir);
  const original = new DatabaseSync(file);
  original.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE commands(id TEXT PRIMARY KEY, sid TEXT); INSERT INTO sessions VALUES('legacy')");
  original.close();
  const job: LedgerJob = { tag: 'migration', id: 'none', now: 150, action: 'migration', cut: 'migration' };
  const child = spawnSync(process.execPath, ['--import', 'tsx', entry, dir, JSON.stringify(job)],
    { env: { HOME: dir, PATH: process.env.PATH }, timeout: 20_000, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const seen = JSON.parse(readFileSync(join(dir, 'migration.json'), 'utf8'));
  assert.equal(seen.inTransaction, true);
  for (const name of [...waitLedgerTables, ...waitLedgerTriggers])
    assert.ok(seen.schema.some((row: { name: string }) => row.name === name));
  writeFileSync(join(dir, 'migration.exit.json'), JSON.stringify({ signal: child.signal }) + '\n');
  for (let pass = 0; pass < 2; pass++) {
    const db = new DatabaseSync(file);
    try {
      const exists = (name: string) => !!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name);
      if (!pass) for (const name of [...waitLedgerTables, ...waitLedgerTriggers]) assert.equal(exists(name), false);
      db.exec('BEGIN IMMEDIATE');
      installWaitLedger(db);
      db.exec('COMMIT');
      for (const name of [...waitLedgerTables, ...waitLedgerTriggers]) assert.ok(exists(name));
      assert.equal(db.prepare('SELECT id FROM sessions').get()!.id, 'legacy');
      assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    } finally { db.close(); }
  }
});
