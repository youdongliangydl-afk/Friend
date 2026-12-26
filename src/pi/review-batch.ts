import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { versionedFileIdentity, WorkspaceFiles } from '../tools/files';
import { DELIVERY_DOCUMENT_LIMIT } from './delivery-document';
import { ptcCheckpoint } from './ptc-checkpoint';
import { ensureCheckpointStore } from './ptc-checkpoint-store';
import type { CheckpointItem } from './ptc-receipt';
import { checkpointTotals } from './ptc-totals';
import { safeReadTargetPath } from './shared';

export interface ReviewBatchScope {
  /** A separate panel authorization starts a distinct step, even in the same run. */
  stepId?: string;
  owner: string;
  delegationId: string;
  taskId: string;
  runId: string;
  sessionId: string;
  authority: number;
}

export interface ReviewBatchInput extends ReviewBatchScope {
  workspace: string;
  paths: readonly string[];
  /** Check the original grant, active run and attempt before each read and commit. */
  allowed(): boolean;
  /** Only the original trusted batch recipe, never arguments from the resumed model. */
  projection?: { fields: readonly string[] } | { count: string | readonly string[] };
  parserVersion?: number;
}

export interface ReviewBatchResult {
  digest: string;
  finished: number;
  total: number;
  reused: number;
  processed: number;
  totals?: ReturnType<typeof checkpointTotals>;
}

