import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const MAX_AUTO_REVIEWS = 2;
const windowMs = 30 * 60 * 1000;
export type ReviewReason =
  | 'configuration'
  | 'transport'
  | 'receipt'
  | 'budget'
  | 'expired'
  | 'changed'
  | 'authority'
  | 'uncertain'
  | 'paused'
  | 'stopped'
  | 'restart'
  | 'manual';
export type ReviewState = 'checking' | 'waiting' | 'blocked' | 'completed' | 'ended' | 'invalid';
export type Grant = 'initial' | 'manual';
export type ReviewBinding = {
  owner: string;
  delegationId: string;
  taskId: string;
  runId: string;
  sessionId: string;
  authority: number;
  scope: string;
  inputVersion: string;
  total: number;
};
export type ReviewStep = {
  step_id: string;
  owner: string;
  delegation_id: string;
  task_id: string;
  run_id: string;
  session_id: string;
  wake_id: string;
  grant_kind: Grant;
  authority: number;
  scope: string;
  input_version: string;
  total: number;
  finished: number;
  state: ReviewState;
  reason: ReviewReason | null;
  batch_digest: string | null;
  inspect_call: string | null;
  epoch: string;
  updated: number;
  request_id: string | null;
  terminal: string | null;
  auto_used: number;
  deadline: number | null;
  step_auto: number;
};
export type ReviewAttempt = {
  attempt_id: string;
  step_id: string;
  request_id: string;
  epoch: string;
  kind: Grant | 'auto';
  phase: 'reserved' | 'admitted' | 'dispatching' | 'received' | 'settled' | 'blocked';
  created: number;
  updated: number;
};

