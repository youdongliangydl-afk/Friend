import type { DatabaseSync } from 'node:sqlite';
import type { UsageEvent } from './provider-usage';

export type ReviewUsageBinding = {
  owner: string;
  delegationId: string;
  role: 'main' | 'work' | 'child' | 'review';
  taskId?: string;
  runId?: string;
  attemptId?: string;
};

export type ReviewUsageSummary = {
  requests: number;
  transportRetries: number;
  knownTokens: number;
  missingUsage: number;
  elapsedMs: number;
};

export function installReviewUsage(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_review_usage_bindings(
      sid TEXT NOT NULL, request_id TEXT NOT NULL,
      owner TEXT NOT NULL, delegation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('main','work','child','review')),
      task_id TEXT, run_id TEXT, attempt_id TEXT,
      PRIMARY KEY(sid, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_review_usage_owner ON pi_review_usage_bindings(owner, delegation_id);
    CREATE TABLE IF NOT EXISTS pi_review_usage(
      sid TEXT NOT NULL, request_id TEXT NOT NULL, operation_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      stream_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0),
      source TEXT NOT NULL CHECK(source IN ('agent','compression','advisor','delivery-review','widget-review')),
      transport_retry INTEGER NOT NULL CHECK(transport_retry IN (0,1)),
      started_at INTEGER NOT NULL, elapsed_ms INTEGER CHECK(elapsed_ms >= 0),
      http_status INTEGER, tokens INTEGER CHECK(tokens > 0),
      PRIMARY KEY(sid, stream_id, sequence)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_review_usage_command ON pi_review_usage(sid, request_id);
    CREATE TRIGGER IF NOT EXISTS pi_review_usage_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_review_usage WHERE sid=OLD.id OR EXISTS(
        SELECT 1 FROM pi_review_usage_bindings b
          WHERE b.owner=OLD.id AND b.sid=pi_review_usage.sid AND b.request_id=pi_review_usage.request_id
      );
      DELETE FROM pi_review_usage_bindings WHERE sid=OLD.id OR owner=OLD.id;
    END;
  `);
}

const id = (value: string) =>
  typeof value === 'string' && value.length > 0 && value.length <= 180 && !value.includes('\0');
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** A command is bound once by the host. A receipt never supplies its owner,
 * delegation or run. Recording telemetry cannot grant execution permission. */
export class ReviewUsage {
  constructor(private readonly db: DatabaseSync) {}

  bound(sid: string, requestId: string) {
    return !!this.db
      .prepare('SELECT 1 FROM pi_review_usage_bindings WHERE sid=? AND request_id=?')
      .get(sid, requestId);
  }

  bind(sid: string, requestId: string, binding: ReviewUsageBinding) {
    const { owner, delegationId, role, taskId, runId, attemptId } = binding;
    if (
      !['main', 'work', 'child', 'review'].includes(role) ||
      ![sid, requestId, owner, delegationId].every(id) ||
      [taskId, runId, attemptId].some((value) => value !== undefined && !id(value)) ||
      (role === 'main' || role === 'review' ? owner !== sid : !taskId || !runId) ||
      (role === 'main' && delegationId !== requestId)
    )
      return false;
    const result = this.db
      .prepare(
        `INSERT INTO pi_review_usage_bindings
      (sid, request_id, owner, delegation_id, role, task_id, run_id, attempt_id)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?) AND EXISTS(SELECT 1 FROM sessions WHERE id=?)
      ON CONFLICT(sid,request_id) DO NOTHING`,
      )
      .run(
        sid,
        requestId,
        owner,
        delegationId,
        role,
        taskId ?? null,
        runId ?? null,
        attemptId ?? null,
        sid,
        owner,
      );
    if (result.changes) return true;
    return !!this.db
      .prepare(
        `SELECT 1 FROM pi_review_usage_bindings
      WHERE sid=? AND request_id=? AND owner=? AND delegation_id=? AND role=?
        AND task_id IS ? AND run_id IS ? AND attempt_id IS ?`,
      )
      .get(sid, requestId, owner, delegationId, role, taskId ?? null, runId ?? null, attemptId ?? null);
  }

  record(sid: string, e: UsageEvent) {
    if (
      !id(sid) ||
      !id(e.requestId) ||
      !id(e.operationId) ||
      !id(e.streamId) ||
      !natural(e.revision) ||
      !e.revision ||
      !natural(e.sequence) ||
      !e.sequence ||
      typeof e.transportRetry !== 'boolean' ||
      (e.sequence > 1 && !e.transportRetry) ||
      !natural(e.startedAt) ||
      !['agent', 'compression', 'advisor', 'delivery-review', 'widget-review'].includes(e.source) ||
      (e.phase !== 'start' && e.phase !== 'finish')
    )
      return false;
    const finished = e.phase === 'finish';
    if (
      finished &&
      (!natural(e.elapsedMs) ||
        (e.httpStatus !== undefined &&
          (!Number.isSafeInteger(e.httpStatus) || e.httpStatus < 100 || e.httpStatus > 599)))
    )
      return false;
    const tokens = finished && e.tokens && natural(e.tokens) ? e.tokens : null;
    // A completed event is self-contained, so a dropped start IPC still counts
    // once. Conflicting, stale and late duplicates never modify a closed row.
    const result = this.db
      .prepare(
        `INSERT INTO pi_review_usage
      (sid,request_id,operation_id,revision,stream_id,sequence,source,transport_retry,started_at,elapsed_ms,http_status,tokens)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(
        SELECT 1 FROM pi_input_handoffs h JOIN pi_review_usage_bindings b
          ON h.sid=b.sid AND h.request_id=b.request_id
        WHERE h.sid=? AND h.request_id=? AND h.operation_id=? AND h.revision=?
          AND (h.phase IN ('dispatching','received') OR
            (h.phase IN ('cancelled','superseded') AND EXISTS(
              SELECT 1 FROM pi_review_usage u WHERE u.sid=h.sid AND u.stream_id=? AND u.sequence=?
                AND u.request_id=h.request_id AND u.operation_id=h.operation_id AND u.revision=h.revision
            )))
      )
      ON CONFLICT(sid,stream_id,sequence) DO UPDATE SET
        elapsed_ms=excluded.elapsed_ms,http_status=excluded.http_status,tokens=excluded.tokens
      WHERE pi_review_usage.elapsed_ms IS NULL AND excluded.elapsed_ms IS NOT NULL
        AND pi_review_usage.request_id=excluded.request_id AND pi_review_usage.operation_id=excluded.operation_id
        AND pi_review_usage.revision=excluded.revision AND pi_review_usage.source=excluded.source
        AND pi_review_usage.transport_retry=excluded.transport_retry AND pi_review_usage.started_at=excluded.started_at`,
      )
      .run(
        sid,
        e.requestId,
        e.operationId,
        e.revision,
        e.streamId,
        e.sequence,
        e.source,
        Number(e.transportRetry),
        e.startedAt,
        finished ? e.elapsedMs : null,
        finished ? (e.httpStatus ?? null) : null,
        tokens,
        sid,
        e.requestId,
        e.operationId,
        e.revision,
        e.streamId,
        e.sequence,
      );
    return result.changes === 1;
  }

  summarize(owner: string, delegationId: string): ReviewUsageSummary {
    // The known sum is a lower bound when any receipt lacks usage. A zero
    // request count means no eligible evidence, including pre-upgrade history.
    const summary = this.db
      .prepare(
        `SELECT COUNT(*) AS requests,
        COALESCE(SUM(u.transport_retry),0) AS transportRetries, TOTAL(u.tokens) AS knownTokens,
        COUNT(*)-COUNT(u.tokens) AS missingUsage, TOTAL(u.elapsed_ms) AS elapsedMs
      FROM pi_review_usage_bindings b JOIN pi_review_usage u
        ON u.sid=b.sid AND u.request_id=b.request_id
      WHERE b.owner=? AND b.delegation_id=?`,
      )
      .get(owner, delegationId);
    const result = { ...summary } as ReviewUsageSummary;
    // An out-of-range provider total must never break a panel read or
    // turn an imprecise floating-point aggregate into a verified amount.
    if (!natural(result.knownTokens)) {
      result.knownTokens = 0;
      result.missingUsage = result.requests;
    }
    if (!natural(result.elapsedMs)) result.elapsedMs = 0;
    return result;
  }
}
