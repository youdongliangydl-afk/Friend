import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { versionedFileIdentity, WorkspaceFiles, type FileEffectProof } from '../tools/files';
import {
  DELIVERY_DOCUMENT_LIMIT,
  deliveryReceiptComplete,
  isArchivedDeliveryVersion,
} from './delivery-document';
import {
  integratedArchiveVersion,
  readArchivedDelivery,
  type DeliveryVersionFile,
} from './delivery-evidence';
import { safeReadTargetPath, type Message, type Task } from './shared';
import { effectDigest } from './tool-effect-contract';
import { parseVerification } from './verification-receipt';

interface ReviewInput {
  workspace: string;
  sessionId: string;
  runId: string;
  taskId?: string;
  db?: DatabaseSync;
  /** Host-computed ToolEffects authority for this Work session, execution and grant. */
  authority?: string;
  /** The active Work branch, restricted to this run by Manager. */
  messages: Message[];
  files: Task['files'];
  /** Manager checks live owner, grant, task and run. Reading never issues new authority. */
  authorized?: () => boolean;
}

type FileRecord = Task['files'][number];
interface Target {
  file: FileRecord;
  source: Message;
  index: number;
  archived: boolean;
}
interface Evidence {
  hash: string;
  identityHash: string;
  staged?: FileEffectProof;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const key = (path: string) => path.normalize('NFC');
const exactPath = (path: string) =>
  safeReadTargetPath(path) && !path.includes('\\') && !path.split('/').some((part) => !part || part === '.');
const successful = (m: Message) =>
  m.role === 'tool' &&
  m.entryId === m.id &&
  !!m.callId &&
  !m.error &&
  !m.emptyFailure &&
  !m.running &&
  !m.priorWorkspace &&
  !m.truncated &&
  m.outcome === 'ok';

// A session can contain older runs and multiple edits to one file. The committed branch,
// not a timestamp or the order of the index, selects the last write for each current path.
function targets({ sessionId, runId, files, messages }: ReviewInput) {
  const positions = new Map<string, number>();
  for (const [i, m] of messages.entries()) {
    if (!m.id || positions.has(m.id)) return;
    positions.set(m.id, i);
  }
  const latest = new Map<string, Target>();
  for (const file of files) {
    if (file.sessionId !== sessionId || file.runId !== runId) continue;
    if (!exactPath(file.path) || !file.version) return;
    const archived = isArchivedDeliveryVersion(file.version);
    const index = positions.get(archived ? (file.projectWrite ?? '') : file.version);
    if (index === undefined) return;
    const prior = latest.get(key(file.path));
    if (prior && (prior.index === index || prior.file.path !== file.path)) return;
    if (!prior || prior.index < index)
      latest.set(key(file.path), { file, source: messages[index], index, archived });
  }
  if (!latest.size || latest.size > 32) return;
  return [...latest.values()].sort((a, b) => (a.file.path < b.file.path ? -1 : 1));
}

function fileEvidence(input: ReviewInput, { file, source }: Target): Evidence | undefined {
  if (
    !deliveryReceiptComplete(source) ||
    file.path !== source.file ||
    file.at !== source.at ||
    file.projectWrite !== undefined ||
    !sha(source.hash) ||
    digest(source.after!) !== source.hash
  )
    return;
  const hash = source.hash;
  if (!input.db) return sha(source.afterIdentity) ? { hash, identityHash: source.afterIdentity } : undefined;

  // Reuse the host's actual publication receipt. Never adopt a new snapshot simply
  // because the current path contains the same bytes as the original proposal.
  const rows = input.db
    .prepare(
      `SELECT after_version,proof,receipt,expected FROM pi_tool_effects
    WHERE sid=? AND origin=? AND tool=? AND target=? AND state='done' AND approval IS NOT NULL
      AND (? IS NULL OR authority=?) AND after_version IS NOT NULL AND proof IS NOT NULL AND receipt IS NOT NULL`,
    )
    .all(
      input.sessionId,
      source.callId!,
      source.tool!,
      effectDigest(['file', file.path]),
      input.authority ?? null,
      input.authority ?? null,
    );
  const matching = rows.filter(
    (row) =>
      typeof row.after_version === 'string' &&
      (source.afterIdentity === undefined || digest(row.after_version) === source.afterIdentity) &&
      effectDigest([row.after_version, hash]) === row.receipt,
  );
  if (matching.length !== 1) return;
  const row = matching[0];
  const staged = JSON.parse(String(row.proof)) as FileEffectProof;
  if (
    staged.path !== file.path ||
    staged.afterHash !== hash ||
    staged.beforeHash !== source.beforeHash ||
    row.expected !== effectDigest([resolve(input.workspace, file.path), staged.beforeHash, hash])
  )
    return;
  return { hash, identityHash: digest(String(row.after_version)), staged };
}

function terminalEvidence(input: ReviewInput, { file, source }: Target): Evidence | undefined {
  const change = source.projectChange;
  if (
    source.tool !== 'run_shell' ||
    source.exitCode !== 0 ||
    change?.status !== 'integrated' ||
    !sha(change.integratedVersion) ||
    change.beforeVersion === change.integratedVersion ||
    change.totalChanges !== change.changes.length
  )
    return;
  if (
    input.authority &&
    !input.db
      ?.prepare(
        `SELECT 1 FROM pi_tool_effects
    WHERE sid=? AND origin=? AND tool='run_shell' AND authority=? AND approval IS NOT NULL
      AND state='done' AND reported='ok' AND integrated=1`,
      )
      .get(input.sessionId, source.callId!, input.authority)
  )
    return;
  const entries = change.changes.filter((item) => item.path === file.path);
  const [record] = entries;
  if (
    entries.length !== 1 ||
    !sha(record.after) ||
    !sha(record.afterIdentity) ||
    record.before === record.after
  )
    return;
  return { hash: record.after, identityHash: record.afterIdentity };
}

function currentEvidence(input: ReviewInput, target: Target) {
  const { file, source, index, archived } = target;
  if (file.snapshotAvailable !== true || !successful(source)) return;
  const evidence = archived ? terminalEvidence(input, target) : fileEvidence(input, target);
  if (!evidence) return;
  const extension = extname(file.path).slice(1).toLowerCase();
  const binary = extension === 'pdf' || extension === 'xlsx';
  let verified = !binary;
  for (let i = index + 1; i < input.messages.length; i++) {
    const m = input.messages[i];
    if (m.role !== 'tool') continue;
    if (m.applied && m.file && key(m.file) === key(file.path)) return;
    if (
      m.projectChange?.status === 'integrated' &&
      m.projectChange.changes.some((c) => key(c.path) === key(file.path) && c.before !== c.after)
    )
      return;
    if (m.tool !== 'verify_deliverable') continue;
    const check = parseVerification(m);
    if (key(m.file ?? m.targetPath ?? check?.path ?? '') !== key(file.path)) continue;
    verified =
      successful(m) &&
      !!check?.verified &&
      key(check.path) === key(file.path) &&
      check.sha256 === evidence.hash &&
      (!binary || check.format === extension);
  }
  return verified ? evidence : undefined;
}

// Include directory generations at checkpoint time, after all outputs have been created.
// Rename-away-and-back must invalidate an old claim, even if the same object comes back.
function generation(workspace: string, paths: string[]) {
  const directories = new Map<string, string>();
  function directory(path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory()) throw Error('交付目录已变化。');
    directories.set(path, [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(':'));
    return stat;
  }
  const root = directory(workspace);
  const files = paths.map((path) => {
    let current = workspace;
    for (const part of path.split('/').slice(0, -1)) {
      current = join(current, part);
      if (!directories.has(current)) directory(current);
    }
    const stat = lstatSync(join(workspace, path), { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > DELIVERY_DOCUMENT_LIMIT)
      throw Error('交付文件已变化。');
    return {
      path,
      size: Number(stat.size),
      identity: versionedFileIdentity(root.dev + ':' + root.ino, stat),
    };
  });
  return { files, stamp: digest(JSON.stringify([[...directories], files])) };
}

/** Exact, read-only version pin for an already authorized ordinary review. It never
 * establishes content acceptance. Manager still performs inspect and the verdict checks. */
export function captureReviewVersion(input: ReviewInput): { digest: string; count: number } | undefined {
  try {
    const { workspace, sessionId, runId, taskId, db } = input;
    const allowed = () => !input.authorized || input.authorized() === true;
    if (
      !sessionId ||
      !runId ||
      !isAbsolute(workspace) ||
      !allowed() ||
      (input.authority !== undefined && (!sha(input.authority) || !db))
    )
      return;
    const selected = targets(input);
    if (!selected || (selected.some((target) => target.archived) && (!taskId || !db))) return;
    if (
      db &&
      taskId &&
      !db
        .prepare(
          `SELECT 1 FROM sessions WHERE id=? AND data ->> '$.taskId' = ?
      AND data ->> '$.workspace' = ? AND data ->> '$.archived' = 0`,
        )
        .get(sessionId, taskId, workspace)
    )
      return;
    const proofs = selected.map((target) => currentEvidence(input, target));
    if (proofs.some((proof) => !proof) || !allowed() || realpathSync.native(workspace) !== workspace) return;
    const paths = selected.map((target) => target.file.path);
    const before = generation(workspace, paths);
    if (before.files.reduce((total, file) => total + file.size, 0) > 64 * 1024 * 1024) return;
    // Check the whole selection and the issuing archive before opening any file body.
    const archived: DeliveryVersionFile[] = [];
    for (const [index, file] of before.files.entries()) {
      const proof = proofs[index]!;
      if (digest(file.identity) !== proof.identityHash) return;
      if (selected[index].archived) archived.push({ ...file, sha256: proof.hash });
    }
    for (const { file } of selected.filter((target) => target.archived)) {
      if (
        integratedArchiveVersion({ taskId: taskId!, sessionId, runId }, workspace, archived, file.path) !==
        file.version
      )
        return;
    }
    const reader = new WorkspaceFiles(workspace, { canonicalRoot: true });
    const bindings = [];
    let remaining = 64 * 1024 * 1024;
    for (const [index, target] of selected.entries()) {
      const { file, source } = target;
      const proof = proofs[index]!;
      if (!allowed()) return;
      const copy = target.archived && db ? readArchivedDelivery(db, sessionId, file.version!) : undefined;
      if (target.archived && (!copy || copy.path !== file.path || copy.sha256 !== proof.hash || !allowed()))
        return;
      const actual = reader.readVersionedSnapshot(
        file.path,
        Math.min(DELIVERY_DOCUMENT_LIMIT, remaining),
        proof,
      );
      if (
        actual.hash !== proof.hash ||
        actual.path !== file.path ||
        digest(actual.identity) !== proof.identityHash ||
        (copy && !actual.bytes.equals(copy.bytes))
      )
        return;
      remaining -= actual.bytes.length;
      bindings.push([
        file.path,
        file.version,
        source.id,
        source.callId,
        actual.hash,
        actual.bytes.length,
        proof.identityHash,
      ]);
    }
    if (!allowed() || generation(workspace, paths).stamp !== before.stamp || !allowed()) return;
    return {
      digest: digest(JSON.stringify([taskId, sessionId, runId, input.authority, before.stamp, bindings])),
      count: selected.length,
    };
  } catch {
    // A missing receipt, unreadable file, stale directory or damaged archive cannot confer eligibility.
    return;
  }
}
