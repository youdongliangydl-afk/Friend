import { delegationWorkspace } from './delegation-worktree';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentCheckpoints } from './agent-checkpoints';
import type { StoredSession } from './catalog';
import type { ChildReports } from './child-reports';
import { delegationProfile } from './delegation-profile';
import { readTranscript } from './engine-history';
import type { PiHost } from './host';
import type { InputStamp } from './input-handoff';
import { fullToolMode } from './mode-types';
import { effectDigest as digest } from './tool-effect-contract';
import { toolAuthorityDigest } from './tool-effects';

export const spawnLedgerTables = ['pi_spawn_ledger'] as const;
export const spawnLedgerTriggers = [
  'pi_spawn_witness_input', 'pi_spawn_forget_session', 'pi_spawn_forget_command',
] as const;

// This mapping exists before the child command is admitted. Record the original
// input operation in the same commit as admission. An absent witness never grants
// permission to post the command. No prompt, role text or filesystem path here.
export function installSpawnLedger(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_spawn_ledger(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, turn TEXT NOT NULL, call_id TEXT NOT NULL,
      revision INTEGER NOT NULL, signature TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
      child TEXT UNIQUE, request TEXT UNIQUE, child_scope TEXT, operation TEXT UNIQUE,
      UNIQUE(owner,turn,call_id),
      CHECK((child IS NULL)=(request IS NULL) AND (child IS NULL)=(child_scope IS NULL)),
      CHECK(request IS NOT NULL OR operation IS NULL)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS pi_spawn_witness_input AFTER INSERT ON pi_input_handoffs
      WHEN NEW.phase='admitted' AND NEW.revision=1 AND NEW.action='send'
    BEGIN
      UPDATE pi_spawn_ledger SET operation=NEW.operation_id
        WHERE child=NEW.sid AND request=NEW.request_id AND operation IS NULL
          AND EXISTS(SELECT 1 FROM commands WHERE id=NEW.request_id AND sid=NEW.sid AND state='queued');
    END;
    CREATE TRIGGER IF NOT EXISTS pi_spawn_forget_session AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_spawn_ledger WHERE owner=OLD.id;
      UPDATE pi_spawn_ledger SET child=NULL,request=NULL,child_scope=NULL,operation=NULL WHERE child=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_spawn_forget_command AFTER DELETE ON commands BEGIN
      DELETE FROM pi_spawn_ledger WHERE owner=OLD.sid AND turn=OLD.id;
      UPDATE pi_spawn_ledger SET child=NULL,request=NULL,child_scope=NULL,operation=NULL
        WHERE child=OLD.sid AND request=OLD.id;
    END;
  `);
}

type Origin = { id: string; owner: string; turn: string; request: string };
export type SpawnClaim = Origin & {
  child: StoredSession;
  disposition: 'fresh' | 'existing' | 'uncertain';
};
export type SpawnReference = Origin & { child: string; bound: boolean };
type Row = Origin & {
  call_id: string;
  revision: number;
  signature: string;
  source: string;
  scope: string;
  child: string;
  child_scope: string;
  operation: string | null;
};
type Handoff = {
  entry_id: string;
  operation_id: string;
  revision: number;
  binding: string;
};
type Branch = ReturnType<typeof readTranscript>['branch'];

// Migration registration imports this module before PiCatalog is initialized.
function active(s: StoredSession) {
  return s.status === 'starting' || s.status === 'running' || s.status === 'waiting';
}

function invalid(): never {
  throw Error('原派工、来源或权限已变化，请先核对现有子任务。');
}

function policy(s: StoredSession) {
  return digest([
    s.id, s.kind, s.parentId, s.taskId, s.delegationRoot, s.takeover, s.managed,
    s.effectEpoch, s.permission, s.archived, s.workspace, s.branch, s.workMode ?? 'normal',
    s.agentMode, s.agentModeDefinition?.version, s.disabledTools, s.readFiles,
    s.profileId, s.model, s.agent, s.thinkingChoice, s.projectDiagnosis,
    ...(s.delegationWorktree ? [s.delegationWorktree] : []),
  ]);
}

// Verify the precise input and its position on the active Pi branch. A caller's
// request id (and, on ordinary Work, an absent currentUserEntryId) is insufficient.
function userIndex(branch: Branch, s: StoredSession, request: string, input: Handoff) {
  const i = branch.findLastIndex(e => e.type === 'message' && e.message.role === 'user');
  const entry = branch[i];
  if (entry?.type !== 'message' || entry.id !== input.entry_id) return invalid();
  const stamp = (entry.message as { forestInput?: InputStamp }).forestInput;
  if (!stamp || stamp.cancelled || stamp.sid !== s.id || stamp.piSessionId !== s.piSessionId ||
    stamp.requestId !== request || stamp.operationId !== input.operation_id ||
    stamp.revision !== input.revision || stamp.parentId !== entry.parentId) return invalid();
  return i;
}

function history(branch: Branch, start: number, call: string, child?: string) {
  let anchor = -1;
  let args: Record<string, unknown> | undefined;
  let awaiting = false;
  let received = false;
  for (let i = start + 1; i < branch.length; i++) {
    const e = branch[i];
    if (e.type !== 'message') continue;
    const message = e.message;
    if (message.role === 'assistant') {
      awaiting = false;
      for (const block of message.content) {
        if (block.type !== 'toolCall' || digest(block.id) !== call) continue;
        if (block.name !== 'spawn_agent' || !block.arguments) return invalid();
        if (!args) {
          anchor = i;
          args = block.arguments;
        } else if (!child || digest(args) !== digest(block.arguments)) return invalid();
        awaiting = true;
      }
    } else if (awaiting && message.role === 'toolResult' && digest(message.toolCallId) === call) {
      awaiting = false;
      if (!child) return invalid();
      if (message.isError !== false || message.toolName !== 'spawn_agent' ||
        message.content.length !== 1 || message.content[0].type !== 'text') continue;
      try {
        if (JSON.parse(message.content[0].text)?.id === child) received = true;
      } catch { /* Malformed output is not an acknowledgement. */ }
    }
  }
  if (!args || typeof args.prompt !== 'string' || (!child && !awaiting)) return invalid();
  return { args, prompt: args.prompt.trim(), received, seal: digest(branch.slice(start, anchor + 1)) };
}

export class SpawnLedger {
  constructor(private readonly host: PiHost) {}

  private get db() { return this.host.catalog.db; }

  private live(s: StoredSession, turn: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!active(s) || this.host.stopping(s.id) || this.host.currentRequestId(s.id) !== turn ||
      this.host.catalog.sessions.get(s.id) !== s || this.host.extension.recoveryReady?.() === false)
      return invalid();
  }

  private session(s: StoredSession) {
    const data = this.db.prepare('SELECT data FROM sessions WHERE id=?').get(s.id)?.data;
    if (typeof data !== 'string' || this.host.catalog.sessions.get(s.id) !== s) return invalid();
    const stored = JSON.parse(data) as StoredSession;
    if (policy(stored) !== policy(s) || active(stored) !== active(s) || stored.piSessionId !== s.piSessionId ||
      stored.file !== s.file || stored.transcriptCwd !== s.transcriptCwd) return invalid();
  }

  private profile(s: StoredSession) {
    const p = this.host.config.get().profiles.find(p => p.id === s.profileId);
    if (!p || p.locked || p.unlocking || p.model !== s.model) return invalid();
    return digest([policy(s), p.provider, p.api, p.baseUrl]);
  }

  private input(s: StoredSession, turn: string) {
    const row = this.db.prepare(`
      SELECT h.entry_id,h.operation_id,h.revision,h.binding FROM pi_input_handoffs h
        JOIN commands c ON c.sid=h.sid AND c.id=h.request_id AND c.state='consumed'
      WHERE h.sid=? AND h.request_id=? AND h.phase='received' AND h.cancelled_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM commands t WHERE t.sid=c.sid AND t.state='consumed' AND t.rowid>c.rowid)
    `).all(s.id, turn);
    if (row.length !== 1 || !row[0].entry_id || !row[0].binding) return invalid();
    return row[0] as Handoff;
  }

  private branch(s: StoredSession, turn: string) {
    if (!s.piSessionId || !s.file || !this.host.catalog.inputBranchMatches(s, turn)) return invalid();
    return readTranscript(s.file, this.host.catalog.dir(s.id), s.transcriptCwd ?? s.workspace, s.piSessionId).branch;
  }

  private authority(s: StoredSession, args: Record<string, unknown>) {
    const grant = this.host.extension.toolAuthority?.(s);
    if (grant === false || (s.taskId && !s.takeover && !grant)) return invalid();
    return digest([this.profile(s), s.piSessionId, s.file, s.transcriptCwd, grant,
      delegationProfile(this.host.config.get(), args, s.profileId, s.workspace)]);
  }

  private original(s: StoredSession, turn: string, call: string, row?: Row) {
    if (s.archived || s.readFiles || !fullToolMode(s.agentMode) || s.workMode === 'plan' ||
      s.disabledTools?.includes('spawn_agent') || (s.kind !== 'chat' && s.kind !== 'task')) return invalid();
    this.session(s);
    const input = this.input(s, turn);
    const branch = this.branch(s, turn);
    const proof = history(branch, userIndex(branch, s, turn, input), call, row?.child);
    const source = digest([input, proof.seal]);
    const authority = this.authority(s, proof.args);
    const scope = digest([authority, toolAuthorityDigest(s)]);
    const signature = digest(proof.args);
    if (row && (row.source !== source || row.scope !== scope || row.signature !== signature)) return invalid();
    return { input, signature, source, scope, authority, prompt: proof.prompt, received: proof.received };
  }

  private child(parent: StoredSession, row: Row) {
    const s = this.host.catalog.sessions.get(row.child);
    if (!s || s.parentId !== parent.id || !delegationWorkspace(parent, s) || s.archived ||
      s.taskId || s.kind !== 'chat' || this.profile(s) !== row.child_scope) return invalid();
    this.session(s);
    const edge = this.db.prepare('SELECT status FROM pi_delegations WHERE child=? AND owner=?').get(s.id, parent.id);
    if (!edge || edge.status === 'expired') return invalid();
    return s;
  }

  private command(row: Row, child: StoredSession, prompt: string) {
    const h = this.db.prepare(`
      SELECT h.phase,h.entry_id,h.revision,h.operation_id,h.binding,c.payload,c.state
      FROM commands c JOIN pi_input_handoffs h ON h.sid=c.sid AND h.request_id=c.id
      WHERE c.sid=? AND c.id=? AND h.operation_id=? AND h.revision=1 AND h.action='send'
        AND h.cancelled_at IS NULL AND NOT EXISTS(SELECT 1 FROM commands t WHERE t.sid=c.sid AND t.id<>c.id)
        AND NOT EXISTS(SELECT 1 FROM pi_input_handoffs t WHERE t.sid=c.sid AND t.request_id=c.id AND t.revision>1)
        AND NOT EXISTS(SELECT 1 FROM assistant_events a WHERE a.request_id=c.id)
    `).get(child.id, row.request, row.operation);
    if (!h) return invalid();
    if (h.phase === 'received' && h.state === 'consumed') {
      const branch = this.branch(child, row.request);
      const entry = branch[userIndex(branch, child, row.request, h as Handoff)];
      if (entry.type !== 'message' || entry.message.role !== 'user') return invalid();
      const value = entry.message.content;
      const text = typeof value === 'string' ? value :
        value.length === 1 && value[0].type === 'text' ? value[0].text : undefined;
      if (text !== prompt) return invalid();
      return true;
    }
    if ((h.phase !== 'admitted' && h.phase !== 'dispatching') ||
      (h.state !== 'queued' && h.state !== 'uncertain') || typeof h.payload !== 'string' ||
      (h.phase === 'dispatching' && !this.host.catalog.inputBranchMatches(child, row.request))) return invalid();
    const payload = JSON.parse(h.payload);
    if (payload.id !== row.request || payload.text !== prompt || payload.mode !== 'followUp' ||
      payload.revision !== 1 || payload.attachments?.length !== 0) return invalid();
    return false;
  }

  private links(row: Row) {
    const cursor = this.db.prepare('SELECT owner,request FROM pi_agent_checkpoints WHERE child=?').get(row.child);
    const receipt = this.db.prepare(
      'SELECT owner,turn,child,invalidated FROM pi_child_receipts WHERE request=?',
    ).get(row.request);
    if ((cursor && (cursor.owner !== row.owner || cursor.request !== row.request)) ||
      (receipt && (receipt.owner !== row.owner || receipt.child !== row.child ||
        receipt.turn !== row.turn || receipt.invalidated))) return invalid();
    return { cursor, receipt, bound: !!cursor && !!receipt };
  }

  private inspect(row: Row) {
    const owner = this.host.catalog.get(row.owner);
    const proof = this.original(owner, row.turn, row.call_id, row);
    const child = this.child(owner, row);
    const received = !!row.operation && this.command(row, child, proof.prompt);
    const links = this.links(row);
    if (!row.operation && (links.cursor || links.receipt || this.host.catalog.has(row.request, child.id)))
      return invalid();
    return { owner, child, received, acknowledged: proof.received, ...links };
  }

  // Validate the exact original request before any asynchronous checkout. Re-run
  // the same checks in claim() before committing the child and its ownership.
  preflight(
    parent: StoredSession, args: Record<string, unknown>, callId: string | undefined,
    revision: number | undefined, signal: AbortSignal,
  ) {
    const owner = parent.id;
    const turn = this.host.currentRequestId(owner);
    if (!turn || !callId?.trim() || callId.includes('\0') || revision === undefined ||
      !Number.isSafeInteger(revision) || revision < 0 || this.db.isTransaction) return invalid();
    this.live(parent, turn, signal);
    const call = digest(callId);
    const lookup = this.db.prepare('SELECT * FROM pi_spawn_ledger WHERE owner=? AND turn=? AND call_id=?');
    const prior = lookup.get(owner, turn, call) as Row | undefined;
    const signature = digest(args);
    if (prior) {
      if (!prior.child || prior.signature !== signature || prior.revision !== revision)
        throw Error('同一派工编号的参数或版本不一致，请核对原任务。');
      const { child, bound } = this.inspect(prior);
      this.live(parent, turn, signal);
      const existing: SpawnClaim = {
        id: prior.id, owner, turn, child, request: prior.request,
        disposition: bound && child.status !== 'interrupted' ? 'existing' : 'uncertain'
      };
      return { existing };
    }
    const proof = this.original(parent, turn, call);
    if (proof.signature !== signature) return invalid();
    return { owner, turn, call, lookup, signature, proof, revision };
  }

  // The caller supplies a synchronous factory which checks capacity, creates
  // the restricted child and its delegation edge. No IPC until this returns.
  claim(
    parent: StoredSession, args: Record<string, unknown>, callId: string | undefined,
    revision: number | undefined, signal: AbortSignal, createWithCapacity: () => StoredSession,
  ): SpawnClaim {
    const { catalog } = this.host;
    const intent = this.preflight(parent, args, callId, revision, signal);
    if (intent.existing) return intent.existing;
    const { owner, turn, call, lookup, signature, proof } = intent;
    const id = randomUUID(), request = randomUUID();
    const before = new Set(catalog.sessions.keys());
    try {
      const fresh = catalog.atomic<SpawnClaim>(() => {
        const check = () => {
          this.live(parent, turn, signal);
          this.session(parent);
          if (this.authority(parent, args) !== proof.authority || digest(args) !== signature ||
            digest(this.input(parent, turn)) !== digest(proof.input) || lookup.get(owner, turn, call))
            return invalid();
        };
        check();
        const child = createWithCapacity();
        check();
        if (before.has(child.id) || child.status !== 'idle' || child.permission !== 'ask' ||
          !delegationWorkspace(parent, child) || (child.workspace !== parent.workspace) !== (args.worktree === true) ||
          child.parentId !== owner || child.kind !== 'chat' ||
          child.taskId || child.archived || child.file || child.piSessionId ||
          digest(child.disabledTools ?? []) !== digest(parent.disabledTools ?? []) ||
          digest(child.readFiles ?? []) !== digest(Array.isArray(args.readFiles) ? [...new Set(args.readFiles)] : []) ||
          !this.db.prepare('SELECT 1 FROM pi_delegations WHERE child=? AND owner=? AND status IS NULL').get(child.id, owner))
          return invalid();
        this.session(child);
        this.db.prepare(`
          INSERT INTO pi_spawn_ledger(id,owner,turn,call_id,revision,signature,source,scope,child,request,child_scope)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)
        `).run(id, owner, turn, call, intent.revision, signature, proof.source, proof.scope, child.id, request, this.profile(child));
        return { id, owner, turn, child, request, disposition: 'fresh' };
      });
      // Recheck the filesystem boundary outside SQLite, just before dispatch.
      this.live(parent, turn, signal);
      if (!catalog.inputBranchMatches(parent, turn)) return invalid();
      return fresh;
    } catch (error) {
      // catalog.save also mirrors inserts in memory, including a factory that
      // fails before returning its child. Restore that mirror on SQL rollback.
      for (const sid of catalog.sessions.keys()) {
        if (!before.has(sid) &&
          !this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sid)) catalog.sessions.delete(sid);
      }
      throw error;
    }
  }

  bind(claim: SpawnClaim, checkpoints: AgentCheckpoints, reports: ChildReports, automatic: boolean) {
    const row = this.db.prepare('SELECT * FROM pi_spawn_ledger WHERE id=?').get(claim.id) as Row | undefined;
    if (claim.disposition !== 'fresh' || !row?.operation || row.owner !== claim.owner ||
      row.turn !== claim.turn || row.child !== claim.child.id || row.request !== claim.request) return invalid();
    const { owner, child, cursor, receipt } = this.inspect(row);
    if (!active(owner) || this.host.currentRequestId(owner.id) !== row.turn || this.host.stopping(owner.id) ||
      this.host.stopping(child.id) || child !== claim.child) return invalid();
    if (!cursor) checkpoints.bind(row.owner, row.child, row.request);
    if (!receipt) reports.track(owner, child, row.request, automatic);
    if (!this.links(row).bound) return invalid();
  }

  recover(checkpoints: AgentCheckpoints, reports: ChildReports) {
    // A cancelled/missing parent result is not a retry signal. Restore only the
    // exact admitted command and its passive cursor, never an automatic report.
    const rows = this.db.prepare(`
      SELECT s.* FROM pi_spawn_ledger s WHERE operation IS NOT NULL AND (
        NOT EXISTS(SELECT 1 FROM pi_agent_checkpoints c WHERE c.child=s.child)
        OR NOT EXISTS(SELECT 1 FROM pi_child_receipts r WHERE r.request=s.request))
    `).all() as Row[];
    for (const row of rows) {
      let evidence;
      try { evidence = this.inspect(row); } catch { continue; }
      if (!evidence.cursor) checkpoints.bind(row.owner, row.child, row.request);
      if (!evidence.receipt) reports.receipts.bind(evidence.owner, evidence.child, row.request, row.turn);
    }
  }

  // A read-only gate. The waiter still verifies the specific frozen result and
  // the user's grant. A fresh or uncertain child can never pass this check.
  verified(owner: string, turn: string, child: string, request: string): boolean {
    const row = this.db.prepare(`
      SELECT * FROM pi_spawn_ledger WHERE owner=? AND turn=? AND child=? AND request=?
    `).get(owner, turn, child, request) as Row | undefined;
    if (!row) return false;
    try {
      const evidence = this.inspect(row);
      return evidence.received && evidence.acknowledged && evidence.bound;
    } catch { return false; }
  }

  unacknowledged(owner: string): SpawnReference[] {
    const parent = this.host.catalog.sessions.get(owner);
    if (!parent || parent.archived || active(parent) || this.db.isTransaction) return [];
    const rows = this.db.prepare(`
      SELECT * FROM pi_spawn_ledger WHERE owner=? AND child IS NOT NULL ORDER BY rowid DESC LIMIT 32
    `).all(owner) as Row[];
    return rows.flatMap(row => {
      try {
        const evidence = this.inspect(row);
        if (evidence.acknowledged) return [];
        return [{ id: row.id, owner, turn: row.turn, child: row.child, request: row.request, bound: evidence.bound }];
      } catch { return []; }
    });
  }
}
