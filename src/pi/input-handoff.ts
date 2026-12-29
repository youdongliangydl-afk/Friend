import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { PiCatalog, StoredSession } from './catalog';
import { readTranscript } from './engine-history';
import type { QueueItem } from './shared';

export type InputStamp = {
  sid: string;
  piSessionId: string;
  requestId: string;
  revision: number;
  operationId: string;
  parentId: string | null;
  cancelled?: true;
};

export function installInputHandoffs(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_input_handoffs(
      sid TEXT NOT NULL, request_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
      operation_id TEXT NOT NULL UNIQUE,
      action TEXT NOT NULL CHECK(action IN ('send','edit','steer','remove')),
      phase TEXT NOT NULL CHECK(phase IN ('admitted','dispatching','editing','received','cancelled','superseded')),
      binding TEXT, entry_id TEXT, cancelled_at INTEGER,
      PRIMARY KEY(sid,request_id,revision)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS pi_handoff_active ON pi_input_handoffs(sid,request_id)
      WHERE phase IN ('admitted','dispatching');
    CREATE UNIQUE INDEX IF NOT EXISTS pi_handoff_edit ON pi_input_handoffs(sid,request_id)
      WHERE phase='editing';
  `);
}

// Bind to the actual workspace and Pi file. A name, a copied branch or a newly
// created directory at the same path is insufficient. Store no paths or prompt text.
type WorkspaceIdentity = Pick<BigIntStats, 'dev' | 'ino'>;
function binding(s: StoredSession, workspace?: WorkspaceIdentity) {
  if (!s.file || !s.piSessionId) return;
  try {
    const identity = (path: string, directory: boolean) => {
      const item = lstatSync(path, { bigint: true });
      if (
        !(directory ? item.isDirectory() : item.isFile()) ||
        realpathSync.native(path) !== path ||
        (directory && workspace && (workspace.dev !== item.dev || workspace.ino !== item.ino))
      )
        throw Error('会话目录或文件已变更');
      return [path, String(item.dev), String(item.ino), String(item.birthtimeNs)];
    };
    return createHash('sha256')
      .update(
        JSON.stringify([
          s.id,
          s.piSessionId,
          s.transcriptCwd ?? s.workspace,
          identity(s.workspace, true),
          identity(s.file, false),
        ]),
      )
      .digest('hex');
  } catch {
    return;
  }
}

// A draft withdrawal uses the ordinary native removal operation. Stamp the
// intent in the existing receipt ID so replay after a crash keeps the payload.
export const withdrawalId = () => 'draft:' + randomUUID();

type Edit = 'edit' | 'remove' | 'steer';
type Receipt = {
  id: string;
  inputRevision?: number;
  inputOperation?: string;
  entryId?: string;
  status?: 'queued' | 'sent' | 'consumed' | 'cancelled' | 'rejected';
};

export class InputHandoffs {
  constructor(private readonly catalog: PiCatalog) {}
  private get db() {
    return this.catalog.db;
  }

  admit(sid: string, request: string) {
    this.db
      .prepare(
        `INSERT INTO pi_input_handoffs(sid,request_id,revision,operation_id,action,phase)
      VALUES(?,?,1,?,'send','admitted')`,
      )
      .run(sid, request, randomUUID());
  }

  // This is the last step before child.send, including buffered sends on a cold start.
  dispatch(s: StoredSession, request: string, workspace?: WorkspaceIdentity) {
    const key = binding(s, workspace);
    if ((workspace || s.file || s.piSessionId) && !key)
      throw Error('会话文件或项目目录已变更，请核对后再发送。');
    const row = this.db
      .prepare(
        `UPDATE pi_input_handoffs SET phase='dispatching',binding=?
      WHERE sid=? AND request_id=? AND phase='admitted'
      AND EXISTS (SELECT 1 FROM commands WHERE sid=? AND id=? AND state='queued')
      RETURNING revision,operation_id`,
      )
      .get(key ?? null, s.id, request, s.id, request);
    if (!row) throw Error('消息已投递或已失效，不能重复发送。');
    return { inputRevision: Number(row.revision), inputOperation: String(row.operation_id) };
  }

  branchMatches(s: StoredSession, request: string) {
    const key = binding(s);
    return (
      !!key &&
      !!this.db
        .prepare(
          `SELECT 1 FROM pi_input_handoffs
      WHERE sid=? AND request_id=? AND binding=? AND phase IN ('dispatching','received')`,
        )
        .get(s.id, request, key)
    );
  }

  // Hold the proposed plain text only in the existing outstanding-input payload.
  // Its old revision remains authoritative until Pi consumes it or confirms the edit.
  beginEdit(sid: string, item: QueueItem, editId: string, action: Edit, text?: string) {
    const revision = item.revision ?? 0;
    this.catalog.atomic(() => {
      const inserted = this.db
        .prepare(
          `INSERT INTO pi_input_handoffs
        (sid,request_id,revision,operation_id,action,phase,binding)
        SELECT h.sid,h.request_id,h.revision+1,?,?,'editing',h.binding FROM pi_input_handoffs h
        JOIN commands c ON c.sid=h.sid AND c.id=h.request_id
        WHERE h.sid=? AND h.request_id=? AND h.revision=? AND h.phase='dispatching'
          AND c.state='queued' AND c.payload IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pi_input_handoffs p WHERE p.sid=h.sid
            AND p.request_id=h.request_id AND p.phase='editing')`,
        )
        .run(editId, action, sid, item.id, revision);
      if (!inserted.changes) throw Error('排队消息正在修改或已开始处理，请刷新后核对。');
      if (action === 'edit')
        this.db
          .prepare("UPDATE commands SET payload=json_set(payload,'$.pendingText',?) WHERE sid=? AND id=?")
          .run(text!, sid, item.id);
    });
    return revision + 1;
  }

  finishEdit(sid: string, editId: string, accepted: boolean) {
    const commit = () => {
      const edit = this.db
        .prepare(
          `SELECT request_id,revision,action,phase FROM pi_input_handoffs
        WHERE sid=? AND operation_id=? AND action!='send'`,
        )
        .get(sid, editId);
      if (!edit) return false;
      // The revised entry may have been consumed before queueEdited arrived.
      if (edit.phase !== 'editing') return accepted && edit.phase === 'received';
      const id = String(edit.request_id);
      if (!accepted) {
        this.db.prepare(`DELETE FROM pi_input_handoffs WHERE operation_id=? AND phase='editing'`).run(editId);
        this.db
          .prepare("UPDATE commands SET payload=json_remove(payload,'$.pendingText') WHERE sid=? AND id=?")
          .run(sid, id);
        return false;
      }
      const revision = Number(edit.revision);
      const previous = this.db
        .prepare(
          `UPDATE pi_input_handoffs SET phase='superseded'
        WHERE sid=? AND request_id=? AND revision=? AND phase='dispatching'`,
        )
        .run(sid, id, revision - 1);
      if (!previous.changes) return false;
      this.db.prepare("UPDATE pi_input_handoffs SET phase='dispatching' WHERE operation_id=?").run(editId);
      if (edit.action === 'remove') {
        if (editId.startsWith('draft:')) {
          // Keep the original revision and material handles until restoreDraft
          // atomically moves them into the draft. A failed restore is retryable.
          this.catalog.rejectedInput(id, sid, revision - 1);
          if (!this.catalog.queueItem(id, sid)?.unconsumed) throw Error('排队消息已变化，请核对。');
          this.settled(sid, id, 'discarded');
          return true;
        }
        if (!this.catalog.mark(id, sid, 'discarded')) throw Error('排队消息已变化，请核对。');
        return true;
      }
      const applied = this.db
        .prepare(
          `UPDATE commands SET payload=json_remove(json_set(payload,
        '$.revision',?,'$.text',coalesce(json_extract(payload,'$.pendingText'),json_extract(payload,'$.text')),
        '$.mode',CASE WHEN ?='steer' THEN 'steer' ELSE json_extract(payload,'$.mode') END),'$.pendingText')
        WHERE sid=? AND id=? AND state IN ('queued','uncertain') AND payload IS NOT NULL`,
        )
        .run(revision, edit.action, sid, id);
      if (!applied.changes) throw Error('排队消息已变化，请核对。');
      return true;
    };
    return this.db.isTransaction ? commit() : this.catalog.atomic(commit);
  }

  withdrawn(sid: string, id: string, revision: number) {
    return !!this.db.prepare(`SELECT 1 FROM pi_input_handoffs
      WHERE sid=? AND request_id=? AND revision=? AND action='remove'
        AND phase='cancelled' AND operation_id GLOB 'draft:*'`).get(sid, id, revision + 1);
  }

  // A live SDK ack is scoped to its worker and operation. A revision selected by Pi
  // can overtake queueEdited. In that case its receipt itself proves the new edit.
  accepts(s: StoredSession, event: Receipt, stopping = false) {
    const key = binding(s);
    if (!key || !s.file || !s.piSessionId) return false;
    // A stale 'consumed' after an abort cannot revive the cancelled user row,
    // even if the cancellation ack was lost and both refer to the same operation.
    if (
      event.status === 'consumed' &&
      (stopping ||
        this.db
          .prepare("SELECT 1 FROM commands WHERE id=? AND sid=? AND state='uncertain'")
          .get(event.id, s.id))
    ) {
      try {
        const branch = readTranscript(
          s.file,
          this.catalog.dir(s.id),
          s.transcriptCwd ?? s.workspace,
          s.piSessionId,
        ).branch;
        const entry = branch.find((e) => e.id === event.entryId);
        if (entry?.type === 'message' && entry.message.role === 'user') {
          const stamp = (entry.message as { forestInput?: InputStamp }).forestInput;
          if (
            !stamp ||
            stamp.cancelled ||
            stamp.operationId !== event.inputOperation ||
            stamp.requestId !== event.id ||
            stamp.sid !== s.id ||
            stamp.piSessionId !== s.piSessionId ||
            stamp.revision !== event.inputRevision ||
            stamp.parentId !== entry.parentId
          )
            return false;
        } else if (
          entry?.type !== 'custom_message' ||
          entry.customType !== 'forest_child_report' ||
          entry.details !== event.id
        )
          return false;
      } catch {
        return false;
      }
    }
    return this.current(s.id, event, key);
  }

  private current(sid: string, event: Receipt, key: string) {
    if (!event.inputOperation || !Number.isSafeInteger(event.inputRevision)) return false;
    const row = this.db
      .prepare(
        `SELECT phase,action,binding FROM pi_input_handoffs
      WHERE sid=? AND request_id=? AND revision=? AND operation_id=?
        AND phase IN ('dispatching','editing')`,
      )
      .get(sid, event.id, event.inputRevision!, event.inputOperation);
    if (!row || row.binding !== key) return false;
    if (row.phase === 'editing')
      return !!event.entryId && row.action !== 'remove' && this.finishEdit(sid, event.inputOperation, true);
    return true;
  }

  // Called inside the same transaction as commands and assistant_events. A pending
  // edit loses if Pi has already taken its original revision.
  settled(sid: string, id: string, state: 'consumed' | 'discarded', entryId?: string) {
    this.db
      .prepare(
        `UPDATE pi_input_handoffs SET phase='superseded'
      WHERE sid=? AND request_id=? AND phase='editing'`,
      )
      .run(sid, id);
    this.db
      .prepare(
        `UPDATE pi_input_handoffs SET phase=?,entry_id=?,cancelled_at=?
      WHERE sid=? AND request_id=? AND phase IN ('admitted','dispatching')`,
      )
      .run(
        state === 'consumed' ? 'received' : 'cancelled',
        entryId ?? null,
        state === 'discarded' ? Date.now() : null,
        sid,
        id,
      );
  }

  // Passive repair only. Read the active branch once per affected session, outside
  // the transaction. Ambiguous, missing, malformed and legacy rows stay uncertain.
  reconcile() {
    const pending = this.db
      .prepare(
        `SELECT h.sid,h.request_id,h.operation_id,h.binding,h.revision,h.phase,h.action
      FROM pi_input_handoffs h JOIN commands c ON c.id=h.request_id AND c.sid=h.sid
      WHERE h.phase IN ('dispatching','editing') AND h.binding IS NOT NULL AND c.state='uncertain'`,
      )
      .all();
    const sessions = new Map<string, typeof pending>();
    for (const row of pending) {
      const sid = String(row.sid);
      const rows = sessions.get(sid) ?? [];
      rows.push(row);
      sessions.set(sid, rows);
    }
    for (const [sid, rows] of sessions) {
      const s = this.catalog.sessions.get(sid);
      if (!s?.file || !s.piSessionId) continue;
      const key = binding(s);
      if (!key || !rows.some((r) => r.binding === key)) continue;
      let branch;
      try {
        branch = readTranscript(
          s.file,
          this.catalog.dir(sid),
          s.transcriptCwd ?? s.workspace,
          s.piSessionId,
        ).branch;
      } catch {
        continue;
      }
      const receipts = new Map<string, { stamp: InputStamp; entryId: string } | null>();
      const edits = new Map<string, (InputStamp & { action: Edit }) | null>();
      for (const entry of branch) {
        if (typeof entry.id !== 'string' || !entry.id) continue;
        if (entry.type === 'custom' && entry.customType === 'friend_queue_edit') {
          const stamp = entry.data as InputStamp & { action: Edit };
          if (stamp?.sid === sid && stamp.piSessionId === s.piSessionId && stamp.parentId === entry.parentId)
            edits.set(stamp.operationId, edits.has(stamp.operationId) ? null : stamp);
        }
        if (entry.type !== 'message' || entry.message?.role !== 'user') continue;
        const stamp = (entry.message as { forestInput?: InputStamp }).forestInput;
        if (
          stamp?.sid !== sid ||
          stamp.piSessionId !== s.piSessionId ||
          stamp.parentId !== entry.parentId ||
          (stamp.cancelled !== undefined && stamp.cancelled !== true)
        )
          continue;
        receipts.set(stamp.requestId, receipts.has(stamp.requestId) ? null : { stamp, entryId: entry.id });
      }
      if (binding(s) !== key) continue;
      for (const row of rows) {
        const id = String(row.request_id);
        if (row.phase === 'editing' && row.binding === key && !receipts.has(id)) {
          const edit = edits.get(String(row.operation_id));
          if (edit && edit.requestId === id && edit.revision === row.revision && edit.action === row.action)
            this.finishEdit(sid, edit.operationId, true);
        }
        const receipt = receipts.get(id);
        if (
          !receipt ||
          row.binding !== key ||
          row.revision !== receipt.stamp.revision ||
          row.operation_id !== receipt.stamp.operationId
        )
          continue;
        const { stamp, entryId } = receipt;
        this.catalog.atomic(() => {
          if (
            !this.current(
              sid,
              {
                id: stamp.requestId,
                inputOperation: stamp.operationId,
                inputRevision: stamp.revision,
                entryId,
              },
              key,
            )
          )
            return;
          this.catalog.mark(stamp.requestId, sid, stamp.cancelled ? 'discarded' : 'consumed', entryId);
        });
      }
    }
  }
}
