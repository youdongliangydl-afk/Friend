import { delegationWorkspace } from './delegation-worktree';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { StoredSession } from './catalog';
import { readTranscript } from './engine-history';
import type { PiHost } from './host';

type Channel = 'wait_agent' | 'list_agents' | 'report';
type Reference = {
  id: string;
  status: string;
  entryId?: string | null;
  summary?: string;
  error?: string;
  truncated?: boolean;
};
type Branch = ReturnType<typeof readTranscript>['branch'];

// One row per assignment, including follow-ups on the same child. The auto-report
// queue can be cancelled independently. It is never proof of delivery.
export function installChildReceipts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_child_receipts(
      owner TEXT NOT NULL, turn TEXT, child TEXT NOT NULL, request TEXT PRIMARY KEY,
      scope TEXT NOT NULL, invalidated INTEGER NOT NULL DEFAULT 0, origin TEXT,
      status TEXT, entry TEXT, source TEXT, result_hash TEXT,
      delivery TEXT, channel TEXT, call_id TEXT, parent_pi TEXT, destination TEXT, anchor TEXT,
      delivery_hash TEXT,
      parent_entry TEXT,
      phase TEXT GENERATED ALWAYS AS (
        CASE WHEN parent_entry IS NOT NULL THEN 'received' WHEN delivery IS NOT NULL THEN 'reserved'
          WHEN status IS NOT NULL THEN 'pending' ELSE 'running' END
      ) VIRTUAL,
      CHECK(status IS NULL OR status IN ('idle','failed','interrupted')),
      CHECK((status IS 'idle') = (entry IS NOT NULL)),
      CHECK(delivery IS NULL OR (status IS NOT NULL AND channel IN ('wait_agent','list_agents','report'))),
      CHECK(parent_entry IS NULL OR delivery IS NOT NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_child_receipts_owner ON pi_child_receipts(owner,child);
    CREATE INDEX IF NOT EXISTS pi_child_receipts_open ON pi_child_receipts(owner,delivery)
      WHERE delivery IS NOT NULL AND parent_entry IS NULL;
    CREATE TRIGGER IF NOT EXISTS pi_child_receipts_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_child_receipts WHERE owner=OLD.id OR child=OLD.id;
    END;
  `);
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function payloadHash(value: Reference) {
  return digest([value.id, value.status, value.entryId, value.summary, value.error, !!value.truncated]);
}

function identity(path: string) {
  if (realpathSync.native(path) !== path) throw Error('路径已变化');
  const stat = statSync(path, { bigint: true });
  return [path, String(stat.dev), String(stat.ino)];
}

function transcript(s: StoredSession) {
  if (!s.file || !s.piSessionId) return;
  try {
    return digest([s.piSessionId, s.transcriptCwd ?? s.workspace, identity(s.file)]);
  } catch {
    return;
  }
}

function terminal(status: string, entry?: string | null) {
  return status === 'idle' ? !!entry : status === 'failed' || status === 'interrupted';
}

// The tool result carries a host-generated nonce, not just the provider's reusable
// toolCallId. Treat child text as opaque data and never look for IDs inside it.
function toolRows(entry: Branch[number]) {
  if (entry.type !== 'message' || entry.message?.role !== 'toolResult' || entry.message.isError !== false)
    return;
  const m = entry.message;
  if (m.toolName !== 'wait_agent' && m.toolName !== 'list_agents') return;
  if (!Array.isArray(m.content) || m.content.length !== 1 || m.content[0]?.type !== 'text') return;
  try {
    const value = JSON.parse(m.content[0].text);
    const rows = m.toolName === 'wait_agent' ? [value] : value?.receipts;
    if (!Array.isArray(rows) || rows.length > 64) return;
    const ready =
      m.toolName === 'list_agents' && Array.isArray(value.readyIds) ? new Set(value.readyIds) : undefined;
    return {
      channel: m.toolName,
      callId: m.toolCallId,
      rows: rows.filter(
        (item) =>
          item?.active === false &&
          !item.readOnly &&
          !item.pending &&
          (m.toolName === 'wait_agent' || ready?.has(item.id)),
      ),
    };
  } catch {
    /* An incomplete or malformed tool reply cannot acknowledge anything. */
  }
}

export class ChildReceipts {
  constructor(private readonly host: PiHost) {}

  private scope(owner: StoredSession, child: StoredSession) {
    if (
      child.parentId !== owner.id ||
      !delegationWorkspace(owner, child) ||
      child.archived ||
      owner.archived ||
      child.kind !== 'chat' ||
      child.taskId
    )
      return;
    const settings = this.host.config.get();
    const profile = (s: StoredSession) => {
      const p = settings.profiles.find((item) => item.id === s.profileId);
      if (!p || p.locked || p.unlocking || p.model !== s.model) return;
      return [
        s.kind,
        s.taskId,
        s.takeover,
        s.permission,
        s.disabledTools,
        s.readFiles,
        s.agentMode,
        s.agentModeDefinition?.version,
        s.workMode ?? 'normal',
        s.profileId,
        p.api,
        p.provider,
        p.baseUrl,
        p.model,
        s.managed,
        s.delegationRoot,
      ];
    };
    const a = profile(owner),
      b = profile(child);
    if (!a || !b) return;
    try {
      return digest([identity(owner.workspace), a, b, ...(child.delegationWorktree ? [child.delegationWorktree] : [])]);
    } catch {
      return;
    }
  }

  bind(owner: StoredSession, child: StoredSession, request: string, turn?: string) {
    const scope = this.scope(owner, child);
    this.host.catalog.db
      .prepare(
        `
      INSERT OR IGNORE INTO pi_child_receipts(owner,turn,child,request,scope,invalidated,origin)
      SELECT ?,?,sid,id,?,?,? FROM commands WHERE sid=? AND id=?
    `,
      )
      .run(owner.id, turn ?? null, scope ?? '', scope ? 0 : 1, transcript(owner) ?? null, child.id, request);
  }

  invalidate(id: string) {
    this.host.catalog.db
      .prepare('UPDATE pi_child_receipts SET invalidated=1 WHERE owner=? OR child=?')
      .run(id, id);
  }

  freeze(
    owner: string,
    child: StoredSession,
    request: string,
    status: string,
    entry?: string | null,
    text?: string,
  ) {
    if (!terminal(status, entry)) return;
    const source = transcript(child);
    const result = status === 'idle' ? text : child.error;
    this.host.catalog.db
      .prepare(
        `
      UPDATE pi_child_receipts SET status=?,entry=?,source=?,result_hash=?
      WHERE owner=? AND child=? AND request=? AND status IS NULL
    `,
      )
      .run(
        status,
        status === 'idle' ? entry! : null,
        source ?? null,
        source && result !== undefined ? digest(result) : null,
        owner,
        child.id,
        request,
      );
  }

  matches(request: string, status: string | null, entry?: string | null, text?: string) {
    const row = this.host.catalog.db
      .prepare('SELECT status,entry,result_hash FROM pi_child_receipts WHERE request=?')
      .get(request);
    return (
      !row?.status ||
      (row.status === status &&
        row.entry === (entry ?? null) &&
        (!row.result_hash || (text !== undefined && digest(text) === row.result_hash)))
    );
  }

  // Called before reading a reply, including explicit reads of unconfirmed deliveries.
  // Legacy, untracked delegations retain their existing owner/branch checks.
  readable(owner: StoredSession, child: StoredSession, request: string) {
    const row = this.host.catalog.db
      .prepare(
        'SELECT scope,invalidated,source,origin FROM pi_child_receipts WHERE owner=? AND child=? AND request=?',
      )
      .get(owner.id, child.id, request);
    return (
      !row ||
      (!row.invalidated &&
        row.scope === this.scope(owner, child) &&
        (!row.origin || row.origin === transcript(owner)) &&
        (!row.source || row.source === transcript(child)))
    );
  }

  begin(owner: string, channel: Channel, callId?: string, delivery: string = randomUUID()) {
    const s = this.host.catalog.get(owner);
    const destination = transcript(s);
    let anchor: string | undefined;
    if (destination) {
      try {
        anchor = this.branch(s).at(-1)?.id;
      } catch {
        /* Missing evidence never authorizes a replay or a receipt. */
      }
    }
    return { owner, channel, callId, delivery, pi: s.piSessionId, destination, anchor };
  }

  reserve(target: ReturnType<ChildReceipts['begin']>, request: string, result: Reference) {
    const { catalog } = this.host;
    const { owner, delivery, channel, callId, pi, destination, anchor } = target;
    const child = catalog.get(result.id);
    if (!terminal(result.status, result.entryId) || !this.readable(catalog.get(owner), child, request))
      return false;
    this.freeze(owner, child, request, result.status, result.entryId);
    return (
      catalog.db
        .prepare(
          `
      UPDATE pi_child_receipts SET delivery=?,channel=?,call_id=?,parent_pi=?,destination=?,anchor=?,delivery_hash=?
      WHERE owner=? AND child=? AND request=? AND status=? AND entry IS ?
        AND delivery IS NULL AND invalidated=0 AND EXISTS (
          SELECT 1 FROM pi_delegations d WHERE d.owner=? AND d.child=? AND d.status=? AND d.entry IS ?
        )
    `,
        )
        .run(
          delivery,
          channel,
          callId ?? null,
          pi ?? null,
          destination ?? null,
          anchor ?? null,
          channel === 'report' ? null : payloadHash(result),
          owner,
          result.id,
          request,
          result.status,
          result.entryId ?? null,
          owner,
          result.id,
          result.status,
          result.entryId ?? null,
        ).changes === 1
    );
  }

  private branch(s: StoredSession) {
    const dir = this.host.catalog.dir(s.id);
    if (realpathSync.native(dir) !== dir) throw Error('会话目录已变化');
    return readTranscript(s.file!, dir, s.transcriptCwd ?? s.workspace, s.piSessionId).branch;
  }

  recover() {
    const { db } = this.host.catalog;
    // A report can never be posted before its commands INSERT commits. Only that
    // provable gap allows the existing idle-parent eligibility checks to run again.
    db.exec(`UPDATE pi_child_receipts SET delivery=NULL,channel=NULL,parent_pi=NULL,destination=NULL,anchor=NULL
      WHERE channel='report' AND parent_entry IS NULL AND invalidated=0
        AND NOT EXISTS (SELECT 1 FROM commands WHERE id=pi_child_receipts.delivery)
        AND EXISTS (SELECT 1 FROM pi_child_reports r WHERE r.owner=pi_child_receipts.owner
          AND r.turn=pi_child_receipts.turn AND r.child=pi_child_receipts.child AND r.request=pi_child_receipts.request)`);
    for (const { owner } of db
      .prepare(
        `SELECT DISTINCT owner FROM pi_child_receipts
      WHERE delivery IS NOT NULL AND parent_entry IS NULL AND invalidated=0`,
      )
      .all())
      this.reconcile(String(owner));
  }

  // Read the actual current Pi branch, after persistence notifications or on restart.
  // Partial batches only confirm the rows for which the complete receipt is present.
  reconcile(owner: string, entryId?: string, deliveryId?: string) {
    const { catalog } = this.host;
    const s = catalog.sessions.get(owner);
    if (!s?.file || !s.piSessionId || s.archived) return;
    const open = catalog.db
      .prepare(
        `SELECT r.* FROM pi_child_receipts r
      JOIN commands t ON t.id=r.turn AND t.sid=r.owner AND t.state='consumed'
      JOIN pi_delegations d ON d.owner=r.owner AND d.child=r.child
      WHERE r.owner=? AND r.delivery IS NOT NULL AND r.parent_entry IS NULL AND r.invalidated=0
        AND r.parent_pi=? AND (? IS NULL OR r.delivery=?)`,
      )
      .all(owner, s.piSessionId, deliveryId ?? null, deliveryId ?? null)
      .filter((row) => {
        const child = catalog.sessions.get(String(row.child));
        return child && this.readable(s, child, String(row.request));
      });
    if (!open.length) return;
    const destination = transcript(s);
    if (!destination) return;
    let branch: Branch;
    try {
      branch = this.branch(s);
    } catch {
      return;
    }
    const positions = new Map(branch.map((e, i) => [e.id, i]));
    const parsed = new Map<string, ReturnType<typeof toolRows>>();
    for (const row of open) {
      const anchor = positions.get(String(row.anchor));
      if (anchor === undefined || row.destination !== destination) continue;
      let match: Branch[number] | undefined;
      for (let i = anchor + 1; i < branch.length; i++) {
        const e = branch[i];
        if (e.type === 'message' && e.message?.role === 'user') break;
        if (entryId && entryId !== e.id) continue;
        if (row.channel === 'report') {
          if (
            e.type !== 'custom_message' ||
            e.customType !== 'forest_child_report' ||
            e.details !== row.delivery ||
            e.display !== false
          )
            continue;
        } else {
          if (!parsed.has(e.id)) parsed.set(e.id, toolRows(e));
          const result = parsed.get(e.id);
          if (
            !result ||
            result.channel !== row.channel ||
            (row.call_id && result.callId !== row.call_id) ||
            !result.rows.some(
              (item) =>
                item.deliveryId === row.delivery &&
                item.requestId === row.request &&
                item.id === row.child &&
                item.status === row.status &&
                (item.entryId ?? null) === row.entry &&
                payloadHash(item) === row.delivery_hash,
            )
          )
            continue;
        }
        match = e;
        break;
      }
      if (!match) continue;
      catalog.atomic(() => {
        if (row.channel === 'report') {
          const id = String(row.delivery);
          if (!catalog.internal(id, owner)) return;
          catalog.mark(id, owner, 'consumed', match.id);
          const internal = catalog.db
            .prepare('SELECT entry_id FROM assistant_events WHERE request_id=? AND sid=?')
            .get(id, owner);
          if (internal?.entry_id !== match.id) return;
        }
        const updated = catalog.db
          .prepare(
            `UPDATE pi_child_receipts SET parent_entry=?
          WHERE owner=? AND request=? AND delivery=? AND parent_entry IS NULL AND invalidated=0`,
          )
          .run(match.id, owner, row.request, row.delivery);
        if (updated.changes)
          catalog.db
            .prepare(
              `UPDATE pi_agent_checkpoints
          SET wait_state='collected',waiting_since=COALESCE(waiting_since,?)
          WHERE owner=? AND child=? AND request=?`,
            )
            .run(Date.now(), owner, row.child, row.request);
      });
    }
  }
}
