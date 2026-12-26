import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { migrateExecution, type ExecutionMigration } from '../src/pi/durable-storage';
import {
  installWaitLedger, WaitLedger, waitLedgerTables, waitLedgerTriggers,
  type WaitInput, type WaitRecord, type WaitSignal,
} from '../src/pi/wait-ledger';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const a = { child: 'one', request: 'request-1' };
const b = { child: 'two', request: 'request-2' };
const c = { child: 'three', request: 'request-3' };
const input = (patch?: Partial<WaitInput>): WaitInput => ({
  owner: 'parent', turn: 'user', callId: 'call', epoch: 'first-host', policy: 'single',
  scope: hash('trusted-original-branch'), collect: true, authorized: true,
  created: 100, deadline: 200, targets: [a], ...patch,
});
const fact = (w: WaitRecord, target = a, patch?: Partial<WaitSignal>): WaitSignal => ({
  ...target, source: 'child', key: hash([w.id, target.child, target.request]), scope: w.scope,
  at: 110, status: 'idle', ref: hash(['entry', target.request]), ...patch,
});
const base = (db: DatabaseSync) => db.exec(`
  CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,sid TEXT NOT NULL);
`);
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  base(db);
  installWaitLedger(db);
  t.after(() => db.close());
  const waits = new WaitLedger(db);
  const count = (name: string) => Number(db.prepare('SELECT COUNT(*) AS n FROM ' + name).get()?.n);
  const ready = (patch?: Partial<WaitInput>) => {
    const w = waits.register(input(patch));
    return waits.settle(w.id, fact(w), 110).record!;
  };
  return { db, waits, count, ready };
}

test('C01 replay keeps the original grant, absolute deadline, epoch and target order', t => {
  const { waits, db } = fixture(t);
  const w = waits.register(input({ policy: 'all', targets: [a, b], authorized: false }));
  const same = waits.register(input({ policy: 'all', targets: [a, b], epoch: 'second-host',
    authorized: true, created: 150, deadline: 250 }));
  assert.deepEqual(same, w);
  const partial = waits.settle(w.id, fact(w, b), 120);
  assert.equal(partial.outcome, 'accepted');
  assert.deepEqual(partial.record?.ready, ['two']);
  assert.equal(partial.record?.state, 'waiting');
  const changes = () => db.prepare('SELECT total_changes() n').get()!.n;
  const before = changes();
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(waits.open(a.child), [partial.record]);
    assert.deepEqual(waits.records('parent'), [partial.record]);
    assert.equal(waits.open(c.child).length, 0);
    waits.get(w.id)!.targets.pop();
  }
  assert.equal(changes(), before);
  const done = waits.settle(w.id, fact(w, a), 121).record!;
  assert.deepEqual(done.ready, ['one', 'two']);
  assert.equal(done.state, 'ready');
  assert.equal(done.admission, 'none');
  assert.equal(done.delivery, undefined);
  assert.equal(waits.claim(w.id, 'second-host', 130), undefined);
  assert.deepEqual(waits.open(), []);
  const next = waits.register(input({ turn: 'next-turn', created: 151 }));
  assert.notEqual(next.id, w.id);
  assert.deepEqual(waits.records('parent').map(r => r.id), [next.id, w.id]);
  assert.deepEqual(waits.records('elsewhere'), []);
});

test('C01 malformed targets and conflicting re-registration cannot rebind the original wait', t => {
  const { waits, count } = fixture(t);
  const first = waits.register(input());
  for (const patch of [
    { scope: hash('changed') }, { collect: false }, { policy: 'any' }, { targets: [b] },
    { targets: [{ ...a, request: 'new' }] }, { targets: [a, b] },
    { policy: 'all', targets: [a, a] }, { targets: [] }, { policy: 'all', targets: [a, { ...b, request: a.request }] },
    { policy: 'all', targets: Array.from({ length: 65 }, (_, i) => ({ child: 'c' + i, request: 'r' + i })) },
    { targets: [{ child: 'parent', request: 'loop' }] }, { scope: 'untrusted' },
    { created: NaN }, { deadline: 99 }, { deadline: Infinity }, { deadline: 100.25 },
    { authorized: 'true' }, { owner: '/not-an-opaque-id' },
    { callId: 'another', targets: new Array(1) },
  ]) assert.throws(() => waits.register(input(patch as Partial<WaitInput>)), /等待/);
  assert.equal(count('pi_waits'), 1);
  assert.deepEqual(waits.get(first.id), first);
});