export function installReviewCheckpoints(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pi_review_accounts(
      owner TEXT NOT NULL, delegation_id TEXT NOT NULL, auto_used INTEGER NOT NULL DEFAULT 0 CHECK(auto_used>=0),
      deadline INTEGER, PRIMARY KEY(owner,delegation_id)
    ) STRICT;
    CREATE TABLE pi_review_steps(
      step_id TEXT PRIMARY KEY, owner TEXT NOT NULL, delegation_id TEXT NOT NULL,
      task_id TEXT NOT NULL, run_id TEXT NOT NULL, session_id TEXT NOT NULL, authority INTEGER NOT NULL,
      wake_id TEXT NOT NULL UNIQUE, grant_kind TEXT NOT NULL CHECK(grant_kind IN ('initial','manual')),
      input_version TEXT NOT NULL, scope TEXT NOT NULL, total INTEGER NOT NULL CHECK(total>0),
      finished INTEGER NOT NULL DEFAULT 0 CHECK(finished>=0 AND finished<=total),
      state TEXT NOT NULL CHECK(state IN ('waiting','checking','blocked','completed','ended','invalid')),
      reason TEXT, batch_digest TEXT, inspect_call TEXT, updated INTEGER NOT NULL, epoch TEXT NOT NULL,
      request_id TEXT UNIQUE, terminal TEXT, step_auto INTEGER NOT NULL DEFAULT 0 CHECK(step_auto IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX pi_review_active ON pi_review_steps(task_id) WHERE state IN ('checking','waiting');
    CREATE INDEX pi_review_run ON pi_review_steps(task_id,run_id);
    CREATE INDEX pi_review_work ON pi_review_steps(session_id);
    CREATE TABLE pi_review_attempts(
      attempt_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,epoch TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('initial','manual','auto')),
      phase TEXT NOT NULL CHECK(phase IN ('reserved','admitted','dispatching','received','settled','blocked')),
      created INTEGER NOT NULL, updated INTEGER NOT NULL,UNIQUE(step_id,kind)
    ) STRICT;
    CREATE TRIGGER pi_review_admit AFTER INSERT ON pi_input_handoffs WHEN NEW.action='send' BEGIN
      UPDATE pi_review_attempts SET phase='admitted',updated=CAST(unixepoch('subsec')*1000 AS INTEGER)
        WHERE request_id=NEW.request_id AND phase='reserved' AND EXISTS(
          SELECT 1 FROM pi_review_steps WHERE step_id=pi_review_attempts.step_id
            AND owner=NEW.sid AND request_id=NEW.request_id AND state='checking');
    END;
    CREATE TRIGGER pi_review_route AFTER UPDATE OF phase ON pi_input_handoffs
      WHEN NEW.action='send' AND NEW.phase IN ('dispatching','received') BEGIN
        UPDATE pi_review_attempts SET phase=NEW.phase,updated=CAST(unixepoch('subsec')*1000 AS INTEGER)
          WHERE request_id=NEW.request_id AND phase=OLD.phase AND EXISTS(
            SELECT 1 FROM pi_review_steps WHERE step_id=pi_review_attempts.step_id
              AND owner=NEW.sid AND request_id=NEW.request_id AND state='checking');
    END;
    CREATE TRIGGER pi_review_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_review_attempts WHERE step_id IN (
        SELECT step_id FROM pi_review_steps WHERE owner=OLD.id OR session_id=OLD.id);
      DELETE FROM pi_review_steps WHERE owner=OLD.id OR session_id=OLD.id;
      DELETE FROM pi_review_accounts WHERE owner=OLD.id;
    END;
  `);
}

export const reviewScope = (...keys: unknown[]) =>
  createHash('sha256').update(JSON.stringify(keys)).digest('hex');

const select = `SELECT s.*,a.auto_used,a.deadline FROM pi_review_steps s
  JOIN pi_review_accounts a ON a.owner=s.owner AND a.delegation_id=s.delegation_id `;
export function matchesReview(s: ReviewStep, b: ReviewBinding) {
  return (
    s.owner === b.owner &&
    s.delegation_id === b.delegationId &&
    s.task_id === b.taskId &&
    s.run_id === b.runId &&
    s.session_id === b.sessionId &&
    s.authority === b.authority &&
    s.scope === b.scope &&
    s.input_version === b.inputVersion &&
    s.total === b.total
  );
}
export class ReviewCheckpoints {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    readonly epoch: string,
  ) {}
  atomic<T>(run: () => T): T {
    if (this.db.isTransaction) return run();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = run();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }
  step(task: string, run: string) {
    return this.db
      .prepare(select + ' WHERE s.task_id=? AND s.run_id=? ORDER BY s.rowid DESC LIMIT 1')
      .get(task, run) as unknown as ReviewStep | undefined;
  }
  latest(taskId: string) {
    return this.db
      .prepare(select + ' WHERE s.task_id=? ORDER BY s.rowid DESC LIMIT 1')
      .get(taskId) as unknown as ReviewStep | undefined;
  }
  find(id: string) {
    return this.db.prepare(select + ' WHERE s.step_id=?').get(id) as unknown as ReviewStep | undefined;
  }
  forRequest(requestId: string) {
    return this.db.prepare(select + ' WHERE s.request_id=?').get(requestId) as unknown as
      | ReviewStep
      | undefined;
  }
  attempt(id: string) {
    return this.db.prepare('SELECT * FROM pi_review_attempts WHERE request_id=?').get(id) as unknown as
      | ReviewAttempt
      | undefined;
  }
  unfinished() {
    return this.db
      .prepare(select + " WHERE s.state IN ('checking','waiting') ORDER BY s.rowid")
      .all() as unknown as ReviewStep[];
  }
  begin(b: ReviewBinding, wakeId: string, grant: Grant) {
    return this.atomic(() => {
      const previous = this.step(b.taskId, b.runId);
      if (previous?.wake_id === wakeId) {
        if (!matchesReview(previous, b) || previous.grant_kind !== grant)
          throw Error('本次核验许可与交付版本不一致。');
        return previous;
      }
      if (previous && ['waiting', 'checking'].includes(previous.state))
        this.retire(previous, 'invalid', 'changed');
      const step = randomUUID();
      this.db
        .prepare('INSERT OR IGNORE INTO pi_review_accounts(owner,delegation_id) VALUES(?,?)')
        .run(b.owner, b.delegationId);
      this.db
        .prepare(
          `INSERT INTO pi_review_steps(step_id,owner,delegation_id,task_id,run_id,session_id,authority,
        wake_id,grant_kind,input_version,scope,total,state,reason,updated,epoch)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?,?,?)`,
        )
        .run(
          step,
          b.owner,
          b.delegationId,
          b.taskId,
          b.runId,
          b.sessionId,
          b.authority,
          wakeId,
          grant,
          b.inputVersion,
          b.scope,
          b.total,
          grant === 'manual' ? 'manual' : null,
          this.now(),
          this.epoch,
        );
      return this.find(step)!;
    });
  }
  expire(s: ReviewStep, at = this.now()): 'expired' | 'budget' | undefined {
    if (s.deadline !== null && (at >= s.deadline || at < s.deadline - windowMs)) return 'expired';
    if (s.step_auto >= 1 || s.auto_used >= MAX_AUTO_REVIEWS) return 'budget';
  }
  interrupted(s: ReviewStep, lastKnownTime = this.now()) {
    this.db
      .prepare(
        'UPDATE pi_review_accounts SET deadline=COALESCE(deadline,?) WHERE owner=? AND delegation_id=?',
      )
      .run(Math.min(lastKnownTime, this.now()) + windowMs, s.owner, s.delegation_id);
    return this.find(s.step_id)!;
  }
  // A later process may only rebind a reserved or provably unposted
  // attempt. A sent request needs a distinct budgeted attempt.
  claim(id: string, expected: ReviewBinding, mode: 'new' | 'resume' | 'auto', requestId: string) {
    return this.atomic(() => {
      const s = this.find(id);
      if (!s || !matchesReview(s, expected) || !['waiting', 'checking'].includes(s.state)) return;
      const at = this.now();
      if (mode === 'resume') {
        const old = this.attempt(requestId);
        if (
          !old ||
          s.request_id !== requestId ||
          old.step_id !== id ||
          s.epoch === this.epoch ||
          s.epoch !== old.epoch ||
          !['reserved', 'admitted'].includes(old.phase) ||
          s.state !== 'checking' ||
          (old.kind === 'auto' && (s.deadline === null || at >= s.deadline || at < s.deadline - windowMs))
        )
          return;
        const changed = this.db
          .prepare(
            `UPDATE pi_review_attempts SET epoch=?,updated=?
          WHERE request_id=? AND epoch=? AND phase=?`,
          )
          .run(this.epoch, at, requestId, old.epoch, old.phase);
        if (!changed.changes) return;
        this.db
          .prepare('UPDATE pi_review_steps SET epoch=?,updated=? WHERE step_id=?')
          .run(this.epoch, at, id);
        return this.attempt(requestId);
      }
      if (mode === 'auto') {
        const previous = s.request_id && this.attempt(s.request_id);
        if (
          !previous ||
          previous.step_id !== id ||
          previous.kind === 'auto' ||
          previous.phase !== 'received' ||
          s.deadline === null ||
          this.expire(s, at)
        )
          return;
        const claim = this.db
          .prepare(
            `UPDATE pi_review_accounts SET auto_used=auto_used+1
          WHERE owner=? AND delegation_id=? AND auto_used<? AND deadline>? AND deadline<=?`,
          )
          .run(s.owner, s.delegation_id, MAX_AUTO_REVIEWS, at, at + windowMs);
        if (!claim.changes) return;
        this.db
          .prepare("UPDATE pi_review_attempts SET phase='settled',updated=? WHERE request_id=?")
          .run(at, s.request_id);
      } else if (s.request_id || s.state !== 'waiting') return;
      const kind = mode === 'auto' ? 'auto' : s.grant_kind;
      this.db
        .prepare(`INSERT INTO pi_review_attempts VALUES(?,?,?,?,?,'reserved',?,?)`)
        .run(randomUUID(), id, requestId, this.epoch, kind, at, at);
      this.db
        .prepare(
          `UPDATE pi_review_steps SET request_id=?,state='checking',epoch=?,updated=?,inspect_call=NULL,
        reason=CASE WHEN ?='auto' THEN 'restart' ELSE reason END,step_auto=?
        WHERE step_id=?`,
        )
        .run(requestId, this.epoch, at, kind, Number(kind === 'auto'), id);
      return this.attempt(requestId);
    });
  }
  // A reservation in the journal is not itself enough to send anything.
  rearm(owner: string, requestId: string) {
    const run = this.attempt(requestId);
    const s = this.forRequest(requestId);
    if (
      !s ||
      s.owner !== owner ||
      s.state !== 'checking' ||
      s.epoch !== this.epoch ||
      !run ||
      run.step_id !== s.step_id ||
      run.epoch !== s.epoch ||
      run.phase !== 'admitted'
    )
      return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM commands c JOIN pi_input_handoffs h
      ON h.sid=c.sid AND h.request_id=c.id JOIN assistant_events a ON a.sid=c.sid AND a.request_id=c.id
      WHERE c.sid=? AND c.id=? AND c.state='uncertain' AND c.payload IS NULL AND h.action='send'
      AND h.phase='admitted' AND h.revision=1 AND h.entry_id IS NULL AND a.entry_id IS NULL`,
      )
      .get(owner, requestId);
    return !!row;
  }
  reading(s: ReviewStep, callId: string) {
    if (!s.request_id || !callId || callId.length > 512) return false;
    const key = reviewScope(s.owner, s.task_id, s.run_id, s.request_id, callId);
    return (
      this.db
        .prepare(
          `UPDATE pi_review_steps SET inspect_call=?, batch_digest=NULL,finished=0,updated=?
      WHERE step_id=? AND request_id=? AND epoch=? AND state='checking' AND EXISTS(
        SELECT 1 FROM pi_review_attempts a WHERE a.step_id=pi_review_steps.step_id
        AND a.request_id=pi_review_steps.request_id AND a.epoch=pi_review_steps.epoch AND a.phase='received')`,
        )
        .run(key, this.now(), s.step_id, s.request_id, this.epoch).changes === 1
    );
  }
  checked(s: ReviewStep, digest: string, count: number) {
    return !!this.db
      .prepare(
        `UPDATE pi_review_steps SET batch_digest=?,finished=?,updated=?,inspect_call=NULL
      WHERE step_id=? AND request_id=? AND epoch=? AND state='checking' AND total=?`,
      )
      .run(digest, count, this.now(), s.step_id, s.request_id, this.epoch, count).changes;
  }
  retire(
    s: ReviewStep,
    state: Exclude<ReviewState, 'waiting' | 'checking'>,
    reason?: ReviewReason,
    terminal?: string,
  ) {
    return this.atomic(() => {
      const at = this.now();
      const result = this.db
        .prepare(
          `UPDATE pi_review_steps SET state=?,reason=?,updated=?,terminal=?,inspect_call=NULL,
          finished=CASE WHEN ?='invalid' THEN 0 ELSE finished END,
          batch_digest=CASE WHEN ?='invalid' THEN NULL ELSE batch_digest END
        WHERE step_id=? AND epoch=? AND request_id IS ? AND (state IN ('waiting','checking')
         OR (state='blocked' AND ? IN ('ended','completed','invalid')))`,
        )
        .run(
          state,
          reason ?? null,
          at,
          terminal ?? null,
          state,
          state,
          s.step_id,
          s.epoch,
          s.request_id,
          state,
        );
      if (result.changes && s.request_id)
        this.db
          .prepare(
            `UPDATE pi_review_attempts SET phase=?,updated=? WHERE request_id=? AND epoch=?
          AND phase NOT IN ('settled','blocked')`,
          )
          .run(state === 'completed' || state === 'ended' ? 'settled' : 'blocked', at, s.request_id, s.epoch);
      return !!result.changes;
    });
  }
}
