import { delegationWorkspace } from './delegation-worktree';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { active, type StoredSession } from './catalog';
import type { PiHost } from './host';
import { ChildReceipts } from './child-receipts';
import type { Session } from './shared';

// Persist the right to report a specific pair of commands, never the prompts, replies or
// a runnable continuation. A historical pi_delegations row alone is not an unread report.
export class ChildReports {
  readonly receipts: ChildReceipts;
  private readonly scheduledFlush = new Map<string, NodeJS.Immediate>();
  private readonly reporting = new Set<string>();
  private readonly deferred = new Map<string, boolean>();

  constructor(
    private readonly host: PiHost,
    private readonly scheduled: (id: string) => boolean,
  ) {
    this.receipts = new ChildReceipts(host);
    host.catalog.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_child_reports(
        owner TEXT NOT NULL, turn TEXT NOT NULL, scope TEXT NOT NULL,
        child TEXT PRIMARY KEY, request TEXT NOT NULL, child_scope TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_child_reports_owner ON pi_child_reports(owner);
      DROP TRIGGER IF EXISTS pi_child_report_admission;
      CREATE TRIGGER pi_child_report_admission AFTER INSERT ON commands BEGIN
        DELETE FROM pi_child_reports
        WHERE (owner=NEW.sid OR child=NEW.sid) AND NEW.payload IS NOT NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS pi_child_report_forget AFTER DELETE ON sessions BEGIN
        DELETE FROM pi_child_reports WHERE owner=OLD.id OR child=OLD.id;
      END;
    `);
    // The callback runs after Coordinator has installed its authority checks. Only a
    // previously idle, persisted parent can recover. Never wake an interrupted turn.
    // Ancestors recover first so they capture the frozen reply before a child is woken.
    if (!host.catalog.reconcileOnBoot) return;
    const owners = host.catalog.db
      .prepare('SELECT owner FROM pi_child_reports GROUP BY owner ORDER BY MIN(rowid)')
      .all();
    for (const { owner } of owners) {
      const session = host.catalog.sessions.get(String(owner));
      if (session?.status === 'idle' && session.file && session.piSessionId && session.lastReplyId)
        this.schedule(session.id, true);
      else this.cancel(String(owner));
    }
  }

  // Shares the original quiet-report and quota fences until the worker settles.
  summarize(id: string, submit: () => void) {
    if (this.reporting.has(id)) throw Error('已有汇总在执行。');
    this.reporting.add(id);
    try { submit(); }
    catch (error) { this.reporting.delete(id); throw error; }
  }

  running(id: string) {
    return this.reporting.has(id);
  }

  // A cold worker can become ready much later than reservation. Confirm the
  // exact frozen batch again, including revocations during that window. Never
  // grant rights based on the text of the pending background message.
  check(owner: StoredSession, delivery: string, context?: string) {
    const { catalog } = this.host;
    if (!context || !this.running(owner.id) || !this.ownerScope(owner) || catalog.queue(owner.id).length ||
        catalog.unresolved(owner.id).length || this.host.pending(owner.id).length ||
        !catalog.internal(delivery, owner.id)) return false;
    const turn = this.latest(owner.id);
    const rows = catalog.db.prepare(`SELECT r.turn,r.child,r.request,r.status,r.entry,r.invalidated,
        d.status AS actual,d.entry AS original FROM pi_child_receipts r
      LEFT JOIN pi_delegations d ON d.child=r.child AND d.owner=r.owner
      WHERE r.owner=? AND r.delivery=? AND r.channel='report' AND r.phase='reserved'`).all(owner.id, delivery);
    const batch: unknown = JSON.parse(context);
    if (!turn || !rows.length || !Array.isArray(batch) || batch.length !== rows.length) return false;
    const limit = Math.min(6000, Math.floor(18000 / rows.length));
    return rows.every(row => {
      const s = catalog.sessions.get(String(row.child));
      const item = batch.find(entry => entry?.id === row.child);
      if (!s || row.turn !== turn || row.invalidated || !item || row.request !== this.latest(s.id) ||
          s.status !== row.status || row.actual !== row.status || row.original !== row.entry ||
          item.status !== row.status || !this.scope(s) || this.host.pending(s.id).length ||
          catalog.queue(s.id).length || catalog.unresolved(s.id).length ||
          !this.receipts.readable(owner, s, String(row.request))) return false;
      if (row.status === 'failed' || row.status === 'interrupted')
        return !item.summary && this.receipts.matches(String(row.request), row.status, null, s.error);
      const last = this.host.view(s.id).messages.at(-1);
      return row.status === 'idle' && last?.role === 'assistant' && last.entryId === row.entry &&
        !last.error && !last.priorWorkspace && item.entryId === row.entry &&
        last.text.slice(0, limit) === item.summary && (last.text.length > limit) === item.truncated &&
        this.receipts.matches(String(row.request), 'idle', String(row.entry), last.text);
    });
  }

  // Read-only view of an unclaimed receipt. Never consumes it or schedules a wake.
  progress(ownerId: string, childId: string): 'running' | 'ready' | 'pending' | undefined {
    const { catalog } = this.host;
    const owner = catalog.sessions.get(ownerId);
    const child = catalog.sessions.get(childId);
    if (!owner || !child || owner.error || owner.status === 'failed' || owner.status === 'interrupted')
      return;
    const binding = catalog.db
      .prepare('SELECT turn,scope,request,child_scope FROM pi_child_reports WHERE owner=? AND child=?')
      .get(ownerId, childId);
    if (!binding || binding.request !== this.latest(childId) || binding.turn !== this.latest(ownerId)) return;
    if (binding.scope !== this.ownerScopeValue(owner) || binding.child_scope !== this.scope(child)) return;
    const link = catalog.db
      .prepare('SELECT status,entry FROM pi_delegations WHERE owner=? AND child=?')
      .get(ownerId, childId);
    if (!link || child.parentId !== ownerId || !delegationWorkspace(owner, child)) return;
    const status = link.status === null ? null : String(link.status);
    const entry = link.entry === null ? null : String(link.entry);
    const pending =
      child.status === 'waiting' ||
      this.host.pending(childId).length > 0 ||
      (this.host.view(childId).pending?.length ?? 0) > 0;
    if (pending) return status === null ? 'pending' : undefined;
    if (active(child)) return status === null ? 'running' : undefined;
    if (
      status !== child.status ||
      catalog.queue(childId).length ||
      catalog.unresolved(childId).length ||
      this.host.pending(childId).length
    )
      return;
    if (status === 'failed' || status === 'interrupted') return 'ready';
    if (status !== 'idle' || !entry) return;
    const last = this.host.view(childId).messages.at(-1);
    if (
      !last ||
      last.entryId !== entry ||
      last.role !== 'assistant' ||
      last.error ||
      last.priorWorkspace ||
      !last.text.trim()
    )
      return;
    return 'ready';
  }

  private scope(s: StoredSession) {
    if (
      s.kind !== 'chat' ||
      s.taskId ||
      s.takeover ||
      s.managed ||
      s.delegationRoot ||
      s.archived ||
      s.goal ||
      s.disabledTools?.includes('wait_agent') ||
      (s.workMode && s.workMode !== 'normal') ||
      s.quota ||
      this.host.stopping(s.id) ||
      this.host.extension.managed?.(s)
    )
      return;
    const profile = this.host.config.get().profiles.find((p) => p.id === s.profileId);
    if (!profile || profile.locked || profile.model !== s.model) return;
    return createHash('sha256')
      .update(
        JSON.stringify([
          s.workspace,
          s.permission,
          s.profileId,
          s.model,
          profile.api,
          profile.provider,
          profile.baseUrl,
          s.disabledTools,
          s.agentMode,
          s.agentModeDefinition?.version,
          s.thinkingChoice,
        ]),
      )
      .digest('hex');
  }

  // Use admission order, even when two requests have identical text or timestamps.
  // A queued, discarded or uncertain later input also supersedes an old report.
  // Internal turns (for example a grandchild report) are not new assignments and do not.
  private latest(id: string) {
    const row = this.host.catalog.db
      .prepare(
        `SELECT id,state FROM commands
         WHERE sid=? AND NOT EXISTS (SELECT 1 FROM assistant_events WHERE request_id=commands.id)
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(id);
    if (row?.state === 'consumed') return String(row.id);
  }

  private ownerScopeValue(s: StoredSession) {
    const scope = this.scope(s);
    if (!scope || s.isChild || this.host.extension.isDelegatedChild?.(s)) return;
    try {
      if (realpathSync.native(s.workspace) !== s.workspace) return;
      const stat = statSync(s.workspace, { bigint: true });
      if (stat.isDirectory()) return scope + ':' + stat.dev + ':' + stat.ino;
    } catch {
      return;
    }
  }

  private ownerScope(s: StoredSession) {
    return this.scheduled(s.id) ? undefined : this.ownerScopeValue(s);
  }

  track(owner: StoredSession, child: StoredSession, request: string, automatic = true) {
    const turn = this.latest(owner.id);
    const current = this.host.currentRequestId?.(owner.id);
    this.receipts.bind(owner, child, request, current ?? turn);
    if (!automatic || !active(owner) || this.running(owner.id) || (current && current !== turn)) return;
    const scope = this.ownerScope(owner);
    const childScope = this.scope(child);
    if (!scope || !childScope || !turn) return;
    this.host.catalog.db
      .prepare('INSERT OR REPLACE INTO pi_child_reports VALUES(?,?,?,?,?,?)')
      .run(owner.id, turn, scope, child.id, request, childScope);
  }

  // Withdraw only the automatic wake. Receipt ownership survives until deletion.
  consume(owner: string, child: string) {
    this.host.catalog.db.prepare('DELETE FROM pi_child_reports WHERE owner=? AND child=?').run(owner, child);
  }

  cancel(id: string) {
    this.deferred.delete(id);
    const flush = this.scheduledFlush.get(id);
    if (flush) clearImmediate(flush);
    this.scheduledFlush.delete(id);
    this.host.catalog.db.prepare('DELETE FROM pi_child_reports WHERE owner=?').run(id);
  }

  changed(id: string) {
    this.receipts.invalidate(id);
    this.cancel(id);
    const owner = this.host.catalog.sessions.get(id)?.parentId;
    if (owner) this.consume(owner, id);
  }

  user(id: string) {
    this.cancel(id);
    this.reporting.delete(id);
  }

  settled(s: Session) {
    this.reporting.delete(s.id);
    if (s.status !== 'idle') this.cancel(s.id);
    // The parent reports the frozen child reply before the child's own report can wake it.
    if (s.parentId) this.schedule(s.parentId);
    this.schedule(s.id);
  }

  // Only work actually held back by the coordinator is eligible. A stop,
  // superseding turn or authority change removes its original eligibility.
  resumePending() {
    if (this.host.extension.recoveryReady?.() === false) return;
    for (const [id, recovered] of this.deferred) {
      this.deferred.delete(id);
      this.schedule(id, recovered);
    }
  }

  // Let wait_agent continuations consume their receipt first. A running parent or
  // sibling gets another chance on its own settled event, without polling.
  private schedule(id: string, recovered = false) {
    if (this.scheduledFlush.has(id) || this.deferred.has(id)) return;
    if (!this.host.catalog.db.prepare('SELECT 1 FROM pi_child_reports WHERE owner=?').get(id)) return;
    const handle = setImmediate(() => {
      this.scheduledFlush.delete(id);
      try {
        if (this.host.extension.recoveryReady?.() === false) {
          this.deferred.set(id, recovered);
          return;
        }
        this.flush(id, recovered);
      } catch {
        // Never retry an ambiguous admission, nor change the original wait_agent receipt.
        this.cancel(id);
        this.reporting.delete(id);
      }
    });
    this.scheduledFlush.set(id, handle);
  }

  private flush(id: string, recovered: boolean) {
    const { catalog } = this.host;
    const all = catalog.db.prepare('SELECT * FROM pi_child_reports WHERE owner=? ORDER BY rowid').all(id);
    if (!all.length) return;
    const owner = catalog.get(id);
    if (active(owner)) return;
    const turn = this.latest(id);
    const scope = this.ownerScope(owner);
    if (
      owner.status !== 'idle' ||
      owner.error ||
      catalog.queue(id).length ||
      catalog.unresolved(id).length ||
      this.host.pending(id).length
    )
      return this.cancel(id);
    // Drop only receipts invalidated by the current turn or scope. An unrelated stale row
    // must not discard valid results in the same batch.
    const bindings = all.filter((binding) => binding.turn === turn && binding.scope === scope);
    if (!bindings.length) return this.cancel(id);
    if (bindings.length !== all.length) {
      const remove = catalog.db.prepare('DELETE FROM pi_child_reports WHERE owner=? AND child=?');
      for (const binding of all)
        if (binding.turn !== turn || binding.scope !== scope) remove.run(id, binding.child);
    }
    if (recovered) {
      const last = this.host.view(id).messages.at(-1);
      if (!last?.finalAnswer || last.priorWorkspace || last.entryId !== owner.lastReplyId)
        return this.cancel(id);
    }

    const results: (
      | { id: string; request: string; status: string }
      | { id: string; request: string; status: string; entryId: string; text: string }
    )[] = [];
    const receipt = catalog.db.prepare('SELECT status,entry FROM pi_delegations WHERE owner=? AND child=?');
    for (const binding of bindings) {
      const childId = String(binding.child);
      const child = catalog.sessions.get(childId);
      const link = receipt.get(id, childId);
      if (
        !child ||
        !link ||
        child.parentId !== id ||
        !delegationWorkspace(owner, child) ||
        this.scope(child) !== binding.child_scope
      )
        continue;
      // A newly spawned child's first input can still be queued when the parent settles.
      // An independent user command already invalidates this binding at admission.
      if (active(child)) return;
      const request = this.latest(childId);
      if (
        !request || request !== binding.request ||
        !this.receipts.readable(owner, child, request) ||
        child.status !== link.status ||
        catalog.queue(childId).length ||
        catalog.unresolved(childId).length ||
        this.host.pending(childId).length
      )
        continue;
      if (link.status === 'failed' || link.status === 'interrupted') {
        if (!this.receipts.matches(request, link.status, null, child.error)) continue;
        results.push({ id: childId, request, status: link.status });
      } else if (link.status === 'idle' && link.entry) {
        const last = this.host.view(childId).messages.at(-1);
        if (
          last?.entryId !== link.entry ||
          !this.receipts.matches(request, 'idle', link.entry, last.text) ||
          last.role !== 'assistant' ||
          last.error ||
          last.priorWorkspace ||
          !last.text.trim() ||
          (recovered && !last.finalAnswer)
        )
          continue;
        results.push({ id: childId, request, status: 'idle', entryId: link.entry, text: last.text });
      }
    }
    if (results.length && (recovered || results.some((item) => item.status !== 'interrupted'))) {
      const target = this.receipts.begin(id, 'report');
      const reserved = results.filter((result) => {
        // Pre-upgrade eligibility is valid only for the exact original command pair.
        this.receipts.bind(owner, catalog.get(result.id), result.request, turn);
        return this.receipts.reserve(target, result.request, result);
      });
      if (!reserved.length) return this.cancel(id);
      // Share the summary budget across the results that are actually delivered.
      const limit = Math.min(6000, Math.floor(18000 / reserved.length));
      const payload = reserved.map((result) =>
        'text' in result
          ? {
              id: result.id,
              status: result.status,
              entryId: result.entryId,
              summary: result.text.slice(0, limit),
              truncated: result.text.length > limit,
            }
          : { id: result.id, status: result.status },
      );
      this.reporting.add(id);
      // The request ID was reserved before admission. Only the persisted Pi custom
      // message can acknowledge that batch. Ambiguous sends are not retried.
      this.host.reportChildren(id, JSON.stringify(payload), target.delivery);
    }
    this.cancel(id);
  }

  close() {
    for (const flush of this.scheduledFlush.values()) clearImmediate(flush);
    this.scheduledFlush.clear();
    this.deferred.clear();
    this.reporting.clear();
  }
}
