import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type WaitPolicy = 'single' | 'any' | 'all';
export interface WaitTarget {
  child: string;
  request: string;
}
export interface WaitInput {
  owner: string;
  turn: string;
  callId: string;
  epoch: string;
  scope: string;
  policy: WaitPolicy;
  collect: boolean;
  authorized: boolean;
  created: number;
  deadline: number;
  targets: WaitTarget[];
}
type End = 'timeout' | 'cancelled' | 'pending' | 'invalid' | 'interrupted';
export interface WaitRecord extends WaitInput {
  id: string;
  state: 'waiting' | 'ready' | End;
  ready: string[];
  settledAt?: number;
  delivery?: string;
  admission: 'none' | 'offered' | 'claimed' | 'sent' | 'received' | 'held';
  claimEpoch?: string;
  holdReason?: string;
}
export interface WaitFact extends WaitTarget {
  at: number;
  status: 'idle' | 'failed' | 'interrupted' | 'pending';
  ref: string;
}
export interface WaitSignal extends WaitFact {
  source: 'child';
  key: string;
  scope: string;
}
export interface WaitSettlement {
  outcome: 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'closed';
  record?: WaitRecord;
}

export const waitLedgerTables = ['pi_waits', 'pi_wait_targets', 'pi_wait_signals', 'pi_wait_conflicts'] as const;
export const waitLedgerTriggers = ['pi_waits_forget', 'pi_waits_forget_command', 'pi_waits_cleanup'] as const;