test('C01 outer rollback and a partially failed inner registration leave no half-written wait', t => {
  const { db, waits, count } = fixture(t);
  db.exec("CREATE TEMP TRIGGER stop_two BEFORE INSERT ON pi_wait_targets WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'cut'); END");
  db.exec('BEGIN IMMEDIATE');
  db.exec("INSERT INTO sessions VALUES('parent')");
  assert.throws(() => waits.register(input({ policy: 'all', targets: [a, b] })), /cut/);
  assert.equal(count('pi_waits'), 0);
  assert.equal(count('sessions'), 1);
  const w = waits.register(input());
  const offered = waits.settle(w.id, fact(w), 110).record!;
  assert.equal(offered.admission, 'offered');
  assert.ok(waits.claim(w.id, 'worker', 112));
  db.exec('ROLLBACK');
  for (const name of waitLedgerTables) assert.equal(count(name), 0);
});

test('C02 genuine early result wins once, repeated observations are passive and conflicts survive without payloads', t => {
  const { db, waits, count } = fixture(t);
  const w = waits.register(input());
  const early = fact(w, a, { at: 50 });
  const first = waits.settle(w.id, early, 100);
  assert.equal(first.outcome, 'accepted');
  assert.equal(first.record?.settledAt, 100);
  assert.equal(first.record?.admission, 'offered');
  assert.equal(waits.settle(w.id, { ...early, at: 102 }, 102).outcome, 'duplicate');
  const bad = { ...early, ref: hash('NOT_STORED') };
  for (let i = 0; i < 3; i++) assert.equal(waits.settle(w.id, bad, 102).outcome, 'conflict');
  assert.equal(count('pi_wait_conflicts'), 1);
  assert.equal(waits.settle(w.id, { ...early, status: 'failed' }, 105).outcome, 'conflict');
  assert.equal(waits.settle(w.id, { ...early, key: hash(['alternative']) }, 106).outcome, 'conflict');
  assert.equal(count('pi_wait_conflicts'), 3);
  assert.deepEqual(waits.get(w.id), first.record);
  assert.deepEqual(waits.facts(w.id), [{ ...a, ref: early.ref, at: 50, status: 'idle' }]);
  const other = waits.register(input({ callId: 'other' }));
  assert.equal(waits.settle(other.id, early, 120).outcome, 'conflict');
  assert.deepEqual(waits.get(other.id), other);
  assert.equal(waits.settle(other.id, fact(other), 121).outcome, 'accepted');
  assert.equal(count('pi_wait_signals'), 2);
  const dump = () => JSON.stringify(waitLedgerTables.map(name => db.prepare('SELECT * FROM ' + name).all()));
  waits.hold(w.id, 'PRIVATE_MESSAGE /synthetic/private/secrets');
  assert.equal(waits.get(w.id)?.holdReason, 'unverified');
  assert.doesNotMatch(dump(), /PRIVATE_MESSAGE|NOT_STORED|synthetic|secrets|alternative/);
});

test('C02 unknown source, off-scope target, malformed and future facts do not consume a key', t => {
  const { waits, count } = fixture(t);
  const w = waits.register(input({ policy: 'all', targets: [a, b] }));
  const e = fact(w);
  for (const patch of [
    { source: 'user' }, { source: 'timer' }, { source: 'approval' }, { key: '' }, { ref: '' },
    { ref: 'arbitrary text' }, { ref: hash('a').slice(1) }, { status: 'running' }, { at: 121 },
    { at: -1 }, { at: 1.2 }, { at: NaN }, { at: Infinity }, { scope: hash('unrelated') },
    { child: 'third' }, { child: b.child }, { request: b.request }, { request: 'late' },
    { payload: 'unsafe body' },
  ]) assert.equal(waits.settle(w.id, { ...e, ...patch } as WaitSignal, 120).outcome, 'rejected');
  assert.equal(waits.settle('missing', e, 120).outcome, 'rejected');
  assert.equal(waits.settle(w.id, { ...e, at: 80 }, 90).outcome, 'rejected');
  assert.equal(count('pi_wait_signals'), 0);
  assert.equal(count('pi_wait_conflicts'), 0);
  assert.equal(waits.settle(w.id, e, 121).outcome, 'accepted');
  assert.equal(waits.settle(w.id, fact(w, b, { key: e.key }), 122).outcome, 'conflict');
  assert.deepEqual(waits.get(w.id)!.ready, [a.child]);
});

