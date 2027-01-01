import { currentTransfer, previousAvailable, type ProjectTransfer } from './project-transfer';
import type { RestoredDraft } from './draft-restore';
import { migrateExecution } from './durable-storage';
import { persistMaterials, type PreparedMaterials } from './durable-materials';
import { ToolEffects, type EffectScope } from './tool-effects';
import { databaseFile } from './profile-location';
import { InputHandoffs } from './input-handoff';
import { applyMode, migrateMode, ModeStore } from './mode-store';
import { pauseGoal } from './goal-state';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Session, QueueItem, Pending, Settings, Message, AdvisorReview } from './shared';
import type { RoleBoundary } from './session-role';

export interface QuotaProcessingBinding {
  wakeId: string;
  runId: string;
  authority: number;
}
export interface StoredSession extends Session {
  /** Set only at creation of a live child. A local preference ends inheritance. */
  followDelegationPermission?: true;
  /** Host-owned identities for one delegated checkout, never renderer input. */
  delegationWorktree?: import('./delegation-worktree').DelegationWorktree;
  /** An explicit move binds two directory identities to this Work session only. */
  projectTransfer?: ProjectTransfer;
  // Main-process directory identity, never part of a renderer snapshot.
  personalHome?: import('./project-target').ProjectCertificate & {
    previous?: import('./project-target').ProjectCertificate;
  };
  draftRestore?: RestoredDraft;
  /** Covers revocation and re-grant even if the resulting policy looks identical. */
  effectEpoch?: number;
  /** Only set at spawn. Follow-ups and worker restarts keep the same restriction. */
  readFiles?: string[];
  /** Only opaque digests, kept out of renderer snapshots and model context. */
  goalLedger?: { facts: string[]; approvals: string[] };
  /** A user-selected reviewer must not follow an edited profile to a different service. */
  advisorTarget?: string;
  imageUsage?: { count: number; bytes: number };
  contextPercent?: number;
  disabledTools?: string[];
  quotaScope?: {
    entryId: string;
    context?: string;
    noTerminal?: boolean;
    userRequestId?: string;
    userText?: string;
    processing?: [string, string | QuotaProcessingBinding | null][];
  };
  file?: string;
  piSessionId?: string;
  transcriptCwd?: string;
  priorEntryIds?: string[];
  /** Copied history stays visible, but is not a cache sample of the new thread. */
  cacheAfter?: string;
  /** Main Agent change boundaries; stripped from public snapshots and never written into the transcript. */
  roleHistory?: RoleBoundary[];
}
export function publicSession({
  followDelegationPermission,
  delegationWorktree,
  projectTransfer,
  personalHome,
  draftRestore,
  effectEpoch,
  goalLedger,
  advisorTarget,
  file,
  piSessionId,
  transcriptCwd,
  priorEntryIds,
  cacheAfter,
  disabledTools,
  quotaScope,
  imageUsage,
  contextPercent,
  roleHistory,
  ...summary
}: StoredSession): Session {
  if (delegationWorktree && delegationWorktree.child === summary.id &&
      delegationWorktree.owner === summary.parentId && delegationWorktree.checkout.path === summary.workspace)
    Object.assign(summary, { delegationWorktreeName: basename(summary.workspace) });
  if (projectTransfer && currentTransfer({ ...summary, projectTransfer, personalHome }) && previousAvailable(projectTransfer))
    Object.assign(summary, { previousWorkspace: projectTransfer.previous.path });
  return draftRestore ? { ...summary, restoredDraft: true } : summary;
}
export function active(s: Session) {
  return ['starting', 'running', 'waiting'].includes(s.status);
}