// Only sessions and commands are required from the host. No dependency on the
// later, lazy initialization of delegation cursors or a particular UI feature.
export function installWaitLedger(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_waits(
      owner TEXT NOT NULL, turn TEXT NOT NULL, call_id TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, epoch TEXT NOT NULL, authorized INTEGER NOT NULL CHECK(authorized IN (0,1)),
      collect INTEGER NOT NULL CHECK(collect IN (0,1)), policy TEXT NOT NULL CHECK(policy IN ('single','any','all')),
      created INTEGER NOT NULL, deadline INTEGER NOT NULL CHECK(deadline>=created),
      target_count INTEGER NOT NULL CHECK(target_count BETWEEN 1 AND 64),
      state TEXT NOT NULL CHECK(state IN ('waiting','ready','pending','timeout','cancelled','invalid','interrupted')),
      settled_at INTEGER, delivery TEXT UNIQUE, claim_epoch TEXT, hold_reason TEXT,
      admission TEXT NOT NULL CHECK(admission IN ('none','offered','claimed','sent','received','held')),
      PRIMARY KEY(owner,turn,call_id),
      CHECK((state='waiting')=(settled_at IS NULL)),
      CHECK((admission='none')=(delivery IS NULL)),
      CHECK(admission='none' OR (state='ready' AND authorized=1 AND collect=1)),
      CHECK(admission NOT IN ('claimed','sent','received') OR claim_epoch IS NOT NULL),
      CHECK((admission='held')=(hold_reason IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_waits_owner ON pi_waits(owner,created DESC);
    CREATE INDEX IF NOT EXISTS pi_waits_deadline ON pi_waits(deadline)
      WHERE state='waiting' OR admission IN ('offered','claimed','sent');
    CREATE TABLE IF NOT EXISTS pi_wait_targets(
      wait_id TEXT NOT NULL, position INTEGER NOT NULL, child TEXT NOT NULL, request TEXT NOT NULL,
      PRIMARY KEY(wait_id,child), UNIQUE(wait_id,request), UNIQUE(wait_id,position)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_wait_targets_child ON pi_wait_targets(child,request);
    CREATE TABLE IF NOT EXISTS pi_wait_signals(
      event_key TEXT PRIMARY KEY, wait_id TEXT NOT NULL, child TEXT NOT NULL, request TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('idle','failed','interrupted','pending')),
      ref TEXT NOT NULL, at INTEGER NOT NULL, accepted_at INTEGER NOT NULL,
      UNIQUE(wait_id,child), CHECK(at<=accepted_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_wait_conflicts(
      wait_id TEXT NOT NULL, event_key TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(wait_id,event_key,digest)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS pi_waits_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_waits WHERE owner=OLD.id OR id IN (SELECT wait_id FROM pi_wait_targets WHERE child=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS pi_waits_forget_command AFTER DELETE ON commands BEGIN
      DELETE FROM pi_waits WHERE (owner=OLD.sid AND (turn=OLD.id OR delivery=OLD.id))
        OR id IN (SELECT wait_id FROM pi_wait_targets WHERE child=OLD.sid AND request=OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS pi_waits_cleanup AFTER DELETE ON pi_waits BEGIN
      DELETE FROM pi_wait_conflicts WHERE wait_id=OLD.id;
      DELETE FROM pi_wait_signals WHERE wait_id=OLD.id;
      DELETE FROM pi_wait_targets WHERE wait_id=OLD.id;
    END;
  `);
}

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
/** The producer and ledger must agree on the exact wait and delegated request.
 * A different status or frozen result is a conflict, never a new event key. */
export function waitSignalKey(waitId: string, target: WaitTarget): string {
  return hash([waitId, target.child, target.request]);
}

const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const opaque = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s/\\\p{Cc}]/u.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const endStates = new Set<End>(['timeout', 'cancelled', 'pending', 'invalid', 'interrupted']);
const reasons = new Set<string>([...endStates, 'expired', 'conflict', 'uncertain', 'replaced', 'permission',
  'stopped', 'unavailable', 'unverified', 'closed', 'disabled', 'received', 'duplicate', 'blocked', 'superseded']);
const holdCode = (reason?: string) => reason && reasons.has(reason) ? reason : 'unverified';

function validInput(x: WaitInput) {
  return !!x && [x.owner, x.turn, x.callId, x.epoch].every(opaque) && digest(x.scope) &&
    ['single', 'any', 'all'].includes(x.policy) && typeof x.collect === 'boolean' &&
    typeof x.authorized === 'boolean' && time(x.created) && time(x.deadline) && x.created <= x.deadline &&
    Array.isArray(x.targets) && x.targets.length > 0 && x.targets.length <= 64 &&
    (x.policy !== 'single' || x.targets.length === 1) &&
    Array.from(x.targets).every(t => !!t && opaque(t.child) && opaque(t.request) && t.child !== x.owner && t.request !== x.turn) &&
    new Set(x.targets.map(t => t.child)).size === x.targets.length &&
    new Set(x.targets.map(t => t.request)).size === x.targets.length;
}
const signalFields = ['source', 'key', 'at', 'scope', 'child', 'request', 'status', 'ref'] as const;
function validSignal(s: WaitSignal) {
  return !!s && Object.keys(s).length === signalFields.length && signalFields.every(field => Object.hasOwn(s, field)) &&
    s.source === 'child' && opaque(s.child) && opaque(s.request) && digest(s.key) &&
    digest(s.scope) && digest(s.ref) && time(s.at) &&
    ['idle', 'failed', 'interrupted', 'pending'].includes(s.status);
}

type Stored = {
  id: string; owner: string; turn: string; call_id: string; scope: string; epoch: string;
  authorized: number; collect: number; policy: WaitPolicy; created: number; deadline: number;
  state: WaitRecord['state']; settled_at: number | null; delivery: string | null;
  admission: WaitRecord['admission']; claim_epoch: string | null; hold_reason: string | null;
  child: string; request: string; status: WaitFact['status'] | null; target_count: number;
};

export class WaitLedger {
  constructor(private readonly db: DatabaseSync) {}

  // Registration, facts and eligibility changes are synchronous. A nested
  // operation rolls back just its own writes if its caller catches the error.
  private atomic<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT wait_op' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE wait_op' : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO wait_op; RELEASE wait_op' : 'ROLLBACK');
      throw error;
    }
  }

  // A single SQLite snapshot gives the same target order for partial progress
  // and the final record. Reading a view never expires, claims or settles a wait.
  private read(where: string, ...args: string[]) {
    const rows = this.db.prepare(`SELECT w.*,t.child,t.request,s.status FROM pi_waits w
      JOIN pi_wait_targets t ON t.wait_id=w.id
      LEFT JOIN pi_wait_signals s ON s.wait_id=w.id AND s.child=t.child AND s.request=t.request
      WHERE ${where} ORDER BY w.created DESC,w.rowid DESC,t.position`).all(...args) as unknown as Stored[];
    const records = new Map<string, WaitRecord>();
    const sizes = new Map<string, number>();
    for (const row of rows) {
      let record = records.get(row.id);
      if (!record) {
        record = {
          id: row.id, owner: row.owner, turn: row.turn, callId: row.call_id,
          scope: row.scope, epoch: row.epoch, authorized: !!row.authorized, collect: !!row.collect,
          policy: row.policy, created: row.created, deadline: row.deadline, state: row.state,
          targets: [], ready: [], admission: row.admission,
          ...(row.settled_at !== null && { settledAt: row.settled_at }),
          ...(row.delivery && { delivery: row.delivery }), ...(row.claim_epoch && { claimEpoch: row.claim_epoch }),
          ...(row.hold_reason && { holdReason: row.hold_reason }),
        };
        records.set(row.id, record);
        sizes.set(row.id, row.target_count);
      }
      record.targets.push({ child: row.child, request: row.request });
      if (row.status && row.status !== 'pending') record.ready.push(row.child);
    }
    // A missing dependency must never silently reduce ALL to a smaller set.
    return [...records.values()].filter(r => r.targets.length === sizes.get(r.id));
  }

  get(waitId: string): WaitRecord | undefined { return this.read('w.id=?', waitId)[0]; }
  records(owner: string): WaitRecord[] { return this.read('w.owner=?', owner); }
  open(child?: string): WaitRecord[] {
    const active = "(w.state='waiting' OR w.admission IN ('offered','claimed','sent'))";
    return child === undefined ? this.read(active) :
      this.read(active + ' AND EXISTS(SELECT 1 FROM pi_wait_targets a WHERE a.wait_id=w.id AND a.child=?)', child);
  }
  facts(id: string): WaitFact[] {
    const rows = this.db.prepare(`SELECT s.child,s.request,s.status,s.ref,s.at FROM pi_wait_signals s
      JOIN pi_wait_targets t ON t.wait_id=s.wait_id AND t.child=s.child AND t.request=s.request
      WHERE s.wait_id=? ORDER BY t.position`).all(id);
    return rows.map(row => ({ ...row })) as unknown as WaitFact[];
  }

  register(input: WaitInput): WaitRecord {
    if (!validInput(input)) throw Error('等待目标、归属或截止时间无效。');
    return this.atomic(() => {
      const old = this.read('w.owner=? AND w.turn=? AND w.call_id=?', input.owner, input.turn, input.callId)[0];
      if (old) {
        if (old.scope !== input.scope || old.policy !== input.policy || old.collect !== input.collect ||
            old.targets.length !== input.targets.length || old.targets.some((target, i) =>
              target.child !== input.targets[i].child || target.request !== input.targets[i].request))
          throw Error('原等待调用的范围或目标已变化。');
        // A replay can observe a different clock and process. Neither the replay
        // nor a newly suggested grant changes the original authorization.
        return old;
      }
      const id = randomUUID();
      const immediate = input.created === input.deadline;
      this.db.prepare(`INSERT INTO pi_waits
        (owner,turn,call_id,id,scope,epoch,authorized,collect,policy,created,deadline,target_count,state,settled_at,admission)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'none')`).run(input.owner, input.turn, input.callId, id,
        input.scope, input.epoch, Number(input.authorized), Number(input.collect), input.policy,
        input.created, input.deadline, input.targets.length, immediate ? 'timeout' : 'waiting',
        immediate ? input.deadline : null);
      const add = this.db.prepare('INSERT INTO pi_wait_targets(wait_id,position,child,request) VALUES(?,?,?,?)');
      input.targets.forEach((target, i) => add.run(id, i, target.child, target.request));
      return this.get(id)!;
    });
  }

  expire(now: number): void {
    if (!time(now)) return;
    this.atomic(() => {
      this.db.prepare(`UPDATE pi_waits SET state='timeout',settled_at=deadline
        WHERE state='waiting' AND deadline<=?`).run(now);
      // A sent command may still receive its authentic receipt. It cannot be claimed again.
      this.db.prepare(`UPDATE pi_waits SET admission='held',hold_reason='timeout'
        WHERE admission IN ('offered','claimed') AND deadline<=?`).run(now);
    });
  }

  finish(id: string, end: End, at: number): WaitRecord | undefined {
    if (!time(at) || !endStates.has(end)) return;
    return this.atomic(() => {
      const record = this.get(id);
      if (!record || (end === 'timeout' && at < record.deadline)) return record;
      if (record.state === 'waiting') {
        const expired = at >= record.deadline;
        this.db.prepare("UPDATE pi_waits SET state=?,settled_at=? WHERE id=? AND state='waiting'")
          .run(expired ? 'timeout' : end, expired ? record.deadline : at, id);
      } else if (record.state === 'ready') this.hold(id, end);
      return this.get(id);
    });
  }

  settle(id: string, signal: WaitSignal, now: number): WaitSettlement {
    if (!validSignal(signal) || !time(now) || signal.at > now) return { outcome: 'rejected' };
    return this.atomic(() => {
      let record = this.get(id);
      if (!record || now < record.created || record.scope !== signal.scope ||
          !record.targets.some(t => t.child === signal.child && t.request === signal.request))
        return { outcome: 'rejected' };
      if (record.state === 'waiting' && now >= record.deadline)
        record = this.finish(id, 'timeout', now)!;
      const key = signal.key;
      const prior = this.db.prepare(`SELECT event_key,wait_id,child,request,status,ref FROM pi_wait_signals
        WHERE event_key=? OR (wait_id=? AND child=?)`).all(key, id, signal.child);
      // Arrival time can differ on recovery. Compare the first source and
      // frozen result independently of the key, and never overwrite either.
      if (prior.length) {
        const p = prior[0];
        if (prior.length === 1 && p.event_key === key && p.wait_id === id &&
            p.child === signal.child && p.request === signal.request &&
            p.status === signal.status && p.ref === signal.ref)
          return { outcome: 'duplicate', record };
        const fingerprint = hash([signal.scope, signal.child, signal.request, signal.status, signal.ref]);
        this.db.prepare('INSERT OR IGNORE INTO pi_wait_conflicts(wait_id,event_key,digest,at) VALUES(?,?,?,?)')
          .run(id, key, fingerprint, now);
        return { outcome: 'conflict', record };
      }
      // Reject a key from another wait even when it arrived here before its
      // own first delivery. A restarted clock cannot predate an accepted fact.
      if (key !== waitSignalKey(id, signal) ||
          this.db.prepare('SELECT 1 FROM pi_wait_signals WHERE wait_id=? AND accepted_at>?').get(id, now))
        return { outcome: 'rejected' };
      if (record.state !== 'waiting') return { outcome: 'closed', record };
      this.db.prepare(`INSERT INTO pi_wait_signals(event_key,wait_id,child,request,status,ref,at,accepted_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(key, id, signal.child, signal.request, signal.status, signal.ref, signal.at, now);
      const pending = signal.status === 'pending';
      if (pending || record.policy !== 'all' || record.ready.length + 1 === record.targets.length) {
        const offer = !pending && record.authorized && record.collect;
        this.db.prepare(`UPDATE pi_waits SET state=?,settled_at=?,delivery=?,admission=?
          WHERE id=? AND state='waiting'`).run(pending ? 'pending' : 'ready', now, offer ? randomUUID() : null,
          offer ? 'offered' : 'none', id);
      }
      return { outcome: 'accepted', record: this.get(id) };
    });
  }

  claim(id: string, epoch: string, now: number): WaitRecord | undefined {
    if (!opaque(epoch) || !time(now)) return;
    return this.atomic(() => {
      const candidate = this.get(id);
      if (!candidate || candidate.admission !== 'offered' ||
          candidate.ready.length !== (candidate.policy === 'all' ? candidate.targets.length : 1)) return;
      const changed = this.db.prepare(`UPDATE pi_waits SET admission='claimed',claim_epoch=?
        WHERE id=? AND state='ready' AND admission='offered' AND authorized=1 AND collect=1
        AND settled_at<=? AND deadline>? AND NOT EXISTS(SELECT 1 FROM commands WHERE commands.id=pi_waits.delivery)`)
        .run(epoch, id, now, now);
      if (changed.changes) return this.get(id);
      this.db.prepare(`UPDATE pi_waits SET admission='held',hold_reason='timeout'
        WHERE id=? AND admission='offered' AND deadline<=?`).run(id, now);
      return;
    });
  }

  mark(id: string, delivery: string, to: 'sent' | 'received' | 'held', reason?: string): boolean {
    const from = to === 'sent' ? "('claimed')" : to === 'received' ? "('claimed','sent')" :
      to === 'held' ? "('offered','claimed','sent')" : undefined;
    if (!from) return false;
    return this.db.prepare(`UPDATE pi_waits SET admission=?,hold_reason=?
      WHERE id=? AND delivery=? AND state='ready' AND admission IN ${from}`)
      .run(to, to === 'held' ? holdCode(reason) : null, id, delivery).changes === 1;
  }

  hold(id: string, reason: string): void {
    this.db.prepare(`UPDATE pi_waits SET admission='held',hold_reason=?
      WHERE id=? AND admission IN ('offered','claimed','sent')`).run(holdCode(reason), id);
  }

  reoffer(id: string, delivery: string): boolean {
    return this.atomic(() => {
      // Losing an IPC reply never proves a command wasn't sent. Only a claim
      // without any admission, dispatch or parent receipt can be released.
      for (const [table, column] of [
        ['pi_input_handoffs', 'request_id'], ['assistant_events', 'request_id'],
        ['pi_input_receipts', 'request_id'], ['pi_child_receipts', 'delivery'],
      ]) {
        if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
            this.db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(delivery)) return false;
      }
      return this.db.prepare(`UPDATE pi_waits SET admission='offered',claim_epoch=NULL
        WHERE id=? AND delivery=? AND admission='claimed' AND state='ready'
        AND NOT EXISTS(SELECT 1 FROM commands WHERE commands.id=pi_waits.delivery)`)
        .run(id, delivery).changes === 1;
    });
  }
}