test('C03 ANY chooses the first valid terminal, ALL retains each status, pending never offers a report', t => {
  const { waits } = fixture(t);
  const any = waits.register(input({ policy: 'any', targets: [a, b] }));
  const all = waits.register(input({ policy: 'all', targets: [a, b, c], callId: 'all' }));
  const pending = waits.register(input({ policy: 'all', targets: [a, b], callId: 'pending' }));
  const first = waits.settle(any.id, fact(any, b), 121).record!;
  assert.equal(first.state, 'ready');
  assert.deepEqual(first.ready, [b.child]);
  assert.equal(waits.settle(any.id, fact(any), 122).outcome, 'closed');
  assert.deepEqual(waits.get(any.id), first);
  assert.equal(waits.settle(all.id, fact(all, b), 124).record?.state, 'waiting');
  assert.equal(waits.settle(all.id, fact(all, c, { status: 'interrupted' }), 125).record?.state, 'waiting');
  const done = waits.settle(all.id, fact(all, a, { status: 'failed' }), 126).record!;
  assert.deepEqual(done.ready, [a.child, b.child, c.child]);
  assert.deepEqual(waits.facts(all.id).map(item => item.status), ['failed', 'idle', 'interrupted']);
  assert.equal(done.state, 'ready');
  assert.notEqual(done.delivery, first.delivery);
  waits.settle(pending.id, fact(pending, a), 127);
  const attention = waits.settle(pending.id, fact(pending, b, { status: 'pending' }), 128).record!;
  assert.equal(attention.state, 'pending');
  assert.deepEqual(attention.ready, [a.child]);
  assert.equal(attention.delivery, undefined);
  assert.equal(waits.claim(pending.id, 'later', 130), undefined);
  assert.deepEqual(waits.get(pending.id), attention);
});

test('C03 duplicate and out-of-order admissions require the exact delivery and a single claim', t => {
  const { waits, ready, db } = fixture(t);
  const w = ready();
  const id = w.id, delivery = w.delivery!;
  assert.equal(waits.mark(id, delivery, 'received'), false);
  assert.equal(waits.mark(id, delivery, 'sent'), false);
  assert.equal(waits.claim(id, 'next', 109), undefined);
  const claim = waits.claim(id, 'next', 111)!;
  assert.equal(claim.epoch, w.epoch);
  assert.equal(claim.claimEpoch, 'next');
  assert.equal(waits.claim(id, 'again', 112), undefined);
  assert.equal(waits.reoffer(id, 'wrong'), false);
  assert.equal(waits.reoffer(id, delivery), true);
  assert.equal(waits.reoffer(id, delivery), false);
  assert.equal(waits.claim(id, 'new', 114)?.delivery, delivery);
  db.prepare('INSERT INTO commands VALUES(?,?)').run(delivery, w.owner);
  assert.equal(waits.reoffer(id, delivery), false);
  assert.equal(waits.mark(id, 'wrong', 'sent'), false);
  assert.equal(waits.mark(id, delivery, 'sent'), true);
  assert.equal(waits.mark(id, delivery, 'sent'), false);
  assert.equal(waits.reoffer(id, delivery), false);
  assert.equal(waits.mark(id, delivery, 'received'), true);
  assert.equal(waits.mark(id, delivery, 'received'), false);
  waits.hold(id, 'invalid');
  assert.equal(waits.get(id)?.admission, 'received');
  assert.deepEqual(waits.open(), []);
});

test('C03 no offer without both explicit authorization and collection, no status inference from a later input', t => {
  const { waits, ready } = fixture(t);
  for (const [n, patch] of [{ collect: false }, { authorized: false }, { authorized: false, collect: false }].entries()) {
    const w = ready({ ...patch, callId: 'call-' + n });
    assert.equal(w.admission, 'none');
    assert.equal(w.delivery, undefined);
    assert.equal(waits.claim(w.id, 'reopened', 120), undefined);
  }
  assert.deepEqual(waits.open(), []);
});

test('C04 the deadline wins at equality even if an old signal is delivered first or the clock rolls back', t => {
  const { waits } = fixture(t);
  for (const [n, at] of [180, 200, 201].entries()) {
    const w = waits.register(input({ callId: 'boundary-' + n }));
    const late = waits.settle(w.id, fact(w, a, { at }), Math.max(200, at));
    assert.equal(late.outcome, 'closed');
    assert.equal(late.record?.state, 'timeout');
    assert.equal(late.record?.settledAt, 200);
    assert.equal(waits.settle(w.id, fact(w, a), 190).outcome, 'closed');
    assert.equal(waits.facts(w.id).length, 0);
    assert.equal(waits.claim(w.id, 'new', 190), undefined);
  }
  const immediate = waits.register(input({ callId: 'poll', deadline: 100 }));
  assert.equal(immediate.state, 'timeout');
  const group = waits.register(input({ callId: 'group', targets: [a, b], policy: 'all' }));
  waits.settle(group.id, fact(group, a), 130);
  assert.equal(waits.settle(group.id, fact(group, a), 200).record?.state, 'timeout');
  assert.equal(waits.settle(group.id, fact(group, b), 190).outcome, 'closed');
});

