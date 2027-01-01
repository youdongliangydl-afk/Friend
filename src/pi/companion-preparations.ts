import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { budgetResetAt, remainingTokens } from './companion-budget';
import { sourceLabels, sources, type Preparation, type SourceKind, type SourceSample } from './companion-contract';
import { recommendationFingerprint, seatCount, type PreparationInvalidation, type SeatCount } from './companion-preparation-changes';
import { fileCurrent } from './companion-sources-local';

const minute = 60_000;
const retention = 7 * 24 * 60 * minute;
const leaseDuration = 2 * minute;
const maxAttempts = 3;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type PreparationBinding = { grant: string; trigger: string };
export type PreparationClaim = PreparationBinding & {
  id: string;
  sessionId: string;
  kind: SourceKind;
  key: string;
  fingerprint: string;
  estimate: number;
  monthlyLimit?: number;
  validUntil?: number;
  goalId?: string;
};
export type PreparationLease = { owner: string; id: string; sessionId: string; token: string; attempt: number };
type PreparationResult = Pick<Preparation, 'title' | 'reason' | 'body' | 'source' | 'priority'>;
type Finish = { publishInMatter?: () => void; skipped?: boolean; used?: number; binding?: PreparationBinding; result?: PreparationResult; retryable?: boolean; material?: SourceSample };
type Job = {
  id: string;
  session_id: string;
  state: 'running' | 'retry' | 'complete' | 'failed';
  attempt: number;
  retry_at: number;
  created: number;
  expected_version: number;
  goal_id: string | null;
  source_key: string;
};
type Attempt = {
  session_id: string;
  owner: string;
  matter_id: string;
  attempt: number;
  binding: string;
  lease_until: number;
  valid_until: number;
  state: 'running' | 'uncertain' | 'settled';
};
type RecommendationBasis = SeatCount & { kind: SourceKind };
type StoredPreparation = Omit<Preparation, 'goalId' | 'adoptedAt' | 'invalidated'> & {
  goalId: string | null;
  adoptedAt: number | null;
  invalidation: string | null;
  recommendationBasis: string | null;
};
type DataSession = {
  id: string;
  sessionId: string;
  created: number;
  state: 'pending' | 'ready' | 'adopted' | 'goal';
};
type CleanupResult = boolean | { removed: boolean; used?: number };
type CleanupRow = { session_id: string; matter_id: string };

const preparationColumns = `
  id, session_id AS sessionId, title, reason, body, source, state, priority, version,
  created, published, expires, adopted_at AS adoptedAt, goal_id AS goalId,
  invalidated AS invalidation, recommendation_basis AS recommendationBasis`;

const dataScope = `((? IS NULL OR goal_id IS NULL) AND created BETWEEN ? AND ?
  OR COALESCE(goal_id IN (SELECT value FROM json_each(?)), 0))`;

function dataScopeParams(since: number, until: number, goalIds?: readonly string[]) {
  const goals = goalIds === undefined ? null : JSON.stringify(goalIds);
  return [goals, since, until, goals] as const;
}

function publicPreparation(row: StoredPreparation): Preparation {
  const { goalId, adoptedAt, invalidation, recommendationBasis: _basis, ...item } = row;
  return {
    ...item,
    ...(goalId === null ? {} : { goalId }),
    ...(adoptedAt === null ? {} : { adoptedAt }),
    ...(invalidation && { invalidated: JSON.parse(invalidation) as PreparationInvalidation }),
  };
}

