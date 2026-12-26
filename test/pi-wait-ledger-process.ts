import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databaseFile } from '../src/pi/profile-location';
import { installWaitLedger, WaitLedger, type WaitSignal } from '../src/pi/wait-ledger';

export interface LedgerJob {
  tag: string;
  id: string;
  now: number;
  signal?: WaitSignal;
  action: 'observe' | 'settle' | 'claim' | 'stop' | 'expire' | 'recover' | 'migration';
  cut?: 'migration' | 'fact' | 'claim' | 'before-commit' | 'admitted' | 'effect' | 'receipt';
}

const dir = process.argv[2];
const job: LedgerJob = JSON.parse(process.argv[3]);
const db = new DatabaseSync(databaseFile(dir));
db.exec('PRAGMA busy_timeout=10000; PRAGMA synchronous=FULL');
const waits = new WaitLedger(db);
const sink = join(dir, 'local-receiver.jsonl');
let outcome: string | undefined;
let won = false;
const report = () => ({
  pid: process.pid, at: Date.now(), operation: job.action, cut: job.cut, outcome, won,
  inTransaction: db.isTransaction,
  wait: waits.get(job.id), facts: waits.facts(job.id),
  commands: db.prepare('SELECT id,state FROM commands WHERE id=(SELECT delivery FROM pi_waits WHERE id=?)').all(job.id),
  events: db.prepare('SELECT entry_id FROM assistant_events WHERE request_id=(SELECT delivery FROM pi_waits WHERE id=?)').all(job.id),
  conflicts: db.prepare('SELECT COUNT(*) n FROM pi_wait_conflicts').get()!.n,
  localWrites: existsSync(sink) ? readFileSync(sink, 'utf8').trim().split('\n').length : 0,
});
function save() {
  const snapshot = job.action === 'migration'
    ? { pid: process.pid, inTransaction: db.isTransaction, schema: db.prepare(
      "SELECT type,name FROM sqlite_schema WHERE name GLOB 'pi_wait*' ORDER BY name",
    ).all() }
    : report();
  writeFileSync(join(dir, job.tag + '.json'), JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
}
function barrier(cut: LedgerJob['cut']) {
  if (job.cut === cut) {
    save();
    process.kill(process.pid, 'SIGKILL');
    throw Error('Kill barrier failed');
  }
}

// Exercise the host's short transaction boundary with an isolated local sink.
// No SDK, model, privileged service or network is needed for this race.
function issue() {
  const inside = job.cut !== 'claim';
  if (inside) db.exec('BEGIN IMMEDIATE');
  const granted = waits.claim(job.id, job.tag, job.now);
  if (!granted) {
    if (inside) db.exec('ROLLBACK');
    return;
  }
  won = true;
  barrier('claim');
  const delivery = granted.delivery!;
  db.prepare("INSERT INTO commands VALUES(?,?,?,'queued',NULL)").run(delivery, granted.owner, job.now);
  db.prepare('INSERT INTO assistant_events(request_id,sid) VALUES(?,?)').run(delivery, granted.owner);
  db.prepare(`INSERT INTO pi_input_handoffs(sid,request_id,revision,operation_id,action,phase)
    VALUES(?,?,1,?,'send','admitted')`).run(granted.owner, delivery, 'op-' + delivery);
  barrier('before-commit');
  db.exec('COMMIT');
  barrier('admitted');
  db.prepare("UPDATE pi_input_handoffs SET phase='dispatching' WHERE request_id=?").run(delivery);
  appendFileSync(sink, JSON.stringify({ delivery, epoch: job.tag }) + '\n');
  barrier('effect');
  assert.ok(waits.mark(job.id, delivery, 'sent'));
  db.exec('BEGIN IMMEDIATE');
  db.prepare("UPDATE assistant_events SET entry_id='synthetic-parent-entry' WHERE request_id=?").run(delivery);
  db.prepare("UPDATE commands SET state='consumed' WHERE id=?").run(delivery);
  db.prepare("UPDATE pi_input_handoffs SET phase='received',entry_id='synthetic-parent-entry' WHERE request_id=?")
    .run(delivery);
  db.exec('COMMIT');
  barrier('receipt');
  assert.ok(waits.mark(job.id, delivery, 'received'));
}

if (process.send) {
  const go = once(process, 'message');
  process.send('ready');
  assert.equal((await go)[0], 'go');
}
if (job.action === 'migration') {
  db.exec('BEGIN IMMEDIATE');
  installWaitLedger(db);
  barrier('migration');
  db.exec('COMMIT');
}
if (job.signal) {
  outcome = waits.settle(job.id, job.signal, job.now).outcome;
  barrier('fact');
}
if (job.action === 'stop') waits.finish(job.id, 'cancelled', job.now);
if (job.action === 'expire') waits.expire(job.now);
if (job.action === 'recover') {
  const w = waits.get(job.id)!;
  if (w.delivery && (w.admission === 'claimed' || w.admission === 'sent')) {
    const ack = db.prepare('SELECT entry_id FROM assistant_events WHERE request_id=? AND sid=?').get(w.delivery, w.owner);
    if (ack?.entry_id) assert.ok(waits.mark(job.id, w.delivery, 'received'));
    else if (!waits.reoffer(job.id, w.delivery)) waits.hold(job.id, 'uncertain');
  }
}
if (job.action === 'claim' || job.action === 'recover') issue();
save();
db.close();
process.disconnect?.();

export type LedgerReport = ReturnType<typeof report>;