test('C04 stopping or invalidating an offered, claimed or sent wait fences it without rewriting the result', t => {
  const { waits, ready } = fixture(t);
  for (const stage of ['offered', 'claimed', 'sent'] as const) {
    const w = ready({ callId: stage });
    if (stage !== 'offered') assert.ok(waits.claim(w.id, 'boot', 112));
    if (stage === 'sent') assert.ok(waits.mark(w.id, w.delivery!, 'sent'));
    const closed = waits.finish(w.id, 'invalid', 120)!;
    assert.equal(closed.state, 'ready');
    assert.equal(closed.admission, 'held');
    assert.equal(closed.holdReason, 'invalid');
    assert.equal(closed.settledAt, w.settledAt);
    assert.equal(closed.delivery, w.delivery);
    assert.equal(waits.mark(w.id, w.delivery!, 'received'), false);
    assert.equal(waits.reoffer(w.id, w.delivery!), false);
    assert.equal(waits.claim(w.id, 'after', 130), undefined);
    assert.deepEqual(waits.finish(w.id, 'cancelled', 140), closed);
  }
  const paused = waits.register(input({ callId: 'cancel' }));
  const stopped = waits.finish(paused.id, 'cancelled', 110);
  assert.equal(waits.settle(paused.id, fact(paused), 115).outcome, 'closed');
  waits.expire(300);
  assert.deepEqual(waits.get(paused.id), stopped);
});

test('C04 expiration closes unsettled targets and unclaimed deliveries, never reschedules a sent command', t => {
  const { waits, ready } = fixture(t);
  const pending = waits.register(input({ callId: 'still-waiting' }));
  const offered = ready();
  const claimed = ready({ callId: 'claimed' });
  const sent = ready({ callId: 'sent' });
  const atDeadline = ready({ callId: 'cutoff' });
  assert.ok(waits.claim(claimed.id, 'new', 120));
  assert.ok(waits.claim(sent.id, 'new', 121));
  assert.ok(waits.mark(sent.id, sent.delivery!, 'sent'));
  assert.equal(waits.claim(atDeadline.id, 'too-late', 200), undefined);
  assert.equal(waits.claim(atDeadline.id, 'rollback', 191), undefined);
  waits.expire(199);
  assert.equal(waits.get(pending.id)?.state, 'waiting');
  waits.expire(200);
  assert.equal(waits.get(pending.id)?.state, 'timeout');
  assert.equal(waits.get(offered.id)?.admission, 'held');
  assert.equal(waits.get(claimed.id)?.admission, 'held');
  assert.equal(waits.get(sent.id)?.admission, 'sent');
  assert.equal(waits.mark(sent.id, sent.delivery!, 'received'), true);
  assert.deepEqual(waits.open(), []);
});

test('C04 missing dependent target or corrupted signal cannot accidentally make an ALL wait eligible', t => {
  const { waits, db, ready } = fixture(t);
  const all = waits.register(input({ policy: 'all', targets: [a, b] }));
  db.prepare('DELETE FROM pi_wait_targets WHERE wait_id=? AND child=?').run(all.id, a.child);
  assert.equal(waits.settle(all.id, fact(all, b), 130).outcome, 'rejected');
  assert.equal(waits.claim(all.id, 'race', 135), undefined);
  const done = ready({ callId: 'missing-fact' });
  db.prepare('DELETE FROM pi_wait_signals WHERE wait_id=?').run(done.id);
  assert.equal(waits.claim(done.id, 'race', 135), undefined);
});