function signature(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function bindingSignature(binding: PreparationBinding) {
  return signature(binding.grant, binding.trigger);
}

function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validResult(result: PreparationResult) {
  return typeof result.title === 'string' && !!result.title.trim() &&
    typeof result.body === 'string' && !!result.body.trim() &&
    typeof result.source === 'string' && !!result.source.trim() &&
    typeof result.reason === 'string' && ['normal', 'important', 'urgent'].includes(result.priority);
}

function localDay(at: number) {
  const date = new Date(at);
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function localMonthStart(at: number) {
  return Math.floor(localDay(at) / 100) * 100 + 1;
}

export class Preparations {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_companion_preparation_jobs (
        owner TEXT NOT NULL, source_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
        id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, goal_id TEXT, created INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','retry','complete','failed')),
        attempt INTEGER NOT NULL, retry_at INTEGER NOT NULL, expected_version INTEGER NOT NULL,
        ignored_version INTEGER, PRIMARY KEY(owner, source_key, fingerprint)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_companion_preparation_matter
        ON pi_companion_preparation_jobs(id);
      CREATE UNIQUE INDEX IF NOT EXISTS pi_companion_preparation_active_source
        ON pi_companion_preparation_jobs(owner, source_key) WHERE state='running';
      CREATE TABLE IF NOT EXISTS pi_companion_preparation_attempts (
        session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, matter_id TEXT NOT NULL, token TEXT NOT NULL,
        attempt INTEGER NOT NULL, binding TEXT NOT NULL, lease_until INTEGER NOT NULL,
        valid_until INTEGER NOT NULL, day INTEGER NOT NULL, mode TEXT NOT NULL, is_goal INTEGER NOT NULL,
        estimate INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK(state IN ('running','uncertain','settled'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_companion_preparation_usage
        ON pi_companion_preparation_attempts(owner, day);
      CREATE TABLE IF NOT EXISTS pi_companion_purged_usage (
        owner TEXT PRIMARY KEY, month INTEGER NOT NULL, used INTEGER NOT NULL, reserved INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_companion_preparation_attempt_matter
        ON pi_companion_preparation_attempts(owner, matter_id);
      CREATE TABLE IF NOT EXISTS pi_companion_preparations (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, source_key TEXT, session_id TEXT NOT NULL UNIQUE,
        goal_id TEXT, state TEXT NOT NULL CHECK(state IN ('ready','adopted')),
        title TEXT NOT NULL, reason TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL,
        priority TEXT NOT NULL, version INTEGER NOT NULL, created INTEGER NOT NULL,
        published INTEGER NOT NULL, expires INTEGER NOT NULL, adopted_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_companion_preparations_owner
        ON pi_companion_preparations(owner, source_key, expires);
      CREATE TABLE IF NOT EXISTS pi_companion_preparation_cleanup (
        session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, matter_id TEXT NOT NULL,
        available INTEGER NOT NULL, lock_until INTEGER NOT NULL DEFAULT 0, lock_token TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_companion_preparation_cleanup_owner
        ON pi_companion_preparation_cleanup(owner, available);
    `);
    const columns = new Set(db.prepare('PRAGMA table_info(pi_companion_preparations)').all().map(row => row.name));
    if (!columns.has('invalidated')) db.exec('ALTER TABLE pi_companion_preparations ADD COLUMN invalidated TEXT');
    if (!columns.has('recommendation_basis')) db.exec('ALTER TABLE pi_companion_preparations ADD COLUMN recommendation_basis TEXT');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pi_companion_preparation_current_source
      ON pi_companion_preparations(owner, source_key)
      WHERE state='ready' AND goal_id IS NULL AND invalidated IS NULL;
      DROP INDEX IF EXISTS pi_companion_preparation_ready_source;`);
  }

  private atomic<T>(action: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT companion_preparation' : 'BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec(nested ? 'RELEASE companion_preparation' : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO companion_preparation; RELEASE companion_preparation' : 'ROLLBACK');
      throw error;
    }
  }

  claim(owner: string, input: PreparationClaim): PreparationLease | undefined {
    if (!owner || !uuid.test(input.id) || !uuid.test(input.sessionId) ||
      (input.goalId !== undefined && !uuid.test(input.goalId)) || !sources.includes(input.kind) ||
      !input.key || !input.fingerprint || !input.grant || !input.trigger ||
      !isAmount(input.estimate) || input.estimate === 0 ||
      (input.monthlyLimit !== undefined && !isAmount(input.monthlyLimit)) ||
      (input.validUntil !== undefined && !Number.isSafeInteger(input.validUntil))) {
      return undefined;
    }
    const key = signature(input.kind, input.key, input.goalId ?? '');
    const fingerprint = signature(input.fingerprint);
    return this.atomic(() => {
      const now = this.now();
      if (input.validUntil !== undefined && input.validUntil <= now) return undefined;
      this.expireAt(owner, now);
      let prior = this.db.prepare(`
        SELECT * FROM pi_companion_preparation_jobs WHERE owner=? AND source_key=? AND fingerprint=?
      `).get(owner, key, fingerprint) as Job | undefined;
      if (this.db.prepare(`
        SELECT 1 FROM pi_companion_preparation_jobs WHERE owner=? AND source_key=? AND state='running'
      `).get(owner, key) || this.sessionKnown(input.sessionId)) return undefined;
      const current = this.db.prepare(`
        SELECT ${preparationColumns} FROM pi_companion_preparations
        WHERE owner=? AND source_key=? AND state='ready' AND goal_id IS NULL AND invalidated IS NULL
      `).get(owner, key) as StoredPreparation | undefined;
      // If a still-visible recommendation changed from A to B and now back to A, refresh
      // that card. Never revive an ignored, expired or adopted recommendation this way.
      if (prior?.state === 'complete' && current && prior.id === current.id && prior.session_id !== current.sessionId)
        prior = undefined;
      // A source can return to an earlier value. Produce a new recommendation
      // while keeping the withdrawn edition and its original decision immutable.
      if (prior?.state === 'complete' && !current && this.getStored(owner, prior.id)?.invalidation) prior = undefined;
      // The previous private session must be accounted for before retrying the same input.
      if (prior && (prior.state !== 'retry' || prior.retry_at > now ||
        this.db.prepare('SELECT 1 FROM pi_companion_preparation_cleanup WHERE session_id=?').get(prior.session_id))) {
        return undefined;
      }
      if (prior && ((current && prior.id !== current.id) || prior.expected_version !== (current?.version ?? 0))) {
        return undefined;
      }
      const id = prior?.id ?? current?.id ?? input.id;
      if (!prior && !current && this.matterKnown(id)) return undefined;

      const day = localDay(now);
      // Check and reserve in the same write transaction. Confirmed goal rounds
      // have their own usage receipts and do not compete with exploration.
      if (!input.goalId && input.monthlyLimit !== undefined &&
        input.estimate > remainingTokens(input.monthlyLimit, this.monthlyUsage(owner, now))) return undefined;

      const { sessionId } = input;
      const token = randomUUID();
      const attempt = (prior?.attempt ?? 0) + 1;
      const validUntil = Math.min(input.validUntil ?? Number.MAX_SAFE_INTEGER, current?.expires ?? Infinity);
      this.db.prepare(`
        INSERT INTO pi_companion_preparation_jobs
          (owner,source_key,fingerprint,id,session_id,goal_id,created,state,attempt,retry_at,expected_version)
        VALUES(?,?,?,?,?,?,?,'running',?,0,?)
        ON CONFLICT(owner,source_key,fingerprint) DO UPDATE SET
          id=excluded.id,session_id=excluded.session_id,created=excluded.created,state='running',attempt=excluded.attempt,retry_at=0,
          expected_version=excluded.expected_version
      `).run(owner, key, fingerprint, id, sessionId, input.goalId ?? null, prior?.created ?? current?.created ?? now,
        attempt, current?.version ?? 0);
      this.db.prepare(`
        INSERT INTO pi_companion_preparation_attempts
          (session_id, owner, matter_id, token, attempt, binding, lease_until, valid_until, day, mode,
           is_goal, estimate, state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'running')
      `).run(sessionId, owner, id, token, attempt, bindingSignature(input), Math.min(now + leaseDuration, validUntil),
        validUntil, day, 'auto', Number(!!input.goalId), input.estimate);
      return { owner, id, sessionId, token, attempt };
    });
  }

  private sessionKnown(sessionId: string) {
    return this.db.prepare(`
      SELECT 1 FROM pi_companion_preparation_attempts WHERE session_id=?
      UNION ALL SELECT 1 FROM pi_companion_preparations WHERE session_id=?
      UNION ALL SELECT 1 FROM pi_companion_preparation_cleanup WHERE session_id=? LIMIT 1
    `).get(sessionId, sessionId, sessionId);
  }

  private matterKnown(id: string) {
    return this.db.prepare(`
      SELECT 1 FROM pi_companion_preparation_jobs WHERE id=?
      UNION ALL SELECT 1 FROM pi_companion_preparations WHERE id=? LIMIT 1
    `).get(id, id);
  }

  private leasedAttempt(lease: PreparationLease): Attempt | undefined {
    return this.db.prepare(`
      SELECT * FROM pi_companion_preparation_attempts
      WHERE session_id=? AND owner=? AND matter_id=? AND token=? AND attempt=?
    `).get(lease.sessionId, lease.owner, lease.id, lease.token, lease.attempt) as Attempt | undefined;
  }

  check(lease: PreparationLease, binding: PreparationBinding): boolean {
    const row = this.leasedAttempt(lease);
    return !!row && row.state === 'running' && row.lease_until > this.now() &&
      row.binding === bindingSignature(binding);
  }

  renew(lease: PreparationLease, binding: PreparationBinding): boolean {
    return this.atomic(() => {
      const now = this.now();
      return !!this.db.prepare(`
        UPDATE pi_companion_preparation_attempts SET lease_until=MIN(?, valid_until)
        WHERE session_id=? AND owner=? AND matter_id=? AND token=? AND attempt=?
          AND state='running' AND lease_until>? AND binding=?
      `).run(now + leaseDuration, lease.sessionId, lease.owner, lease.id, lease.token, lease.attempt,
        now, bindingSignature(binding)).changes;
    });
  }

  account(lease: PreparationLease, used: number): void {
    if (!isAmount(used)) return;
    this.db.prepare(`
      UPDATE pi_companion_preparation_attempts SET used=MAX(used, ?)
      WHERE session_id=? AND owner=? AND matter_id=? AND token=? AND attempt=?
    `).run(used, lease.sessionId, lease.owner, lease.id, lease.token, lease.attempt);
  }

  monthlyUsage(owner: string, now = this.now()) {
    // Reuse the indexed YYYYMMDD stored at claim time. Late receipts stay with
    // the original month. Unverified or in-flight requests reserve only the
    // difference from any measured partial charge, so it is not counted twice.
    const resetAt = budgetResetAt(now);
    const first = localMonthStart(now);
    const totals = this.db.prepare(`
      SELECT COALESCE(SUM(used), 0) AS used, COALESCE(SUM(reserved), 0) AS reserved FROM (
        SELECT used, CASE WHEN state='settled' THEN 0 ELSE MAX(estimate - used, 0) END AS reserved
        FROM pi_companion_preparation_attempts WHERE owner=? AND day>=? AND day<? AND is_goal=0
        UNION ALL
        SELECT used, reserved FROM pi_companion_purged_usage WHERE owner=? AND month=?
      )
    `).get(owner, first, localDay(resetAt), owner, first) as { used: number; reserved: number };
    return { used: totals.used, reserved: totals.reserved, resetAt };
  }

  used(owner: string): number {
    return this.monthlyUsage(owner).used;
  }

  finish(lease: PreparationLease, outcome: Finish): Preparation | undefined {
    return this.atomic(() => {
      const { owner, sessionId, id } = lease;
      const row = this.leasedAttempt(lease);
      if (!row) return undefined;
      const now = this.now();
      const measured = isAmount(outcome.used) ? outcome.used : null;
      // A late provider receipt may settle charges without reviving its lease or result.
      this.db.prepare(`
        UPDATE pi_companion_preparation_attempts
          SET used=MAX(used, COALESCE(?, used)), state=CASE
            WHEN ? IS NOT NULL OR state='settled' THEN 'settled' ELSE 'uncertain' END
        WHERE session_id=? AND owner=?
      `).run(measured, measured, sessionId, owner);
      if (row.state !== 'running') return undefined;
      const job = this.db.prepare(`
        SELECT * FROM pi_companion_preparation_jobs WHERE owner=? AND session_id=? AND state='running'
      `).get(owner, sessionId) as Job | undefined;
      if (!job) return undefined;
      const current = this.getStored(owner, id);
      const validClaim = row.lease_until > now && outcome.binding &&
        row.binding === bindingSignature(outcome.binding) &&
        (job.expected_version === 0 ? !current :
          current?.version === job.expected_version && current.state === 'ready' && current.expires > now);
      if (validClaim && (outcome.skipped || outcome.publishInMatter) && !job.goal_id && !outcome.result) {
        // Matter follow-ups share this transaction, quota and cleanup, with
        // their own projection instead of a second card on the shelf.
        outcome.publishInMatter?.();
        // A verified no-op consumes its measured usage and suppresses retries for this snapshot.
        this.db.prepare(`
          UPDATE pi_companion_preparation_jobs SET state='complete' WHERE owner=? AND session_id=?
        `).run(owner, sessionId);
        this.queueCleanup(owner, sessionId, id, now);
        if (current) this.retire(owner, current, now);
        return undefined;
      }
      if (!validClaim || !outcome.result || !validResult(outcome.result)) {
        this.fail(row, now, !!outcome.retryable);
        return undefined;
      }
      const published = current?.published ?? now;
      const expires = Math.min(published + retention, row.valid_until);
      const item: Preparation = {
        ...outcome.result,
        id, sessionId, state: 'ready', created: current?.created ?? job.created, published,
        expires, version: (current?.version ?? 0) + 1, ...(job.goal_id ? { goalId: job.goal_id } : {}),
      };
      const material = outcome.material;
      const seats = material && !job.goal_id && seatCount(material.text);
      this.put(owner, job.source_key, item, seats && material ? { ...seats, kind: material.kind } : undefined);
      this.attachLatest(owner, job.source_key, id);
      this.db.prepare(`
        UPDATE pi_companion_preparation_jobs SET state='complete' WHERE owner=? AND session_id=?
      `).run(owner, sessionId);
      if (current) this.queueCleanup(owner, current.sessionId, id, now);
      return item;
    });
  }

  private fail(row: Attempt, now: number, retryable: boolean) {
    const retryAt = now + row.attempt * minute;
    const retry = retryable && row.attempt < maxAttempts && row.valid_until > retryAt;
    this.db.prepare(`
      UPDATE pi_companion_preparation_jobs SET state=?, retry_at=? WHERE owner=? AND session_id=? AND state='running'
    `).run(retry ? 'retry' : 'failed', retryAt, row.owner, row.session_id);
    this.db.prepare(`
      UPDATE pi_companion_preparation_attempts SET state='uncertain'
      WHERE session_id=? AND owner=? AND state='running'
    `).run(row.session_id, row.owner);
    this.queueCleanup(row.owner, row.session_id, row.matter_id, now);
  }

  private getStored(owner: string, id: string): StoredPreparation | undefined {
    return this.db.prepare(`
      SELECT ${preparationColumns} FROM pi_companion_preparations WHERE owner=? AND id=?
    `).get(owner, id) as StoredPreparation | undefined;
  }

  get(owner: string, id: string): Preparation | undefined {
    const item = this.getStored(owner, id);
    return item && !item.goalId && (item.state === 'adopted' || item.expires > this.now()) ?
      publicPreparation(item) : undefined;
  }

  list(owner: string): Preparation[] {
    const rows = this.db.prepare(`
      SELECT ${preparationColumns} FROM pi_companion_preparations
      WHERE owner=? AND goal_id IS NULL AND (state='adopted' OR expires>?)
      ORDER BY published DESC, id
    `).all(owner, this.now()) as StoredPreparation[];
    return rows.map(publicPreparation);
  }

  private attachLatest(owner: string, key: string, id: string) {
    this.db.prepare(`UPDATE pi_companion_preparations
      SET invalidated=json_set(invalidated, '$.latestId', ?)
      WHERE owner=? AND id<>? AND invalidated IS NOT NULL AND source_key=?
    `).run(id, owner, id, key);
  }

  reconcileRecommendationSources(owner: string, samples: readonly SourceSample[], watchId?: string): boolean {
    if (!samples.length) return false;
    return this.atomic(() => {
      let changed = false;
      const counted = new Set<string>();
      for (const sample of samples) {
        const key = signature(sample.kind, sample.key, '');
        if (counted.has(key) || fileCurrent(sample)?.() === false || samples.some(other => other.kind === sample.kind && other.key === sample.key &&
            other.text !== sample.text)) continue;
        counted.add(key);
        const rows = this.db.prepare(`SELECT ${preparationColumns},
          (SELECT fingerprint FROM pi_companion_preparation_jobs jobs
            WHERE jobs.session_id=pi_companion_preparations.session_id) AS fingerprint
          FROM pi_companion_preparations WHERE owner=? AND source_key=? AND goal_id IS NULL
            AND invalidated IS NULL AND (state='adopted' OR expires>?)
        `).all(owner, key, this.now()) as (StoredPreparation & { fingerprint: string | null })[];
        for (const row of rows) {
          if (!row.fingerprint || row.fingerprint === signature(recommendationFingerprint(sample))) continue;
          const recorded = row.recommendationBasis ? JSON.parse(row.recommendationBasis) as RecommendationBasis : undefined;
          const before = recorded ? { people: recorded.people, seats: recorded.seats, room: recorded.room } : seatCount(row.body);
          if (!before) continue;
          const after = seatCount(sample.text, before.room);
          if (after && after.people === before.people && after.seats === before.seats) continue;
          const invalidation: PreparationInvalidation = { source: sample.title, before, after, watchId };
          this.db.prepare(`UPDATE pi_companion_preparations
            SET invalidated=? WHERE owner=? AND id=? AND invalidated IS NULL
          `).run(JSON.stringify(invalidation), owner, row.id);
          this.cancelMatter(owner, row.id, this.now());
          changed = true;
        }
      }
      return changed;
    });
  }

  async verifyRecommendationSources(owner: string, id: string, version: number,
    read: (kind: SourceKind) => Promise<SourceSample[]>): Promise<void> {
    const row = this.getStored(owner, id);
    if (!row || row.version !== version && !(row.state === 'adopted' && row.version - 1 === version)) return;
    if (row.invalidation) throw Error('资料已变化，请查看最新方案。');
    if (row.state === 'adopted') return;
    const basis = row.recommendationBasis ? JSON.parse(row.recommendationBasis) as RecommendationBasis : undefined;
    // Older ready rows have only the job's hashed source key and the saved prose.
    const kind = basis?.kind ?? (seatCount(row.body) ? sources.find(kind =>
      row.source.startsWith(sourceLabels[kind] + ' · ')) : undefined);
    if (!kind) return;
    const bound = this.db.prepare(`SELECT source_key AS key FROM pi_companion_preparations
      WHERE owner=? AND id=?`).get(owner, id)?.key;
    if (!bound) return;
    const samples = await read(kind);
    const matches = samples.filter(sample => sample.kind === kind && signature(kind, sample.key, '') === bound);
    if (!matches.length || matches.some(sample => sample.text !== matches[0].text || fileCurrent(sample)?.() === false))
      throw Error('暂时无法核对原资料，请稍后再试。');
    if (this.reconcileRecommendationSources(owner, matches) || this.getStored(owner, id)?.invalidation)
      throw Error('资料已变化，请查看最新方案。');
  }

  adopt(owner: string, id: string, version: number, promote?: (item: Preparation) => void): Preparation | undefined {
    return this.atomic(() => {
      const now = this.now();
      const row = this.getStored(owner, id);
      if (!row || row.goalId || row.invalidation) return undefined;
      if (row.state === 'adopted') {
        return version === row.version || version === row.version - 1 ? publicPreparation(row) : undefined;
      }
      if (row.version !== version || row.expires <= now) return undefined;
      const item = publicPreparation({ ...row, state: 'adopted', adoptedAt: now, version: version + 1 });
      this.db.prepare(`
        UPDATE pi_companion_preparations SET state='adopted', adopted_at=?, version=? WHERE owner=? AND id=?
      `).run(now, item.version, owner, id);
      this.cancelMatter(owner, id, now);
      promote?.(item);
      return item;
    });
  }

  updateAdopted(owner: string, id: string, version: number,
    result: Pick<Preparation, 'title' | 'body' | 'reason'>): Preparation | undefined {
    if (typeof result.title !== 'string' || !result.title.trim() || typeof result.body !== 'string' ||
      !result.body.trim() || typeof result.reason !== 'string') return undefined;
    const row = this.db.prepare(`
      UPDATE pi_companion_preparations SET title=?, body=?, reason=?, version=version+1
      WHERE owner=? AND id=? AND goal_id IS NULL AND state='adopted' AND version=? AND invalidated IS NULL
      RETURNING ${preparationColumns}
    `).get(result.title, result.body, result.reason, owner, id, version) as StoredPreparation | undefined;
    return row ? publicPreparation(row) : undefined;
  }

  ignore(owner: string, id: string, version: number): boolean {
    return this.atomic(() => {
      const now = this.now();
      const row = this.getStored(owner, id);
      if (!row) return !!this.db.prepare(`
        SELECT 1 FROM pi_companion_preparation_jobs WHERE owner=? AND id=? AND ignored_version=?
      `).get(owner, id, version);
      if (row.goalId || row.state !== 'ready' || row.version !== version || row.expires <= now) return false;
      this.db.prepare(`
        UPDATE pi_companion_preparation_jobs SET ignored_version=? WHERE owner=? AND session_id=?
      `).run(version, owner, row.sessionId);
      this.retire(owner, row, now);
      return true;
    });
  }

  expire(owner: string): number {
    return this.atomic(() => this.expireAt(owner, this.now()));
  }

  private expireAt(owner: string, now: number): number {
    const expired = this.db.prepare(`
      SELECT ${preparationColumns} FROM pi_companion_preparations
      WHERE owner=? AND goal_id IS NULL AND state='ready' AND expires<=?
    `).all(owner, now) as StoredPreparation[];
    for (const item of expired) this.retire(owner, item, now);
    const interrupted = this.db.prepare(`
      SELECT * FROM pi_companion_preparation_attempts WHERE owner=? AND state='running' AND lease_until<=?
    `).all(owner, now) as Attempt[];
    for (const row of interrupted) this.fail(row, now, true);
    return expired.length;
  }

  private cancelMatter(owner: string, id: string, now: number) {
    const running = this.db.prepare(`
      SELECT * FROM pi_companion_preparation_attempts WHERE owner=? AND matter_id=? AND state='running'
    `).all(owner, id) as Attempt[];
    for (const row of running) this.fail(row, now, false);
  }

  private retire(owner: string, item: StoredPreparation, now: number) {
    this.db.prepare('DELETE FROM pi_companion_preparations WHERE owner=? AND id=?').run(owner, item.id);
    if (item.state === 'ready') this.queueCleanup(owner, item.sessionId, item.id, now);
    this.cancelMatter(owner, item.id, now);
  }

  cleanupAfterRevision(owner:string, sessionId:string, matterId:string) {
    this.queueCleanup(owner,sessionId,matterId,this.now());
  }

  private queueCleanup(owner: string, sessionId: string, id: string, now: number) {
    this.db.prepare(`
      INSERT OR IGNORE INTO pi_companion_preparation_cleanup(session_id,owner,matter_id,available) VALUES(?,?,?,?)
    `).run(sessionId, owner, id, now);
  }

  async cleanup(owner: string, remove: (
    owner: string, sessionId: string, matterId: string
  ) => CleanupResult | Promise<CleanupResult>): Promise<void> {
    if (this.db.isTransaction) throw Error('准备事项的清理需要在数据事务提交后执行。');
    this.expire(owner);
    const rows = this.db.prepare(`
      SELECT session_id,matter_id FROM pi_companion_preparation_cleanup
      WHERE owner=? AND available<=? AND lock_until<=? ORDER BY available,session_id
    `).all(owner, this.now(), this.now()) as CleanupRow[];
    for (const row of rows) {
      const now = this.now();
      const token = randomUUID();
      const claimed = this.db.prepare(`
        UPDATE pi_companion_preparation_cleanup SET lock_until=?, lock_token=?
        WHERE owner=? AND session_id=? AND available<=? AND lock_until<=?
      `).run(now + leaseDuration, token, owner, row.session_id, now, now);
      if (!claimed.changes) continue;

      let result: CleanupResult = false;
      try {
        // The Work layer rechecks the actual owner and session before removing app-owned files.
        result = await remove(owner, row.session_id, row.matter_id);
      } catch {
        // Retain the idempotent cleanup operation if the file store was unavailable.
      }
      this.atomic(() => {
        if (!this.db.prepare(`
          SELECT 1 FROM pi_companion_preparation_cleanup WHERE owner=? AND session_id=? AND lock_token=?
        `).get(owner, row.session_id, token)) return;
        if (typeof result === 'object' && isAmount(result.used)) {
          this.db.prepare(`
            UPDATE pi_companion_preparation_attempts SET used=MAX(used,?), state='settled'
            WHERE owner=? AND session_id=? AND state<>'running'
          `).run(result.used, owner, row.session_id);
        }
        if (typeof result === 'boolean' ? result : result.removed) {
          this.db.prepare('DELETE FROM pi_companion_preparation_cleanup WHERE owner=? AND session_id=?')
            .run(owner, row.session_id);
        } else {
          this.db.prepare(`
            UPDATE pi_companion_preparation_cleanup SET available=?, lock_until=0, lock_token=NULL
            WHERE owner=? AND session_id=?
          `).run(this.now() + minute, owner, row.session_id);
        }
      });
    }
  }

  exportData(owner: string, since = 0, until = Number.MAX_SAFE_INTEGER): Preparation[] {
    const rows = this.db.prepare(`
      SELECT ${preparationColumns} FROM pi_companion_preparations
      WHERE owner=? AND created BETWEEN ? AND ? AND (state='adopted' OR goal_id IS NOT NULL OR expires>?)
      ORDER BY created, id
    `).all(owner, since, until, this.now()) as StoredPreparation[];
    return rows.map(publicPreparation);
  }

  dataSessions(owner: string, since = 0, until = Number.MAX_SAFE_INTEGER, goalIds?: readonly string[]): DataSession[] {
    const params = dataScopeParams(since, until, goalIds);
    const published = (this.db.prepare(`SELECT ${preparationColumns} FROM pi_companion_preparations
      WHERE owner=? AND ${dataScope} AND (state='adopted' OR goal_id IS NOT NULL OR expires>?)
      ORDER BY created,id`).all(owner, ...params, this.now()) as StoredPreparation[]).map(
      ({ id, sessionId, created, state, goalId }): DataSession =>
        ({ id, sessionId, created, state: goalId ? 'goal' : state }),
    );
    const pending = this.db.prepare(`
      SELECT id, session_id AS sessionId, created, 'pending' AS state FROM pi_companion_preparation_jobs
      WHERE owner=? AND ${dataScope} AND state='running'
    `).all(owner, ...params) as DataSession[];
    return [...published, ...pending.map((row) => ({ ...row }))];
  }

  purgeData(owner: string, since = 0, until = Number.MAX_SAFE_INTEGER, goalIds?: readonly string[], clearAll = false): number {
    return this.atomic(() => {
      const now = this.now();
      // Removing selected matters must not create new spending capacity. Retain
      // just this month's aggregate, without session IDs, grants or content.
      const before = clearAll ? undefined : this.monthlyUsage(owner, now);
      this.db.prepare('DELETE FROM pi_companion_purged_usage WHERE owner=?').run(owner);
      const params = dataScopeParams(since, until, goalIds);
      const items = this.db.prepare(`
        SELECT ${preparationColumns} FROM pi_companion_preparations WHERE owner=? AND ${dataScope}
      `).all(owner, ...params) as StoredPreparation[];
      const jobs = this.db.prepare(`
        SELECT DISTINCT id FROM pi_companion_preparation_jobs
        WHERE owner=? AND ${dataScope}
          AND id NOT IN (SELECT id FROM pi_companion_preparations WHERE owner=? AND NOT ${dataScope})
      `).all(owner, ...params, owner, ...params) as { id: string }[];
      for (const item of items) this.retire(owner, item, now);
      const ids = new Set([...items, ...jobs].map(({ id }) => id));
      for (const id of ids) {
        this.cancelMatter(owner, id, now);
        this.db.prepare('DELETE FROM pi_companion_preparation_attempts WHERE owner=? AND matter_id=?').run(owner, id);
        this.db.prepare('DELETE FROM pi_companion_preparation_jobs WHERE owner=? AND id=?').run(owner, id);
      }
      if (before) {
        const after = this.monthlyUsage(owner, now);
        const used = before.used - after.used;
        const reserved = before.reserved - after.reserved;
        if (used || reserved) this.db.prepare('INSERT INTO pi_companion_purged_usage(owner,month,used,reserved) VALUES(?,?,?,?)')
          .run(owner, localMonthStart(now), used, reserved);
      }
      return items.length;
    });
  }

  restoreData(owner: string, items: readonly Preparation[]): number {
    return this.atomic(() => {
      let inserted = 0;
      const now = this.now();
      for (const item of items) {
        if (!owner || !item || !uuid.test(item.id) || !uuid.test(item.sessionId) ||
          (item.goalId !== undefined && !uuid.test(item.goalId)) ||
          !validResult(item) || !isAmount(item.created) || !isAmount(item.published) ||
          !isAmount(item.expires) || !isAmount(item.version) || item.version === 0 ||
          item.created > item.published || item.published >= item.expires ||
          item.expires > item.published + retention ||
          (item.state !== 'ready' && item.state !== 'adopted') ||
          (item.state === 'ready' && (item.adoptedAt !== undefined || (!item.goalId && item.expires <= now))) ||
          (item.state === 'adopted' && (!isAmount(item.adoptedAt) || item.adoptedAt < item.published)) ||
          this.matterKnown(item.id) || this.sessionKnown(item.sessionId)) continue;
        this.put(owner, null, item);
        inserted++;
      }
      return inserted;
    });
  }

  private put(owner: string, key: string | null, item: Preparation, basis?: RecommendationBasis) {
    this.db.prepare(`
      INSERT INTO pi_companion_preparations
        (id,owner,source_key,session_id,goal_id,state,title,reason,body,source,priority,version,created,published,expires,
         adopted_at, invalidated, recommendation_basis)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,title=excluded.title,reason=excluded.reason,
        body=excluded.body,source=excluded.source,priority=excluded.priority,version=excluded.version,
        expires=excluded.expires, invalidated=excluded.invalidated, recommendation_basis=excluded.recommendation_basis
        WHERE owner=excluded.owner
    `).run(item.id, owner, key, item.sessionId, item.goalId ?? null, item.state, item.title, item.reason, item.body,
      item.source, item.priority, item.version, item.created, item.published, item.expires, item.adoptedAt ?? null,
      item.invalidated ? JSON.stringify(item.invalidated) : null, basis ? JSON.stringify(basis) : null);
  }
}
