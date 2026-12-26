import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Assignment } from './manager';
import {
  parseRunProgress, progressId, runMilestoneKinds, runMilestoneReasons,
  type RunMilestone, type RunProgress,
} from './run-progress';

export const runProgressTables = [
  'pi_run_heads', 'pi_run_progress', 'pi_run_waits', 'pi_run_children',
] as const;
export const runProgressTriggers = [
  'pi_run_forget', 'pi_run_bind_child', 'pi_run_forget_child', 'pi_run_received',
  'pi_run_review_started', 'pi_run_review_checked', 'pi_run_review_blocked',
] as const;

type WaitStage = 'waiting' | 'ready' | 'pending' | 'timeout' | 'cancelled' | 'invalid' | 'interrupted';
type Source = Pick<Assignment, 'id' | 'sessionId' | 'current' | 'runs' | 'authority' | 'delegationId' |
  'status' | 'updated' | 'takeover' | 'projectParticipation' | 'pendingRejection' | 'personalReview' |
  'adoptionPending' | 'files' | 'localInquiry' | 'reviewInterruption'>;
type Head = { task_id:string;run_id:string;owner:string;sid:string;authority:number;
  active:number;closed:number;stamp:number;delegation:string;started:number };
type Step = Omit<RunMilestone,'seq'|'at'>;

const key = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const nextSeq = `1 + COALESCE((SELECT MAX(p.seq) FROM pi_run_progress p
  WHERE p.task_id=h.task_id AND p.run_id=h.run_id),0)`;
const names = (items: readonly string[]) => items.map(item => "'" + item + "'").join(',');
const reviewHead = `h.active=1 AND h.closed=0 AND h.task_id=NEW.task_id AND h.run_id=NEW.run_id
  AND h.sid=NEW.session_id AND h.owner=NEW.owner AND h.delegation=NEW.delegation_id
  AND h.authority=NEW.authority`;