for (const naming of ['owner', 'child', 'request', 'turn', 'delivery'] as const)
  test('C04 deleting ' + naming + ' cleans all related wait records without touching a different turn', t => {
    const { waits, db, ready, count } = fixture(t);
    const w = ready();
    waits.settle(w.id, fact(w, a, { ref: hash('wrong') }), 125);
    const other = waits.register(input({ owner: 'different', turn: 'next', targets: [c] }));
    if (naming === 'owner' || naming === 'child') {
      const id = naming === 'owner' ? w.owner : a.child;
      db.prepare('INSERT INTO sessions VALUES(?)').run(id);
      db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    } else {
      const id = naming === 'turn' ? w.turn : naming === 'delivery' ? w.delivery! : a.request;
      db.prepare('INSERT INTO commands VALUES(?,?)').run(id, naming === 'request' ? a.child : w.owner);
      db.prepare('DELETE FROM commands WHERE id=?').run(id);
    }
    assert.equal(waits.get(w.id), undefined);
    assert.deepEqual(waits.get(other.id), other);
    for (const [index, name] of waitLedgerTables.entries()) assert.equal(count(name), index <= 1 ? 1 : 0);
  });

test('C01 C03 real catalog and migration keep legacy schema and prevent release after even an unconfirmed A reservation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wait-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cat = new PiCatalog(dir);
  const db = cat.db;
  try {
    const migrationRows = () => db.prepare('SELECT * FROM pi_execution_migrations ORDER BY version').all();
    const before = migrationRows();
    const schema = () => db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name IN ('commands','sessions','pi_input_handoffs','pi_child_receipts') ORDER BY name").all();
    const indexes = schema();
    cat.atomic(() => installWaitLedger(db));
    installWaitLedger(db);
    assert.deepEqual(migrationRows(), before);
    assert.deepEqual(schema(), indexes);
    const waits = new WaitLedger(db);
    const w = waits.register(input());
    const result = waits.settle(w.id, fact(w), 120).record!;
    const delivery = waits.claim(w.id, 'next', 130)!.delivery!;
    db.prepare(`INSERT INTO pi_child_receipts(owner,child,request,scope,status,entry,delivery,channel)
      VALUES(?,?,?,?,'idle','entry',?,'report')`).run(w.owner, a.child, a.request, w.scope, delivery);
    assert.equal(waits.reoffer(w.id, delivery), false);
    assert.equal(result.delivery, delivery);
    waits.hold(w.id, 'uncertain');
    assert.equal(waits.mark(w.id, delivery, 'sent'), false);
  } finally { cat.close(); }
});

test('C01 independent migration v3 is idempotent, restores after failure and fails closed on a damaged cleanup trigger', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const steps: ExecutionMigration[] = [1, 2].map(version => ({
    version, tables: ['existing_' + version], install(d) { d.exec('CREATE TABLE existing_' + version + '(id TEXT)'); },
  }));
  steps.push({ version: 3, tables: waitLedgerTables, triggers: waitLedgerTriggers, install: installWaitLedger });
  const upgrade = () => migrateExecution(db, () => base(db), steps);
  upgrade();
  upgrade();
  assert.equal(db.prepare('SELECT count(*) n FROM pi_execution_migrations').get()!.n, 3);
  for (const name of [...waitLedgerTables, ...waitLedgerTriggers])
    assert.ok(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name));
  db.exec('DROP TRIGGER pi_waits_forget_command');
  assert.throws(upgrade, { code: 'FRIEND_UPGRADE_BLOCKED' });
  assert.equal(db.prepare('PRAGMA query_only').get()!.query_only, 1);
});

test('C02 an out-of-order event for another wait is rejected even before its original key has been seen', t => {
  const { waits, count } = fixture(t);
  const one = waits.register(input());
  const two = waits.register(input({ callId: 'another' }));
  assert.equal(waits.settle(two.id, fact(one), 121).outcome, 'rejected');
  assert.equal(waits.settle(two.id, fact(two, a, { key: hash(['not-issued']) }), 122).outcome, 'rejected');
  assert.equal(count('pi_wait_signals'), 0);
  assert.equal(count('pi_wait_conflicts'), 0);
  assert.deepEqual(waits.get(two.id), two);
  assert.equal(waits.settle(one.id, fact(one), 123).outcome, 'accepted');
  assert.equal(waits.settle(two.id, fact(two), 124).outcome, 'accepted');
});

test('C04 clock reversal cannot backdate an ALL settlement ahead of a previously accepted dependency', t => {
  const { waits } = fixture(t);
  const w = waits.register(input({ policy: 'all', targets: [a, b] }));
  assert.equal(waits.settle(w.id, fact(w, a, { at: 145 }), 150).outcome, 'accepted');
  assert.equal(waits.settle(w.id, fact(w, b), 125).outcome, 'rejected');
  assert.equal(waits.claim(w.id, 'time-travel', 135), undefined);
  assert.equal(waits.settle(w.id, fact(w, b), 160).record?.settledAt, 160);
  assert.ok(waits.claim(w.id, 'real-time', 161));
});