// Pi's JSONL is the conversation. SQLite stores only desktop/cross-session facts and
// outstanding input. A committed command id survives a broken connection to the worker.
export class PiCatalog {
  readonly db: DatabaseSync;
  readonly modes: ModeStore;
  // Deployment switches only reduce startup work. Live receipts, duplicate
  // protection, unresolved operations and the user's manual controls stay on.
  readonly reconcileOnBoot = process.env.FRIEND_DURABLE_RECEIPTS !== '0';
  readonly inputs = new InputHandoffs(this);
  readonly effects = new ToolEffects(this);
  readonly sessions = new Map<string, StoredSession>();
  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(databaseFile(root));
    try {
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA secure_delete=ON;
        PRAGMA busy_timeout=4000;
      `);
      migrateExecution(this.db, () => this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, sid TEXT NOT NULL, created INTEGER NOT NULL,
        state TEXT NOT NULL, payload TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS commands_session ON commands(sid,created);
      CREATE TABLE IF NOT EXISTS pi_input_receipts(
        request_id TEXT PRIMARY KEY, sid TEXT NOT NULL, entry_id TEXT NOT NULL, mode TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY, sid TEXT NOT NULL, at INTEGER NOT NULL,
        actor TEXT NOT NULL, tool TEXT, approved INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS external_calls(
        id TEXT PRIMARY KEY, sid TEXT NOT NULL UNIQUE, call_id TEXT NOT NULL, target TEXT NOT NULL, issued INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS assistant_events(
        request_id TEXT PRIMARY KEY, sid TEXT NOT NULL, entry_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_team_tasks(
        root TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(root,id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_team_tasks_owner ON pi_team_tasks(json_extract(data,'$.owner'))
        WHERE json_extract(data,'$.status')='in_progress';
      CREATE TABLE IF NOT EXISTS message_annotations(
        sid TEXT NOT NULL, entry_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(sid,entry_id,kind)
      ) STRICT;
      `));
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.db.exec("UPDATE commands SET state='uncertain' WHERE state='queued'");
    this.effects.interrupt();
    this.modes = new ModeStore(this.db);
    for (const row of this.db.prepare('SELECT data FROM sessions').all()) {
      const s = JSON.parse(String(row.data)) as StoredSession;
      s.temporary ??= s.workspace.startsWith(join(root, 'workspaces') + '/');
      // The old create mode used the PTC base. Retire the entry only for user chats.
      if (s.kind === 'chat' && s.agentMode === 'create' && !s.taskId) {
        applyMode(s, this.modes.get('ptc'), root);
        this.save(s);
      }
      if (migrateMode(s)) this.save(s);
      const legacy = s as StoredSession & { programmaticTools?: boolean };
      if ('programmaticTools' in legacy || (s.kind === 'chat' && !s.parentId && !s.taskId && !s.agentMode)) {
        if (!s.agentMode && s.kind === 'chat' && !s.taskId && !s.parentId)
          applyMode(s, this.modes.get(legacy.programmaticTools === true ? 'ptc' : 'standard'), root);
        delete legacy.programmaticTools;
        this.save(s);
      }
      if (s.goal?.status === 'active') {
        pauseGoal(s, '上次运行已中断，请先核对实际结果再继续。');
        this.save(s);
      }
      if (active(s)) {
        s.status = 'interrupted';
        s.error = '上次执行已中断。请先核对实际结果，再决定是否继续。';
        this.save(s);
      }
      this.sessions.set(s.id, s);
    }
    if (this.reconcileOnBoot) this.reconcileInputs();
  }
  reconcileInputs() {
    this.inputs.reconcile();
  }
  inputBranchMatches(s: StoredSession, requestId: string) {
    return this.inputs.branchMatches(s, requestId);
  }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  dir(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('会话标识无效');
    return join(this.root, 'pi-sessions', id);
  }
  get(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw Error('找不到会话');
    return s;
  }
  list(): Session[] {
    return Array.from(this.sessions.values(), publicSession).sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated,
    );
  }
  create(
    settings: Settings,
    options: {
      title?: string;
      kind?: Session['kind'];
      workspace?: string;
      taskId?: string;
      parentId?: string;
      sideChat?: true;
      profileId?: string;
      agent?: Session['agent'];
      projectDiagnosis?: { readFiles: string[] };
    } = {},
  ) {
    const id = randomUUID();
    const folder = options.workspace || join(this.root, 'workspaces', id);
    if (!options.workspace) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const workspace = realpathSync.native(resolve(folder));
    if (!statSync(workspace).isDirectory()) throw Error('请选择项目目录');
    const choice=options.profileId??(options.kind==='assistant'?settings.modelAccounts?.defaults.personal:undefined);
    const profile = settings.profiles.find((p) =>
      choice===undefined?p.active:p.id===choice,
    );
    const s: StoredSession = {
      id,
      kind: options.kind ?? 'chat',
      ...(!options.parentId &&
        !options.taskId &&
        (!options.kind || options.kind === 'chat') &&
        settings.desktop?.advisorEnabled !== false &&
        settings.desktop?.advisorProfileId && { advisorProfileId: settings.desktop.advisorProfileId }),
      title: options.title?.trim().slice(0, 120) || '新会话',
      workspace,
      temporary: !options.workspace || workspace.startsWith(join(this.root, 'workspaces') + '/'),
      created: Date.now(),
      updated: Date.now(),
      model: profile?.model ?? '',
      profileId: options.profileId ?? profile?.id ?? (choice===null?'unselected':undefined),
      ...(options.agent && { agent: { ...options.agent }, thinkingChoice: options.agent.choice }),
      permission: settings.permission,
      pinned: false,
      archived: false,
      status: 'idle',
      taskId: options.taskId,
      parentId: options.parentId,
      ...(options.sideChat && { sideChat: true as const }),
      ...(options.projectDiagnosis && {
        projectDiagnosis: true as const,
        isChild: true as const,
        permission: 'ask' as const,
        readFiles: [...options.projectDiagnosis.readFiles],
        disabledTools: options.projectDiagnosis.readFiles.length ? [] : ['read'],
      }),
    };
    if (!s.parentId && !s.taskId && s.kind === 'chat')
      applyMode(s, this.modes.get(this.modes.defaultId), this.root);
    this.save(s);
    return s;
  }
  private persist(s: StoredSession) {
    this.db.prepare('INSERT INTO sessions(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(s.id, JSON.stringify(s));
  }
  save(s: StoredSession) {
    this.persist(s);
    this.sessions.set(s.id, s);
  }
  // The timer and live workers hold references to these sessions. Publish the
  // new waits only after the whole batch commits, including on startup.
  transitionQuotas(sessions: StoredSession[], state: 'waiting' | 'confirm') {
    if (!sessions.length) return;
    const updates = sessions.map((s) => {
      if (this.sessions.get(s.id) !== s || s.quota?.state !== (state === 'waiting' ? 'confirm' : 'waiting'))
        throw Error('额度等待记录已变化，请重新查看。');
      return { s, quota: { ...s.quota, state } };
    });
    this.atomic(() => {
      for (const { s, quota } of updates) this.persist({ ...s, quota });
    });
    for (const { s, quota } of updates) s.quota = quota;
  }
  queue(id: string): QueueItem[] {
    return this.db
      .prepare(
        "SELECT json_remove(payload,'$.pendingText') AS payload,state FROM commands WHERE sid=? AND payload IS NOT NULL ORDER BY created,rowid",
      )
      .all(id)
      .map((row) => ({ ...JSON.parse(String(row.payload)), status: row.state }));
  }
  queueItem(id: string, sid: string): QueueItem | undefined {
    const row = this.db
      .prepare("SELECT json_remove(payload,'$.pendingText') AS payload,state FROM commands WHERE id=? AND sid=? AND payload IS NOT NULL")
      .get(id, sid);
    return row ? { ...JSON.parse(String(row.payload)), status: row.state } : undefined;
  }
  internal(id: string, sid: string) {
    return !!this.db.prepare('SELECT 1 FROM assistant_events WHERE request_id=? AND sid=?').get(id, sid);
  }
  removeQueued(id: string, sid: string) {
    const remove = () => this.queueItem(id, sid)?.status === 'queued' && this.mark(id, sid, 'discarded');
    return this.db.isTransaction ? remove() : this.atomic(remove);
  }
  has(id: string, sid: string) {
    const row = this.db.prepare('SELECT sid FROM commands WHERE id=?').get(id);
    if (row && row.sid !== sid) throw Error('消息编号已被其他会话使用');
    return !!row;
  }
  admit(s: StoredSession, item: QueueItem, internal = false, ephemeral = false,
        materials?: PreparedMaterials, rearm?: () => boolean, admitted?: () => void, reserve?: () => void) {
    this.atomic(() => {
      if (rearm) {
        // Only the pre-IPC internal command belonging to the active review
        // attempt can be posted once. Its original id and handoff stay intact.
        if (!internal || !ephemeral || materials || s.kind !== 'assistant' || !rearm() ||
            this.db.prepare(`UPDATE commands SET state='queued' WHERE sid=? AND id=?
              AND state='uncertain' AND payload IS NULL`).run(s.id, item.id).changes !== 1)
          throw Error('无法确认原核验是否已投递。');
        this.save(s);
        return;
      }
      if (materials) {
        if (materials.sid !== s.id || materials.requestId !== item.id || ephemeral || internal)
          throw Error('附件归属无效，请重新选择。');
        persistMaterials(this.db,materials);
      }
      reserve?.();
      this.db
        .prepare("INSERT INTO commands VALUES (?,?,?,'queued',?)")
        .run(item.id, s.id, Date.now(), ephemeral ? null : JSON.stringify({ ...item, revision: 1 }));
      this.inputs.admit(s.id, item.id);
      admitted?.();
      if (internal) this.db.prepare('INSERT INTO assistant_events VALUES(?,?,NULL)').run(item.id, s.id);
      this.save(s);
    });
  }
  eventIds(sid: string) {
    return new Set(
      this.db
        .prepare('SELECT entry_id FROM assistant_events WHERE sid=? AND entry_id IS NOT NULL')
        .all(sid)
        .map((row) => String(row.entry_id)),
    );
  }
  // Tied to the original Pi entry, never appended as messages or copied into a fork.
  annotations(sid: string) {
    const reactions: Record<string, string[]> = Object.create(null);
    const reviews: Record<string, AdvisorReview[]> = Object.create(null);
    const replyFeedback: Record<string, string> = Object.create(null);
    for (const row of this.db
      .prepare('SELECT entry_id,kind,data FROM message_annotations WHERE sid=?')
      .all(sid)) {
      if (row.kind === 'feedback') {
        const note: unknown = JSON.parse(String(row.data))?.[0];
        if (typeof note === 'string') replyFeedback[String(row.entry_id)] = note;
        continue;
      }
      const dest = row.kind === 'reaction' ? reactions : reviews;
      dest[String(row.entry_id)] = JSON.parse(String(row.data));
    }
    return { reactions, reviews, replyFeedback };
  }
  annotate(sid: string, entryId: string, kind: 'reaction' | 'review' | 'feedback', values: string[] | AdvisorReview[]) {
    if (values.length) {
      this.db
        .prepare('INSERT OR REPLACE INTO message_annotations VALUES(?,?,?,?)')
        .run(sid, entryId, kind, JSON.stringify(values));
    } else {
      this.db
        .prepare('DELETE FROM message_annotations WHERE sid=? AND entry_id=? AND kind=?')
        .run(sid, entryId, kind);
    }
  }
  mark(id: string, sid: string, state: 'consumed' | 'uncertain' | 'discarded', entryId?: string) {
    const commit = () => {
      const command = entryId && state === 'consumed' ? this.queueItem(id, sid) : undefined;
      const result = this.db.prepare(`UPDATE commands SET state=?,
        payload=CASE WHEN ?='uncertain' THEN payload ELSE NULL END
        WHERE id=? AND sid=? AND state IN ('queued','uncertain')
          AND (payload IS NOT NULL OR state='queued' OR
            (? IS NOT NULL AND EXISTS (SELECT 1 FROM assistant_events WHERE sid=? AND request_id=? AND entry_id IS NULL)))`)
        .run(state, state, id, sid, entryId ?? null, sid, id);
      if (!result.changes) return false;
      if (state !== 'uncertain') this.inputs.settled(sid, id, state, entryId);
      if (entryId && state === 'consumed') {
        this.db.prepare('UPDATE assistant_events SET entry_id=? WHERE request_id=? AND sid=? AND entry_id IS NULL')
          .run(entryId, id, sid);
        if (command && this.sessions.get(sid)?.taskId)
          this.db.prepare('INSERT OR IGNORE INTO pi_input_receipts VALUES(?,?,?,?)')
            .run(id, sid, entryId, command.mode);
      }
      return true;
    };
    return this.db.isTransaction ? commit() : this.atomic(commit);
  }
  // A verified rejection is stronger than a missing acknowledgement. Keep the
  // same uncertain state for draft recovery and never requeue either kind.
  rejectedInput(id: string, sid: string, revision: number) {
    this.db.prepare(`UPDATE commands SET state='uncertain', payload=json_set(payload,'$.unconsumed',json('true'))
      WHERE sid=? AND id=? AND state IN ('queued','uncertain') AND payload IS NOT NULL
        AND json_extract(payload,'$.revision')=?`).run(sid, id, revision);
  }
  interrupted(sid: string) {
    this.db.prepare("UPDATE commands SET state='uncertain' WHERE sid=? AND state='queued'").run(sid);
  }
  record(sid: string, req: Pending, actor: string, value: boolean | string,
         effect?: { operationId: string; scope: EffectScope }) {
    this.atomic(() => {
      if (value === true && req.tool === 'mcp_call' && req.risk === 'external') {
        if (!req.callId || !req.target || this.unresolved(sid).length) throw Error('请先核实上次外部操作。');
        // Persist before returning the approval to the worker. A disconnect cannot be interpreted as rejection.
        this.db
          .prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)')
          .run(req.id, sid, req.callId, req.target, Date.now());
      }
      if (effect) {
        if (sid !== effect.scope.sid) throw Error('操作和审批所属会话不一致。');
        if (value === true) this.effects.approve(effect.scope, effect.operationId, req);
        else this.effects.reject(effect.scope, effect.operationId, req);
      }
      this.db
        .prepare('INSERT INTO decisions VALUES(?,?,?,?,?,?)')
        .run(req.id, sid, Date.now(), actor, req.tool ?? null, Number(value !== false));
    });
  }
  unresolved(sid: string) {
    return this.db
      .prepare('SELECT id,target,issued AS at FROM external_calls WHERE sid=?')
      .all(sid)
      .map((row) => ({ id: String(row.id), target: String(row.target), at: Number(row.at) }))
      .concat(this.effects.pending(sid));
  }
  receipt(sid: string, message: Message) {
    if (
      message.role !== 'tool' ||
      message.running ||
      message.tool !== 'mcp_call' ||
      !message.callId ||
      message.outcome !== 'ok'
    )
      return;
    // Legacy workers only. A new operation requires its own host-issued ID.
    this.db.prepare(`DELETE FROM external_calls WHERE sid=? AND call_id=?
      AND NOT EXISTS(SELECT 1 FROM pi_tool_effects e WHERE e.approval=external_calls.id)`)
      .run(sid, message.callId);
  }
  verified(sid: string, id: string) {
    if (active(this.get(sid))) throw Error('请先等待操作结束或停止会话');
    this.atomic(() => {
      if (!this.unresolved(sid).some(row => row.id === id)) throw Error('核实记录已变化');
      const removed = this.db.prepare('DELETE FROM external_calls WHERE sid=? AND id=?').run(sid, id).changes;
      if (!this.effects.verified(sid, id) && !removed) throw Error('核实记录已变化');
    });
  }
  forget(id: string) {
    this.effects.forget(id);
    this.db.prepare('DELETE FROM pi_team_tasks WHERE root=?').run(id);
    this.db.prepare('DELETE FROM message_annotations WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM assistant_events WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM external_calls WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM pi_input_receipts WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM pi_input_handoffs WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM commands WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM decisions WHERE sid=?').run(id);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ptc_checkpoints'").get())
      this.db.prepare('DELETE FROM ptc_checkpoints WHERE sid=?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    this.sessions.delete(id);
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verified_delivery_files'").get())
      this.db.prepare('DELETE FROM verified_delivery_files WHERE session_id=?').run(id);
  }
  close() {
    this.db.close();
  }
}