const schema = 1;
const stale = '交付文件、核验范围或当前授权已变化，请重新核对。';
const incomplete = '交付文件的分项核验未完成，不能提交原汇总。';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function installReviewBatch(db: DatabaseSync) {
  ensureCheckpointStore(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_review_batches(
      scope TEXT PRIMARY KEY, owner TEXT NOT NULL, sid TEXT NOT NULL, workspace_key TEXT NOT NULL,
      manifest TEXT NOT NULL, total INTEGER NOT NULL CHECK(total BETWEEN 1 AND 64),
      token TEXT NOT NULL, digest TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_review_batch_items(
      scope TEXT NOT NULL, item TEXT NOT NULL, version TEXT NOT NULL, proof TEXT NOT NULL,
      PRIMARY KEY(scope,item)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS pi_review_batches_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM ptc_checkpoints WHERE substr(root,1,7)='review:' AND substr(root,8,64) IN
        (SELECT scope FROM pi_review_batches WHERE owner=OLD.id OR sid=OLD.id);
      DELETE FROM pi_review_batch_items WHERE scope IN
        (SELECT scope FROM pi_review_batches WHERE owner=OLD.id OR sid=OLD.id);
      DELETE FROM pi_review_batches WHERE owner=OLD.id OR sid=OLD.id;
    END;
  `);
}

function scopeOf(s: ReviewBatchScope) {
  const ids = [
    s.owner,
    s.delegationId,
    s.taskId,
    s.runId,
    s.sessionId,
    ...(s.stepId !== undefined ? [s.stepId] : []),
  ];
  if (
    ids.some((id) => typeof id !== 'string' || !id.trim()) ||
    !Number.isSafeInteger(s.authority) ||
    s.authority < 0
  )
    throw Error(stale);
  return hash([schema, ...ids, s.authority]);
}

/** The panel reads only committed proofs, never a directory or a model. */
export function reviewBatchProgress(db: DatabaseSync, input: ReviewBatchScope) {
  const row = db
    .prepare(
      `SELECT total, (SELECT count(*) FROM pi_review_batch_items i
    WHERE i.scope=b.scope) AS finished FROM pi_review_batches b WHERE scope=?`,
    )
    .get(scopeOf(input));
  if (row && Number(row.finished) <= Number(row.total))
    return { finished: Number(row.finished), total: Number(row.total) };
}

function workspaceKey(workspace: string) {
  const dir = lstatSync(workspace, { bigint: true });
  if (!dir.isDirectory() || realpathSync.native(workspace) !== workspace) throw Error(stale);
  return hash([workspace, String(dir.dev), String(dir.ino), String(dir.birthtimeNs)]);
}

function readPlan(input: ReviewBatchInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!input.allowed()) throw Error(stale);
  const scope = scopeOf(input);
  const { workspace, sessionId, owner, parserVersion = 1 } = input;
  const paths = [...input.paths];
  const projection = input.projection && structuredClone(input.projection);
  if (
    !Number.isSafeInteger(parserVersion) ||
    parserVersion < 1 ||
    !paths.length ||
    paths.length > (projection ? 64 : 32) ||
    new Set(paths).size !== paths.length ||
    paths.some((path) => !safeReadTargetPath(path) || path.includes('\\') || path.length > 1000)
  )
    throw Error(stale);
  const root = workspaceKey(workspace);
  const manifest = hash([schema, root, paths, parserVersion, projection]);
  const files = new WorkspaceFiles(workspace, { canonicalRoot: true });
  const identities = new Set<string>();
  const versions = new Map<string, string>();
  let remaining = (projection ? 8 : 64) * 1024 * 1024;
  const guard = () => {
    signal?.throwIfAborted();
    if (
      !input.allowed() ||
      scope !== scopeOf(input) ||
      workspace !== input.workspace ||
      root !== workspaceKey(workspace)
    )
      throw Error(stale);
  };
  const read = (path: string) => {
    guard();
    const limit = Math.min(remaining, projection ? 2 * 1024 * 1024 : DELIVERY_DOCUMENT_LIMIT);
    const source = files.readVersionedSnapshot(path, limit);
    guard();
    if (source.path !== path || identities.has(source.identity)) throw Error(stale);
    identities.add(source.identity);
    versions.set(path, source.identity);
    remaining -= source.bytes.length;
    const version = hash([root, path, source.identity, source.hash, source.bytes.length]);
    return { source, version };
  };
  const matches = (path: string) => {
    try {
      const directory = lstatSync(workspace, { bigint: true });
      const file = lstatSync(files.target(path), { bigint: true });
      const current = versionedFileIdentity(String(directory.dev) + ':' + directory.ino, file);
      return file.isFile() && versions.get(path) === current;
    } catch {
      return false;
    }
  };
  return {
    scope,
    owner,
    sessionId,
    workspace,
    root,
    paths,
    projection,
    parserVersion,
    manifest,
    guard,
    read,
    matches,
  };
}

type Plan = ReturnType<typeof readPlan>;

function begin(db: DatabaseSync, plan: Plan, token: string) {
  if (db.isTransaction) throw Error('不能在现有事务中启动文件核验。');
  db.exec('BEGIN IMMEDIATE');
  try {
    const old = db
      .prepare('SELECT workspace_key,manifest FROM pi_review_batches WHERE scope=?')
      .get(plan.scope);
    if (old && old.workspace_key !== plan.root) throw Error(stale);
    if (old && old.manifest !== plan.manifest)
      db.prepare('DELETE FROM pi_review_batch_items WHERE scope=?').run(plan.scope);
    db.prepare(
      `INSERT INTO pi_review_batches(scope,owner,sid,workspace_key,manifest,total,token)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET
      manifest=excluded.manifest,total=excluded.total,token=excluded.token,digest=NULL`,
    ).run(plan.scope, plan.owner, plan.sessionId, plan.root, plan.manifest, plan.paths.length, token);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function proofs(db: DatabaseSync, plan: Plan) {
  const rows = db
    .prepare('SELECT item,version,proof FROM pi_review_batch_items WHERE scope=? ORDER BY item')
    .all(plan.scope);
  return { rows, digest: hash([plan.scope, plan.manifest, rows]) };
}

// At most one active pass per scope on this connection. A different process
// claiming a newer token fences late item commits and the aggregate below.
const active = new WeakMap<DatabaseSync, Set<string>>();

export async function verifyReviewBatch(
  db: DatabaseSync,
  input: ReviewBatchInput,
  signal: AbortSignal,
): Promise<ReviewBatchResult> {
  const plan = readPlan(input, signal);
  const { scope, paths, projection } = plan;
  const running = active.get(db) ?? new Set<string>();
  if (running.has(scope)) throw Error('本批文件正在核验。');
  active.set(db, running);
  running.add(scope);
  try {
    const token = randomUUID();
    begin(db, plan, token);
    const current = db.prepare('SELECT 1 FROM pi_review_batches WHERE scope=? AND token=?');
    const guard = () => {
      plan.guard();
      if (!current.get(scope, token)) throw Error(stale);
    };
    const lookup = db.prepare('SELECT version,proof FROM pi_review_batch_items WHERE scope=? AND item=?');
    const invalidate = db.prepare(`DELETE FROM pi_review_batch_items WHERE scope=? AND item=? AND
      EXISTS (SELECT 1 FROM pi_review_batches WHERE scope=? AND token=?)`);
    const save = db.prepare(`INSERT INTO pi_review_batch_items(scope,item,version,proof)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM pi_review_batches WHERE scope=? AND token=?)
      ON CONFLICT(scope,item) DO UPDATE SET version=excluded.version,proof=excluded.proof`);
    const projected: CheckpointItem[] = [];
    let reused = 0;
    for (const path of paths) {
      await setImmediate();
      guard();
      const item = hash(path);
      try {
        const { source, version } = plan.read(path);
        const prior = lookup.get(scope, item);
        if (prior && prior.version !== version) invalidate.run(scope, item, scope, token);
        let proof = hash([plan.manifest, version]);
        let cached = prior?.version === version && prior.proof === proof;
        if (projection) {
          // One file per checkpoint call. Only the content-derived facts are
          // reusable across projections. The aggregate always binds its exact list.
          const namespace = scope + ':' + hash([schema, plan.parserVersion, version]);
          const result = await ptcCheckpoint(
            db,
            plan.sessionId,
            plan.workspace,
            { ...projection, paths: [path] },
            signal,
            { namespace, source, guard },
          );
          guard();
          const outcome = result.items[0];
          if (
            !outcome?.ok ||
            outcome.sha256 !== source.hash ||
            outcome.path !== path ||
            ('value' in outcome && (outcome.missing?.length || outcome.truncated?.length))
          )
            throw Error(incomplete);
          projected.push(outcome);
          cached = outcome.cached;
          proof = hash([plan.manifest, version, { ...outcome, cached: undefined }]);
        }
        guard();
        if (prior?.version !== version || prior.proof !== proof) {
          if (!save.run(scope, item, version, proof, scope, token).changes) throw Error(stale);
        }
        if (cached) reused++;
      } catch (error) {
        invalidate.run(scope, item, scope, token);
        signal.throwIfAborted();
        throw Error(incomplete, { cause: error });
      }
    }
    // A file verified early in the batch may have changed while a later item
    // was being analysed. No old aggregate may become visible in that window.
    for (const path of paths) {
      guard();
      if (!plan.matches(path)) {
        invalidate.run(scope, hash(path), scope, token);
        throw Error(stale);
      }
    }
    const { rows, digest } = proofs(db, plan);
    if (
      rows.length !== paths.length ||
      !db
        .prepare('UPDATE pi_review_batches SET digest=? WHERE scope=? AND token=? AND digest IS NULL')
        .run(digest, scope, token).changes
    )
      throw Error(incomplete);
    return {
      digest,
      finished: rows.length,
      total: paths.length,
      reused,
      processed: rows.length - reused,
      ...(projection && { totals: checkpointTotals(projected) }),
    };
  } finally {
    running.delete(scope);
  }
}

/** No recovery or new decision here. Re-read the original objects before a verdict. */
export function reviewBatchCurrent(db: DatabaseSync, input: ReviewBatchInput, digest: string): boolean {
  try {
    const plan = readPlan(input);
    const current = db.prepare(`SELECT token FROM pi_review_batches
      WHERE scope=? AND workspace_key=? AND manifest=? AND digest=? AND total=?`);
    const read = () => current.get(plan.scope, plan.root, plan.manifest, digest, plan.paths.length)?.token;
    const token = read();
    if (!token) return false;
    const stored = proofs(db, plan);
    if (stored.digest !== digest || stored.rows.length !== plan.paths.length) return false;
    const versions = new Map(stored.rows.map((r) => [r.item, r.version]));
    for (const path of plan.paths) if (versions.get(hash(path)) !== plan.read(path).version) return false;
    plan.guard();
    return plan.paths.every((path) => plan.matches(path)) && token === read();
  } catch {
    return false;
  }
}
