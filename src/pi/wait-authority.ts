import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { WorkspaceFiles, versionedFileIdentity } from '../tools/files';
import type { StoredSession } from './catalog';
import type { PiHost } from './host';
import { readTranscript } from './engine-history';
import { afterDisconnect, originalInput, reportEvent, toolCalls, waitSeal } from './wait-branch';
import { fullToolMode } from './mode-types';
import { readCoverage } from './read-evidence';
import { safeReadTargetPath } from './shared';
import { effectDigest as digest } from './tool-effect-contract';
import type { WaitInput, WaitRecord, WaitTarget } from './wait-ledger';
import { waitHistory } from './wait-history';

export const authorityTables = ['pi_wait_grants', 'pi_wait_followups', 'pi_wait_anchors', 'pi_wait_arrivals'];
export const authorityTriggers = [
  'pi_wait_arrival',
  'pi_wait_drop_receipt',
  'pi_wait_drop_anchor',
  'pi_wait_drop_grant',
  'pi_wait_forget_session',
  'pi_wait_forget_command',
  'pi_wait_edit',
  'pi_wait_superseded',
];

// The grant belongs to an admitted Work input, never to a conversation, prompt
// string or a model. No plaintext queue, transcript, paths or additional secrets.
export function installWaitAuthority(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pi_wait_grants(
      turn TEXT PRIMARY KEY, owner TEXT NOT NULL, epoch TEXT NOT NULL, operation TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX pi_wait_grant_current ON pi_wait_grants(owner) WHERE revoked=0;
    CREATE TABLE pi_wait_followups(
      turn TEXT NOT NULL, request TEXT PRIMARY KEY, operation TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL
    ) STRICT;
    CREATE INDEX pi_wait_followups_turn ON pi_wait_followups(turn);
    CREATE TABLE pi_wait_anchors(
      wait_id TEXT PRIMARY KEY, entry TEXT NOT NULL, user_entry TEXT NOT NULL,
      seal TEXT NOT NULL, worker INTEGER NOT NULL, files TEXT NOT NULL
    ) STRICT;
    CREATE TABLE pi_wait_arrivals(
      request TEXT PRIMARY KEY, at INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER pi_wait_arrival AFTER UPDATE OF status ON pi_child_receipts
    WHEN OLD.status IS NULL AND NEW.status IS NOT NULL BEGIN
      INSERT OR IGNORE INTO pi_wait_arrivals VALUES(NEW.request,CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
    CREATE TRIGGER pi_wait_drop_receipt AFTER DELETE ON pi_child_receipts BEGIN
      DELETE FROM pi_wait_arrivals WHERE request=OLD.request;
    END;
    CREATE TRIGGER pi_wait_drop_anchor AFTER DELETE ON pi_waits BEGIN
      DELETE FROM pi_wait_anchors WHERE wait_id=OLD.id;
    END;
    CREATE TRIGGER pi_wait_drop_grant AFTER DELETE ON pi_wait_grants BEGIN
      DELETE FROM pi_wait_followups WHERE turn=OLD.turn;
    END;
    CREATE TRIGGER pi_wait_forget_session AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_wait_grants WHERE owner=OLD.id;
    END;
    CREATE TRIGGER pi_wait_forget_command AFTER DELETE ON commands BEGIN
      DELETE FROM pi_wait_grants WHERE turn=OLD.id OR turn IN
        (SELECT turn FROM pi_wait_followups WHERE request=OLD.id);
      DELETE FROM pi_wait_arrivals WHERE request=OLD.id;
    END;
    CREATE TRIGGER pi_wait_edit AFTER INSERT ON pi_input_handoffs WHEN NEW.action <> 'send' BEGIN
      UPDATE pi_wait_grants SET revoked=1 WHERE owner=NEW.sid AND revoked=0;
    END;
    CREATE TRIGGER pi_wait_superseded AFTER UPDATE OF state ON commands
    WHEN NEW.state IN ('consumed','discarded') AND NEW.state IS NOT OLD.state BEGIN
      UPDATE pi_wait_grants SET revoked=1 WHERE owner=NEW.sid AND revoked=0
        AND (turn IN (SELECT turn FROM pi_wait_followups WHERE request=NEW.id)
             OR (turn=NEW.id AND NEW.state='discarded'));
    END;
  `);
}

export interface WaitAdmission {
  id: string;
  mode: 'followUp' | 'steer';
  fresh: boolean;
  grant: boolean;
  previous?: string;
}

export interface WaitProof {
  durableWait: string;
  durableUserEntry: string;
  durableSeal: string;
  durableAnchor: string;
}
type Anchor = { entry: string; user_entry: string; seal: string; worker: number; files: string };
type Approval = { entry: string; userEntry: string; seal: string; worker: number; files: string };
type Pin = [string, number, string];
function objectHash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export class WaitAuthority {
  private get db() {
    return this.host.catalog.db;
  }
  constructor(
    private readonly host: PiHost,
    private readonly scheduled: (owner: string) => boolean,
  ) {}

  ordinary(s: StoredSession) {
    return (
      s.kind === 'chat' &&
      !s.taskId &&
      !s.managed &&
      !s.delegationRoot &&
      !s.parentId &&
      !s.isChild &&
      !s.takeover &&
      !s.archived &&
      !s.detachedAssignment &&
      !s.privateAssignmentHistory &&
      !s.projectDiagnosis &&
      !s.readFiles &&
      !this.host.extension.managed?.(s) &&
      !this.host.extension.isDelegatedChild?.(s)
    );
  }

  private scope(s: StoredSession) {
    if (
      !this.ordinary(s) ||
      s.goal ||
      s.quota ||
      (s.workMode && s.workMode !== 'normal') ||
      !fullToolMode(s.agentMode) ||
      s.disabledTools?.some((t) => ['read', 'spawn_agent', 'wait_agent'].includes(t)) ||
      this.scheduled(s.id) ||
      this.host.stopping(s.id) ||
      this.host.pending(s.id).length ||
      this.host.catalog.unresolved(s.id).length ||
      this.host.extension.toolAuthority?.(s) === false
    )
      return;
    const p = this.host.config.get().profiles.find((p) => p.id === s.profileId);
    if (!p || p.locked || p.unlocking || p.model !== s.model) return;
    try {
      const root = lstatSync(s.workspace, { bigint: true });
      if (!root.isDirectory() || realpathSync.native(s.workspace) !== s.workspace) return;
      return digest([
        s.id,
        s.workspace,
        String(root.dev),
        String(root.ino),
        String(root.birthtimeNs),
        s.permission,
        s.effectEpoch,
        s.disabledTools,
        s.agentMode,
        s.agentModeDefinition?.version,
        s.agent,
        s.thinkingChoice,
        p.id,
        p.provider,
        p.model,
        p.api,
        p.baseUrl,
      ]);
    } catch {
      return;
    }
  }

  revoke(id: string) {
    this.db.prepare('UPDATE pi_wait_grants SET revoked=1 WHERE owner=? AND revoked=0').run(id);
  }

  // In the same transaction as original admission. Only a later, same-runner
  // queued followUp can coexist. Editing, removal, steer or receipt fences it.
  admit(s: StoredSession, a: WaitAdmission, epoch?: string) {
    const old = this.db
      .prepare('SELECT turn,epoch FROM pi_wait_grants WHERE owner=? AND revoked=0')
      .get(s.id);
    if (!a.grant && !old) return;
    const row = this.db
      .prepare(
        `SELECT h.operation_id,c.payload FROM pi_input_handoffs h
      JOIN commands c ON c.id=h.request_id AND c.sid=h.sid AND c.state='queued'
      WHERE h.sid=? AND h.request_id=? AND h.action='send' AND h.revision=1 AND h.phase='admitted'`,
      )
      .get(s.id, a.id);
    if (
      old &&
      !a.grant &&
      !a.fresh &&
      epoch &&
      old.epoch === epoch &&
      old.turn === a.previous &&
      a.mode === 'followUp' &&
      row?.payload &&
      row.operation_id
    ) {
      this.db
        .prepare('INSERT INTO pi_wait_followups VALUES(?,?,?,?)')
        .run(old.turn, a.id, row.operation_id, digest(row.payload));
      return;
    }
    if (old) this.revoke(s.id);
    if (!a.grant) return;
    const scope = this.scope(s);
    if (
      !a.fresh ||
      !scope ||
      !epoch ||
      !row?.operation_id ||
      !row.payload ||
      this.host.catalog.queue(s.id).some((q) => q.id !== a.id)
    )
      throw Error('此轮暂不能开启重开后只读汇总，请核对会话和待处理消息。');
    this.db
      .prepare('INSERT INTO pi_wait_grants(turn,owner,epoch,operation,scope) VALUES(?,?,?,?,?)')
      .run(a.id, s.id, epoch, row.operation_id, scope);
  }

  private granted(s: StoredSession, turn: string, epoch: string, posted?: string) {
    const { catalog } = this.host;
    const grant = this.db
      .prepare(
        `SELECT g.scope,c.rowid AS pos FROM pi_wait_grants g
      JOIN pi_input_handoffs h ON h.sid=g.owner AND h.request_id=g.turn AND h.operation_id=g.operation
      JOIN commands c ON c.sid=g.owner AND c.id=g.turn AND c.state='consumed'
      WHERE g.owner=? AND g.turn=? AND g.revoked=0 AND g.epoch=? AND h.phase='received'
        AND h.entry_id IS NOT NULL AND h.action='send' AND h.revision=1 AND h.cancelled_at IS NULL`,
      )
      .get(s.id, turn, epoch);
    if (!grant || grant.scope !== this.scope(s) || !catalog.inputBranchMatches(s, turn)) return false;
    const later = this.db
      .prepare(
        `SELECT c.id,c.state,c.payload,h.phase,h.binding,f.payload_hash
      FROM commands c LEFT JOIN pi_wait_followups f ON f.request=c.id AND f.turn=?
      LEFT JOIN pi_input_handoffs h ON h.operation_id=f.operation AND h.request_id=c.id AND h.sid=c.sid
      WHERE c.sid=? AND c.rowid>? AND c.id IS NOT ? ORDER BY c.rowid`,
      )
      .all(turn, s.id, grant.pos, posted ?? null);
    const queued = catalog.queue(s.id);
    return (
      later.length === queued.length &&
      later.length ===
        this.db.prepare('SELECT count(*) AS n FROM pi_wait_followups WHERE turn=?').get(turn)?.n &&
      later.every(
        (q, i) =>
          q.id === queued[i].id &&
          queued[i].mode === 'followUp' &&
          (q.state === 'queued' || q.state === 'uncertain') &&
          !!q.payload &&
          q.payload_hash === digest(q.payload) &&
          (q.phase === 'admitted' ||
            (q.phase === 'dispatching' && catalog.inputBranchMatches(s, queued[i].id))),
      )
    );
  }

  // Capture identities only. Reading a file body is deferred until a previously
  // authorized, completed read on the child branch has proved its hash.
  private pins(s: StoredSession, targets: readonly WaitTarget[]) {
    const root = lstatSync(s.workspace, { bigint: true });
    const files = new WorkspaceFiles(s.workspace, { canonicalRoot: true });
    const pins: Pin[] = [];
    let size = 0n;
    for (const { child } of targets) {
      const t = this.host.catalog.get(child);
      if (
        t.parentId !== s.id ||
        t.workspace !== s.workspace ||
        !t.readFiles?.length ||
        t.readFiles.length > 12
      )
        return;
      for (const [index, path] of t.readFiles.entries()) {
        if (!safeReadTargetPath(path)) return;
        const stat = lstatSync(files.target(path), { bigint: true });
        size += stat.size;
        if (!stat.isFile() || stat.nlink !== 1n || size > 16n * 1024n * 1024n) return;
        pins.push([t.id, index, objectHash(versionedFileIdentity(root.dev + ':' + root.ino, stat))]);
      }
    }
    return pins;
  }

  approval(s: StoredSession, x: WaitInput): Approval | undefined {
    if (
      !x.collect ||
      !this.db
        .prepare('SELECT 1 FROM pi_wait_grants WHERE owner=? AND turn=? AND revoked=0')
        .get(s.id, x.turn)
    )
      return;
    try {
      const worker = this.host.waitWorker(s.id);
      if (!worker || worker < 2 || !this.granted(s, x.turn, x.epoch)) return;
      const h = waitHistory(this.host, { ...x, timeoutMs: x.deadline - x.created });
      if (h?.state !== 'open') return;
      const pins = this.pins(s, x.targets);
      if (pins?.length) return { ...h, worker, files: digest(pins) };
    } catch {
      /* Unprovable rights never prevent an ordinary in-process wait. */
    }
  }

  save(id: string, proof: Approval) {
    this.db
      .prepare('INSERT OR IGNORE INTO pi_wait_anchors VALUES(?,?,?,?,?,?)')
      .run(id, proof.entry, proof.userEntry, proof.seal, proof.worker, proof.files);
  }

  private anchor(id: string) {
    return this.db.prepare('SELECT * FROM pi_wait_anchors WHERE wait_id=?').get(id) as Anchor | undefined;
  }

  // A report receipt is not a final answer. Project this association only
  // for a genuine disconnect pair followed by our acknowledged custom input
  // and its completed response on the same current Pi branch.
  summary(s: StoredSession, w: WaitRecord) {
    if (!w.authorized || w.admission !== 'received' || !w.delivery || !s.file || !s.piSessionId) return;
    try {
      const a = this.anchor(w.id);
      if (!a || !this.host.catalog.inputBranchMatches(s, w.delivery)) return;
      const t = readTranscript(
        s.file,
        this.host.catalog.dir(s.id),
        s.transcriptCwd ?? s.workspace,
        s.piSessionId,
      );
      const index = t.branch.findIndex((row) => row.id === a.entry);
      const user = originalInput(t, s.id, a.user_entry);
      if (
        !user ||
        user.i >= index ||
        user.stamp.requestId !== w.turn ||
        a.seal !== waitSeal(t, s.file, s.workspace, a.user_entry, index)
      )
        return;
      const entry = t.branch[index];
      const calls = toolCalls(entry);
      if (
        calls?.length !== 1 ||
        calls[0].id !== w.callId ||
        calls[0].name !== (w.policy === 'single' ? 'wait_agent' : 'list_agents')
      )
        return;
      const tail = t.branch.slice(index + 1);
      const rest = afterDisconnect(tail, calls[0], entry);
      const event = reportEvent(t, rest, w.delivery);
      if (!event) return;
      const count = this.db
        .prepare(
          `SELECT count(*) AS n FROM pi_child_receipts r
        JOIN pi_wait_targets t ON t.child=r.child AND t.request=r.request
        JOIN pi_input_handoffs h ON h.sid=r.owner AND h.request_id=r.delivery AND h.phase='received'
          AND h.entry_id=r.parent_entry
        JOIN assistant_events e ON e.sid=r.owner AND e.request_id=r.delivery AND e.entry_id=r.parent_entry
        WHERE t.wait_id=? AND r.owner=? AND r.parent_entry=? AND r.channel='report'
          AND r.delivery=? AND r.invalidated=0`,
        )
        .get(w.id, s.id, event.id, w.delivery);
      if (!w.ready.length || count?.n !== w.ready.length) return;
      const reply = event.after[0];
      if (
        !reply ||
        reply.type !== 'message' ||
        reply.message.role !== 'assistant' ||
        reply.message.stopReason !== 'stop' ||
        reply.message.content.some((c) => c.type === 'toolCall') ||
        !reply.message.content.some((c) => c.type === 'text' && c.text.trim())
      ) {
        if (s.status === 'interrupted' || s.status === 'failed' || s.status === 'idle')
          return { summaryIncomplete: true as const };
        return;
      }
      if (rest.length === tail.length - 2)
        return { recovered: { cancelledEntry: tail[0].id, replyEntry: reply.id } };
    } catch {
      /* Keep the original error visible when proof is incomplete. */
    }
  }

  retiring(id: string) {
    const worker = this.anchor(id)?.worker;
    if (!worker || worker < 2) return false;
    try {
      process.kill(worker, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }

  // Validate both before opening the recovery worker and again immediately
  // before posting the only permitted input. No reads on a getter or a timer.
  verify(w: WaitRecord, posted = false): WaitProof | undefined {
    const s = this.host.catalog.get(w.owner);
    const a = this.anchor(w.id);
    if (
      !a ||
      !w.authorized ||
      !w.collect ||
      !w.delivery ||
      this.retiring(w.id) ||
      !this.granted(s, w.turn, w.epoch, posted ? w.delivery : undefined)
    )
      return;
    const check = waitHistory(this.host, {
      ...w,
      anchor: a.entry,
      userEntry: a.user_entry,
      seal: a.seal,
      timeoutMs: w.deadline - w.created,
    });
    if (check?.state !== 'open') return;
    const pins = this.pins(s, w.targets);
    if (!pins?.length || digest(pins) !== a.files) return;
    const reader = new WorkspaceFiles(s.workspace, { canonicalRoot: true });
    for (const { child } of w.targets) {
      if (!w.ready.includes(child)) continue;
      const files = this.host.catalog.get(child).readFiles!;
      const { messages } = this.host.view(child);
      const entry = messages.at(-1)?.entryId;
      const coverage = entry && readCoverage(messages, entry, files);
      if (!coverage || coverage.complete.length !== files.length) return;
      for (const [id, index, identityHash] of pins) {
        if (id !== child) continue;
        const path = files[index];
        const step = messages.findLast(
          (m) => m.role === 'tool' && m.tool === 'read' && (m.file ?? m.targetPath) === path,
        );
        if (
          !step?.hash ||
          reader.readVersionedSnapshot(path, 16 * 1024 * 1024, { identityHash }).hash !== step.hash
        )
          return;
      }
    }
    return { durableWait: w.id, durableAnchor: a.entry, durableUserEntry: a.user_entry, durableSeal: a.seal };
  }
}