/** Called after migration v2 inside the common upgrade transaction. No backfill from legacy summaries. */
export function installRunProgress(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pi_run_heads(
      task_id TEXT NOT NULL,run_id TEXT NOT NULL,owner TEXT NOT NULL,sid TEXT NOT NULL,
      authority INTEGER NOT NULL,delegation TEXT NOT NULL,started INTEGER NOT NULL,stamp INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,closed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(task_id,run_id)
    ) STRICT;
    CREATE UNIQUE INDEX pi_run_active_task ON pi_run_heads(task_id) WHERE active=1;
    CREATE UNIQUE INDEX pi_run_active_sid ON pi_run_heads(sid) WHERE active=1;
    CREATE TABLE pi_run_progress(
      task_id TEXT NOT NULL,run_id TEXT NOT NULL,owner TEXT NOT NULL,sid TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK(seq>0),kind TEXT NOT NULL CHECK(kind IN (${names(runMilestoneKinds)})),
      at INTEGER NOT NULL,step_key TEXT NOT NULL,finished INTEGER,total INTEGER,
      reason TEXT CHECK(reason IN (${names(runMilestoneReasons)})),version INTEGER,
      PRIMARY KEY(task_id,run_id,seq),UNIQUE(task_id,run_id,step_key)
    ) STRICT;
    CREATE TABLE pi_run_waits(
      sid TEXT NOT NULL,wait_key TEXT NOT NULL,task_id TEXT NOT NULL,run_id TEXT NOT NULL,
      authority INTEGER NOT NULL,stage TEXT NOT NULL,finished INTEGER NOT NULL,total INTEGER NOT NULL,
      PRIMARY KEY(sid,wait_key)
    ) STRICT;
    CREATE TABLE pi_run_children(
      request TEXT PRIMARY KEY,task_id TEXT NOT NULL,run_id TEXT NOT NULL,sid TEXT NOT NULL,
      authority INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER pi_run_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_run_waits WHERE sid=OLD.id OR sid IN (SELECT sid FROM pi_run_heads WHERE owner=OLD.id);
      DELETE FROM pi_run_children WHERE sid=OLD.id OR sid IN (SELECT sid FROM pi_run_heads WHERE owner=OLD.id);
      DELETE FROM pi_run_progress WHERE owner=OLD.id OR sid=OLD.id;
      DELETE FROM pi_run_heads WHERE owner=OLD.id OR sid=OLD.id;
    END;

    -- Bind the original run before any reply. A later task in the same session cannot inherit the receipt.
    CREATE TRIGGER pi_run_bind_child AFTER INSERT ON pi_child_receipts
    WHEN NEW.invalidated=0 AND length(NEW.request) BETWEEN 1 AND 256
      AND NEW.request NOT GLOB '*[^a-zA-Z0-9_.:-]*'
      AND EXISTS (SELECT 1 FROM commands WHERE sid=NEW.owner AND id=NEW.turn AND state='consumed')
    BEGIN
      INSERT OR IGNORE INTO pi_run_children(request,task_id,run_id,sid,authority)
        SELECT NEW.request,task_id,run_id,sid,authority FROM pi_run_heads
        WHERE sid=NEW.owner AND active=1 AND closed=0;
    END;
    CREATE TRIGGER pi_run_forget_child AFTER DELETE ON pi_child_receipts BEGIN
      DELETE FROM pi_run_children WHERE request=OLD.request AND sid=OLD.owner;
    END;
    CREATE TRIGGER pi_run_received AFTER UPDATE OF parent_entry ON pi_child_receipts
    WHEN OLD.invalidated=0 AND NEW.invalidated=0 AND OLD.parent_entry IS NULL AND length(NEW.parent_entry)>0
      AND NEW.delivery IS NOT NULL AND NEW.status IS NOT NULL AND NEW.turn=OLD.turn
      AND NEW.request=OLD.request AND NEW.owner=OLD.owner AND NEW.child=OLD.child
    BEGIN
      INSERT OR IGNORE INTO pi_run_progress(task_id,run_id,owner,sid,seq,kind,at,step_key)
        SELECT h.task_id,h.run_id,h.owner,h.sid,${nextSeq},'received',
          CAST(unixepoch('subsec')*1000 AS INTEGER),'receipt:'||NEW.request
        FROM pi_run_heads h JOIN pi_run_children c ON c.task_id=h.task_id AND c.run_id=h.run_id
          AND c.sid=h.sid AND c.authority=h.authority
        WHERE c.request=NEW.request AND h.sid=NEW.owner AND h.active=1 AND h.closed=0;
    END;

    -- These rows are sourced from the existing v2 review ledger. A claim is not a verdict.
    CREATE TRIGGER pi_run_review_started AFTER UPDATE OF state,request_id ON pi_review_steps
    WHEN NEW.state='checking' AND NEW.request_id IS NOT NULL AND OLD.request_id IS NOT NEW.request_id
      AND (NEW.grant_kind='manual' OR NEW.step_auto=1)
    BEGIN
      INSERT OR IGNORE INTO pi_run_progress(task_id,run_id,owner,sid,seq,kind,at,step_key,reason)
        SELECT h.task_id,h.run_id,h.owner,h.sid,${nextSeq},'recovering',NEW.updated,
          'resume:'||NEW.step_id||':'||NEW.step_auto,CASE WHEN NEW.step_auto=1 THEN 'restart' ELSE 'manual' END
        FROM pi_run_heads h WHERE ${reviewHead};
    END;
    CREATE TRIGGER pi_run_review_checked AFTER UPDATE OF finished,batch_digest ON pi_review_steps
    WHEN NEW.state='checking' AND NEW.finished>0 AND NEW.batch_digest IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO pi_run_progress(task_id,run_id,owner,sid,seq,kind,at,step_key,finished,total)
        SELECT h.task_id,h.run_id,h.owner,h.sid,${nextSeq},'checked',NEW.updated,
          'checked:'||NEW.step_id||':'||NEW.step_auto,NEW.finished,NEW.total
        FROM pi_run_heads h WHERE ${reviewHead};
    END;
    CREATE TRIGGER pi_run_review_blocked AFTER UPDATE OF state ON pi_review_steps
    WHEN NEW.state IN ('blocked','invalid') AND OLD.state<>NEW.state
    BEGIN
      INSERT OR IGNORE INTO pi_run_progress(task_id,run_id,owner,sid,seq,kind,at,step_key,reason)
        SELECT h.task_id,h.run_id,h.owner,h.sid,${nextSeq},'blocked',NEW.updated,
          'blocked:'||NEW.step_id,CASE WHEN NEW.reason IN (${names(runMilestoneReasons)}) THEN NEW.reason END
        FROM pi_run_heads h WHERE ${reviewHead};
    END;
  `);
}

export class RunProgressStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  atomic<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private current(sid: string) {
    return this.db.prepare('SELECT * FROM pi_run_heads WHERE sid=? AND active=1').get(sid) as unknown as Head | undefined;
  }

  private append(h: Head, step: Step, identity: string, at: number) {
    return this.db.prepare(`INSERT OR IGNORE INTO pi_run_progress
      (task_id,run_id,owner,sid,seq,kind,at,step_key,finished,total,reason,version)
      SELECT h.task_id,h.run_id,h.owner,h.sid,${nextSeq},?,?,?,?,?,?,?
      FROM pi_run_heads h WHERE h.task_id=? AND h.run_id=? AND h.sid=? AND h.owner=?
        AND h.authority=? AND h.active=1 AND h.closed=?`)
      .run(step.kind,at,key(step.kind==='generated' ? 0 : h.authority,step.kind,identity),
        step.finished ?? null,step.total ?? null,step.reason ?? null,step.version ?? null,
        h.task_id,h.run_id,h.sid,h.owner,h.authority,Number(step.kind==='withdrawn')).changes === 1;
  }

  private bound(h: Head | undefined, t: Source, owner?: string): h is Head {
    return !!h && !h.closed && h.owner===owner && h.task_id===t.id && h.run_id===t.current &&
      h.authority===t.authority && h.delegation===t.delegationId && !t.takeover &&
      !t.projectParticipation?.withdrawn && !t.localInquiry;
  }

  /** Call after saving the assignment in the same transaction. Repeated saves add no duplicate events. */
  capture(t: Source, owner?: string) {
    if (!progressId(owner) || !progressId(t.current) || !progressId(t.id) || !progressId(t.sessionId) ||
        !progressId(t.delegationId) || t.adoptionPending || t.localInquiry ||
        !Number.isSafeInteger(t.updated) || !Number.isSafeInteger(t.authority) || t.authority < 0) return;
    const runId = t.current;
    const runs = t.runs.filter(run => run.id === runId);
    const run = runs[0];
    if (runs.length !== 1 || run.sessionId !== t.sessionId || run.delegationId !== t.delegationId ||
        !Number.isSafeInteger(run.at) || run.at < 0) return;
    this.atomic(() => {
      let h = this.current(t.sessionId);
      if (h && h.task_id !== t.id) {
        // A cancelled assignment may be detached, then the user can delegate the same chat anew.
        // Never let a late callback for the old task take that live session back.
        const reassigned = this.db.prepare(`SELECT 1 FROM sessions WHERE id=?
          AND json_extract(data,'$.kind')='task' AND json_extract(data,'$.taskId')=?`).get(t.sessionId,t.id);
        if (!reassigned || t.status!=='running' || t.takeover || t.projectParticipation?.withdrawn) return;
        this.db.prepare('UPDATE pi_run_heads SET active=0 WHERE sid=? AND active=1').run(t.sessionId);
        h=undefined;
      }
      if (h && (h.owner !== owner || h.authority > t.authority)) return;
      if (t.takeover || t.projectParticipation?.withdrawn ||
          (t.projectParticipation && t.projectParticipation.ownerId !== owner)) {
        if (h?.run_id === runId) this.db.prepare('UPDATE pi_run_heads SET active=0 WHERE sid=?').run(t.sessionId);
        return;
      }
      if (!h || h.run_id !== runId) {
        // The first save of a new run precedes dispatch. Do not fabricate history for a legacy terminal row.
        if (t.status !== 'running' || run.status !== 'running' ||
            (h && t.runs.findIndex(r => r.id === h!.run_id) <= t.runs.indexOf(run)) ||
            this.db.prepare('SELECT 1 FROM pi_run_heads WHERE task_id=? AND run_id=?').get(t.id,runId)) return;
        this.db.prepare('UPDATE pi_run_heads SET active=0 WHERE task_id=? AND active=1').run(t.id);
        this.db.prepare(`INSERT INTO pi_run_heads(task_id,run_id,owner,sid,authority,delegation,started,stamp)
          VALUES(?,?,?,?,?,?,?,?)`).run(t.id,runId,owner,t.sessionId,t.authority,t.delegationId,run.at,t.updated);
        h = this.current(t.sessionId)!;
        this.append(h,{kind:'created'},'initial',run.at);
      }
      if (h.delegation !== t.delegationId) return;
      const receipt = t.personalReview;
      const matched = receipt?.taskId===t.id && receipt.sessionId===t.sessionId &&
        receipt.runId===runId && receipt.delegationId===t.delegationId && receipt.authority===t.authority;
      if (h.closed) {
        // Manager rechecks a saved review immediately before publication. A changed file can
        // invalidate that conclusion. Preserve the historical row, but never suggest delivery.
        if (h.authority===t.authority && t.status==='failed' && matched && receipt.status==='failed' &&
            receipt.failureEvidence==='system' && this.db.prepare(
              "SELECT 1 FROM pi_run_progress WHERE task_id=? AND run_id=? AND kind='done'").get(t.id,runId))
          this.append(h,{kind:'withdrawn',reason:'changed'},'publication',t.updated);
        return;
      }
      if (h.authority < t.authority) {
        this.db.prepare('UPDATE pi_run_heads SET authority=? WHERE sid=? AND active=1').run(t.authority,t.sessionId);
        h.authority=t.authority;
        if (t.status!=='cancelled') this.append(h,{kind:'revised'},'revision',t.updated);
      }
      if (!this.bound(h,t,owner)) return;
      this.db.prepare('UPDATE pi_run_heads SET stamp=? WHERE sid=? AND active=1').run(t.updated,t.sessionId);
      const currentFile = t.files.find(file => file.runId===runId && file.sessionId===t.sessionId && file.version);
      if (currentFile) this.append(h,{kind:'generated'},'file',t.updated);

      if (t.status==='waiting' || t.status==='running') {
        const last = this.db.prepare(`SELECT kind,seq FROM pi_run_progress
          WHERE task_id=? AND run_id=? AND kind IN ('attention','decision','resumed','revised','review')
          ORDER BY seq DESC LIMIT 1`).get(t.id,runId);
        const waiting = last?.kind==='attention' || last?.kind==='decision';
        if (t.status==='waiting' && !waiting)
          this.append(h,{kind:'attention'},String(last?.seq ?? 0),t.updated);
        else if (t.status==='running' && waiting)
          this.append(h,{kind:'resumed'},String(last.seq),t.updated);
      } else if (t.status==='review') {
        this.append(h,{kind:'review'},'review',t.updated);
      } else if (['done','failed','stopped','cancelled'].includes(t.status) && !t.pendingRejection) {
        const outcome = t.status==='done' ? (matched && receipt.status!=='failed' ? 'done' : 'ended')
          : t.status==='failed' ? 'failed' : 'stopped';
        const version = matched ? receipt.delivery?.version : undefined;
        this.append(h,{kind:outcome,version},'terminal',t.updated);
        this.db.prepare('UPDATE pi_run_heads SET closed=1 WHERE sid=? AND active=1').run(t.sessionId);
      }
    });
  }

  dispatched(t: Source, owner?: string) {
    const h = this.current(t.sessionId);
    return this.bound(h,t,owner) && t.status==='running' && this.append(h,{kind:'dispatched'},'started',this.now());
  }

  decision(t: Source, owner: string, requestId: string) {
    const h = this.current(t.sessionId);
    return this.bound(h,t,owner) && t.status==='waiting' && !!requestId &&
      this.append(h,{kind:'decision'},requestId,this.now());
  }

  wait(sid: string, stage: WaitStage, n: number, total: number, waitId: string) {
    if (!waitId || !Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(total) || total < 1 || n > total) return false;
    return this.atomic(() => {
      const h = this.current(sid);
      if (!h || h.closed) return false;
      const wait = key(waitId);
      const prior = this.db.prepare('SELECT * FROM pi_run_waits WHERE sid=? AND wait_key=?').get(sid,wait);
      if (prior) {
        if (prior.task_id!==h.task_id || prior.run_id!==h.run_id || prior.authority!==h.authority ||
            prior.total!==total || prior.stage!=='waiting' || Number(prior.finished)>n ||
            (stage==='waiting' && prior.finished===n)) return false;
        this.db.prepare('UPDATE pi_run_waits SET stage=?,finished=? WHERE sid=? AND wait_key=?')
          .run(stage,n,sid,wait);
      } else {
        if (stage!=='waiting') return false;
        this.db.prepare('INSERT INTO pi_run_waits VALUES(?,?,?,?,?,?,?,?)')
          .run(sid,wait,h.task_id,h.run_id,h.authority,stage,n,total);
      }
      return this.append(h,{kind:stage,finished:n,total},wait+':'+n,this.now());
    });
  }

  /** The active task mapping and both live sessions are checked again. A read never claims or reconciles. */
  read(taskId: string, runId: string, owner: string): RunProgress | undefined {
    const rows = this.db.prepare(`SELECT p.seq,p.kind,p.at,p.finished,p.total,p.reason,p.version FROM pi_run_heads h
      JOIN pi_run_progress p ON p.task_id=h.task_id AND p.run_id=h.run_id AND p.sid=h.sid AND p.owner=h.owner
      JOIN sessions a ON a.id=h.owner JOIN sessions w ON w.id=h.sid
      WHERE h.active=1 AND h.task_id=? AND h.run_id=? AND h.owner=?
        AND json_extract(a.data,'$.kind')='assistant' AND NOT json_extract(a.data,'$.archived')
        AND json_extract(w.data,'$.kind')='task' AND json_extract(w.data,'$.taskId')=h.task_id
        AND NOT json_extract(w.data,'$.archived') AND NOT coalesce(json_extract(w.data,'$.takeover'),0)
        AND NOT coalesce(json_extract(w.data,'$.privateAssignmentHistory'),0)
        AND NOT coalesce(json_extract(w.data,'$.isChild'),0) AND json_extract(w.data,'$.parentId') IS NULL
      ORDER BY p.seq`).all(taskId,runId,owner);
    if (!rows.length) return;
    const milestones = rows.map(row => Object.fromEntries(Object.entries(row).filter(([,value]) => value !== null)));
    return parseRunProgress({runId,seq:rows.length,milestones});
  }
}
