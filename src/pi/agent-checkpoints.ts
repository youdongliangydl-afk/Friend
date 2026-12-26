import type { PiCatalog } from './catalog';

// A durable cursor for the latest child request. No timers, arguments, approvals or
// child content survive here. Only the current direct owner may inspect this cursor.
export class AgentCheckpoints {
  constructor(private readonly catalog: PiCatalog) {
    catalog.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_agent_checkpoints(
        child TEXT PRIMARY KEY, owner TEXT NOT NULL, request TEXT NOT NULL,
        waiting_since INTEGER, wait_state TEXT
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS pi_agent_checkpoint_forget AFTER DELETE ON sessions BEGIN
        DELETE FROM pi_agent_checkpoints WHERE owner=OLD.id OR child=OLD.id;
      END;
      UPDATE pi_agent_checkpoints SET wait_state='interrupted' WHERE wait_state='waiting';
    `);
  }

  bind(owner: string, child: string, request: string) {
    this.catalog.db
      .prepare(
        `
      INSERT OR REPLACE INTO pi_agent_checkpoints(child,owner,request)
      SELECT sid,?,id FROM commands WHERE sid=? AND id=?
    `,
      )
      .run(owner, child, request);
  }

  current(owner: string, child: string) {
    const row = this.catalog.db
      .prepare(
        `
      SELECT request, waiting_since, wait_state,
        (SELECT phase FROM pi_child_receipts r WHERE r.request=pi_agent_checkpoints.request
          AND r.owner=pi_agent_checkpoints.owner AND r.child=pi_agent_checkpoints.child) AS receipt,
        (SELECT id FROM commands WHERE sid=child ORDER BY rowid DESC LIMIT 1) AS latest,
        (SELECT state FROM commands WHERE sid=child AND id=request) AS state
      FROM pi_agent_checkpoints WHERE owner=? AND child=?
    `,
      )
      .get(owner, child);
    if (!row) return;
    return {
      request: String(row.request),
      current: row.request === row.latest,
      consumed: row.state === 'consumed',
      reserved: row.receipt === 'reserved',
      wait: row.wait_state ? { state: String(row.wait_state), since: Number(row.waiting_since) } : undefined,
    };
  }

  wait(
    owner: string,
    child: string,
    request: string,
    state: 'waiting' | 'cancelled' | 'pending' | 'timeout',
  ) {
    this.catalog.db
      .prepare(
        `
      UPDATE pi_agent_checkpoints SET wait_state=?,
        waiting_since=CASE WHEN ?='waiting' THEN ? ELSE COALESCE(waiting_since,?) END
      WHERE owner=? AND child=? AND request=? AND wait_state IS NOT 'collected'
    `,
      )
      .run(state, state, Date.now(), Date.now(), owner, child, request);
  }
}
