import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { join, resolve } from 'node:path';
import { confirmedProjectHold, supportsIsolatedBuild } from '../tools/project-integration';
import { WorkspaceFiles, type FileEffectProof } from '../tools/files';
import { currentTransfer, previousAvailable } from './project-transfer';
import type { PiCatalog, StoredSession } from './catalog';
import {
  effectDigest,
  effectSpec,
  fileEffectTarget,
  type EffectReceipt,
  type EffectReply,
  type EffectSpec,
  type ToolAuthority,
} from './tool-effect-contract';
import type { Pending, ShellJob } from './shared';

export function installToolEffects(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_tool_effects(
      operation_id TEXT PRIMARY KEY, sid TEXT NOT NULL, intent TEXT NOT NULL, ordinal INTEGER NOT NULL, step INTEGER NOT NULL,
      authority TEXT NOT NULL, origin TEXT NOT NULL, tool TEXT NOT NULL, target TEXT NOT NULL, signature TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','running','launched','job_error','unknown','done','declined','verified')),
      approval TEXT UNIQUE, expected TEXT, proof TEXT, after_version TEXT, receipt TEXT,
      reported TEXT, integrated INTEGER NOT NULL DEFAULT 0, issued INTEGER NOT NULL,
      UNIQUE(sid,intent,ordinal)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_effects_by_intent ON pi_tool_effects(sid,intent,signature,ordinal);
    CREATE INDEX IF NOT EXISTS pi_effects_pending ON pi_tool_effects(sid,state);
    CREATE TABLE IF NOT EXISTS pi_tool_attempts(
      sid TEXT NOT NULL, intent TEXT NOT NULL, call_id TEXT NOT NULL, operation_id TEXT NOT NULL,
      PRIMARY KEY(sid,intent,call_id)
    ) STRICT;
  `);
}

export type EffectScope = {
  previousProject?: true;
  sid: string;
  workspace: string;
  intent: string;
  authority: string;
  isolatedProject?: boolean;
  personal?: boolean;
  current: () => boolean;
};

export function toolAuthorityDigest(s: StoredSession, grant?: ToolAuthority, original?: BigIntStats) {
  const stat = lstatSync(s.workspace, { bigint: true });
  if (
    !stat.isDirectory() ||
    realpathSync.native(s.workspace) !== s.workspace ||
    (original &&
      (original.dev !== stat.dev || original.ino !== stat.ino || original.birthtimeNs !== stat.birthtimeNs))
  )
    throw Error('项目目录身份已变化。');
  return effectDigest([
    s.id,
    s.piSessionId,
    s.workspace,
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
    s.permission,
    s.effectEpoch,
    s.takeover,
    s.parentId,
    s.taskId,
    s.agentMode,
    s.workMode,
    s.disabledTools,
    grant,
  ]);
}

// Retained files have a distinct authority and target even if their relative
// names (and bytes) happen to be identical in both projects.
export function previousFileScope(s: StoredSession, primaryAuthority: string) {
  const transfer = currentTransfer(s);
  if (!transfer || !previousAvailable(transfer)) return;
  return { previousProject: true as const, workspace: transfer.previous.path,
    authority: effectDigest([primaryAuthority, 'previous', transfer]) };
}

type Row = {
  operation_id: string;
  sid: string;
  intent: string;
  ordinal: number;
  authority: string;
  origin: string;
  tool: string;
  target: string;
  signature: string;
  approval: string | null;
  state: 'prepared' | 'running' | 'launched' | 'job_error' | 'unknown' | 'done' | 'declined' | 'verified';
  expected: string | null;
  proof: string | null;
  after_version: string | null;
  receipt: string | null;
  reported: string | null;
};

type Decision = EffectReply | { kind: 'observe'; row: Row };
const unresolved = (): EffectReply => ({
  kind: 'blocked',
  status: 'unknown',
  error: '上次操作缺少可验证的回执，请先核实实际结果。不得更换调用编号或工具重复执行。',
});
const conflict = (): EffectReply => ({
  kind: 'blocked',
  status: 'conflict',
  error: '同一操作的目标、参数或授权已变化，请先核实原操作。',
});
const isFile = (tool: string) => tool === 'write' || tool === 'edit';
const isShell = (tool: string) => ['run_shell', 'run_tests', 'start_job'].includes(tool);
const hex = /^[a-f0-9]{64}$/;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function approvedFile(workspace: string, proof: FileEffectProof) {
  return effectDigest([resolve(workspace, proof.path), proof.beforeHash, proof.afterHash]);
}

// One host owns all logical actions. The original approval remains mandatory.
// A worker call ID identifies one attempt only and cannot make a retry a new action.
export class ToolEffects {
  constructor(private catalog: PiCatalog) {}

  private get db() {
    return this.catalog.db;
  }

  private atomic<T>(fn: () => T): T {
    return this.db.isTransaction ? fn() : this.catalog.atomic(fn);
  }

  private row(sid: string, operationId: string) {
    return this.db
      .prepare('SELECT * FROM pi_tool_effects WHERE sid=? AND operation_id=?')
      .get(sid, operationId) as unknown as Row | undefined;
  }

  // A worker can only execute after a positive host response. A reservation
  // without dispatch is not a grant, including after a crash.
  interrupt(sid?: string) {
    if (sid === undefined)
      this.db.exec("UPDATE pi_tool_effects SET state='unknown' WHERE state IN ('launched','job_error')");
    this.db
      .prepare(
        `UPDATE pi_tool_effects SET state=CASE state WHEN 'running' THEN 'unknown' ELSE 'declined' END
      WHERE state IN ('running','prepared') AND (? IS NULL OR sid=?)`,
      )
      .run(sid ?? null, sid ?? null);
  }

  // A cancellation belongs to the original user intent, not a model call ID.
  // Check at both reservation and admission: parallel proposals can already
  // have been reserved when the user declines the first one.
  private cancelled(scope: EffectScope, tool: string, target: string) {
    if (!scope.personal || !(isFile(tool) || tool === 'mcp_call' || isShell(tool))) return false;
    return !!this.db.prepare(`SELECT 1 FROM pi_tool_effects e JOIN decisions d ON d.id=e.approval AND d.sid=e.sid
      WHERE e.sid=? AND e.intent=? AND e.state='declined' AND d.actor='user' AND d.approved=0 AND
        (e.target=? OR (e.tool='mcp_call' AND ?='mcp_call') OR ?=1) LIMIT 1`)
      .get(scope.sid, scope.intent, target, tool, Number(isShell(tool)));
  }

  reserve(scope: EffectScope, spec: EffectSpec, opaque = false): EffectReply {
    const { sid, intent, authority } = scope;
    const { tool, callId, signature, target } = spec;
    if (!callId || callId.length > 512 || !hex.test(signature) || !hex.test(target)) return conflict();
    const decision = this.atomic<Decision>(() => {
      if (this.cancelled(scope, tool, target))
        return { kind: 'blocked', status: 'rejected', error: '本人已取消本轮操作，请保留原件，不要重试或改用其他工具。' };
      const prior = this.db
        .prepare(
          `SELECT e.* FROM pi_tool_attempts a
        JOIN pi_tool_effects e ON e.operation_id=a.operation_id AND e.sid=a.sid
        WHERE a.sid=? AND a.intent=? AND a.call_id=?`,
        )
        .get(sid, intent, callId) as unknown as Row | undefined;
      if (prior && (prior.tool !== tool || prior.target !== target || prior.signature !== signature))
        return conflict();
      // A verified file publication changes the inputs of later Shell/test
      // steps. A new model round or call ID alone does not advance the step.
      const step = isShell(tool)
        ? Number(
            this.db
              .prepare(
                `SELECT MAX(ordinal) AS n FROM pi_tool_effects
        WHERE sid=? AND intent=? AND state='done' AND (tool IN ('write','edit') OR integrated=1)`,
              )
              .get(sid, intent)?.n ?? 0,
          )
        : 0;
      const same =
        prior ??
        (this.db
          .prepare(
            `SELECT * FROM pi_tool_effects
        WHERE sid=? AND intent=? AND signature=? AND step=? AND state<>'declined' ORDER BY ordinal DESC LIMIT 1`,
          )
          .get(sid, intent, signature, step) as unknown as Row | undefined);
      const pending = this.db
        .prepare(
          `SELECT * FROM pi_tool_effects
        WHERE sid=? AND state IN ('running','unknown','launched','job_error')`,
        )
        .all(sid) as unknown as Row[];
      // Pending writes survive scope changes. A different call ID, turn,
      // timeout or Shell transport supplies no evidence of a distinct effect.
      const blocker = pending.find(
        (row) =>
          row.signature === signature ||
          (row.target === target && (row.state !== 'launched' || row.tool !== tool)) ||
          (tool === 'mcp_call' && row.tool === 'mcp_call'),
      );
      const previous = blocker ?? same;
      if (previous) {
        if (previous.state === 'job_error')
          this.db
            .prepare("UPDATE pi_tool_effects SET state='unknown' WHERE operation_id=? AND state='job_error'")
            .run(previous.operation_id);
        if (previous.authority !== authority) return conflict();
        if (previous.signature !== signature || previous.target !== target)
          return previous.intent === intent ? conflict() : unresolved();
        if (!prior) this.attempt(scope, callId, previous.operation_id);
        if (previous.state === 'unknown' || previous.state === 'done')
          return { kind: 'observe', row: previous };
        if (previous.state === 'declined' || previous.state === 'verified') return conflict();
        return unresolved();
      }
      if (tool === 'mcp_call' && this.db.prepare('SELECT 1 FROM external_calls WHERE sid=?').get(sid))
        return unresolved();
      const next = this.db
        .prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM pi_tool_effects WHERE sid=? AND intent=?')
        .get(sid, intent)!;
      const operationId = effectDigest([sid, intent, step, next.n]);
      this.db
        .prepare(
          `INSERT INTO pi_tool_effects
        (operation_id,sid,intent,ordinal,step,authority,origin,tool,target,signature,state,issued)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          operationId,
          sid,
          intent,
          next.n,
          step,
          authority,
          callId,
          tool,
          target,
          signature,
          opaque ? 'running' : 'prepared',
          Date.now(),
        );
      this.attempt(scope, callId, operationId);
      return { kind: 'reserved', operationId };
    });
    return decision.kind === 'observe' ? this.observe(scope, decision.row) : decision;
  }

  private attempt(scope: EffectScope, callId: string, operationId: string) {
    this.db
      .prepare('INSERT INTO pi_tool_attempts VALUES(?,?,?,?)')
      .run(scope.sid, scope.intent, callId, operationId);
  }

  // Never transfer an approval, a staged proof, a running command or a receipt.
  refreshPrepared(binding: { scope: EffectScope; operationId: string; callId: string; tool: string; target: string }, authority: string) {
    const { scope, operationId, callId, tool, target } = binding;
    return this.db.prepare(`UPDATE pi_tool_effects SET authority=?
      WHERE sid=? AND operation_id=? AND origin=? AND tool=? AND target=? AND intent=? AND authority=?
        AND state='prepared' AND approval IS NULL AND proof IS NULL AND receipt IS NULL`)
      .run(authority, scope.sid, operationId, callId, tool, target, scope.intent, scope.authority).changes === 1;
  }

  // Called inside the existing decision transaction before the worker gets
  // permission. File publication has a second barrier for the staged object.
  approve(scope: EffectScope, operationId: string, request: Pending) {
    const original = scope.personal && this.row(scope.sid, operationId);
    if (original && this.cancelled(scope, original.tool, original.target))
      throw Error('本人已取消这次操作，其他提案也已失效。');
    if (scope.personal && request.tool === 'mcp_call') {
      const separator = request.target?.indexOf('/') ?? -1;
      const server = request.target?.slice(0, separator);
      const tool = request.target?.slice(separator + 1);
      if (request.risk !== 'external' || separator < 1 || !tool || !request.callId)
        throw Error('外部操作的目标不完整。');
      // The preview and the worker's original reservation must describe the
      // same arguments. Store no message text or recipient in the effect ledger.
      const spec = effectSpec(request.tool, request.callId, { server, tool, arguments: JSON.parse(request.detail) });
      if (!original || original.signature !== spec.signature || original.target !== spec.target)
        throw Error('外部操作的目标或内容已变化，请重新确认。');
    }
    const expected =
      request.tool &&
      isFile(request.tool) &&
      typeof request.after === 'string' &&
      typeof request.before === 'string' &&
      request.target
        ? effectDigest([
            request.target,
            request.tool === 'write' ? null : sha256(request.before),
            sha256(request.after),
          ])
        : null;
    if (
      !request.callId ||
      !request.tool ||
      request.kind !== 'approval' ||
      !this.db
        .prepare(
          `UPDATE pi_tool_effects SET approval=?, expected=?, state=?
          WHERE sid=? AND operation_id=? AND state IN ('prepared','running') AND tool=? AND approval IS NULL
          AND intent=? AND authority=? AND origin=?`,
        )
        .run(
          request.id,
          expected,
          isFile(request.tool) ? 'prepared' : 'running',
          scope.sid,
          operationId,
          request.tool,
          scope.intent,
          scope.authority,
          request.callId,
        ).changes
    )
      throw Error('原操作或审批已失效。');
  }

  reject(scope: EffectScope, operationId: string, request: Pending) {
    if (!request.callId || !request.tool) return;
    this.db
      .prepare(
        `UPDATE pi_tool_effects SET state='declined',approval=?
      WHERE sid=? AND operation_id=? AND origin=? AND tool=? AND approval IS NULL
      AND state IN ('prepared','running')`,
      )
      .run(request.id, scope.sid, operationId, request.callId, request.tool);
  }

  staged(scope: EffectScope, operationId: string, proof: FileEffectProof): EffectReply {
    const row = this.row(scope.sid, operationId);
    if (
      !row ||
      !isFile(row.tool) ||
      !row.approval ||
      row.authority !== scope.authority ||
      row.intent !== scope.intent ||
      row.state !== 'prepared' ||
      row.target !== fileEffectTarget(proof.path, scope.previousProject) ||
      !hex.test(proof.afterHash) ||
      approvedFile(scope.workspace, proof) !== row.expected ||
      (row.tool === 'write' ? proof.beforeIdentity !== null : !proof.beforeIdentity) ||
      (row.tool === 'write' ? proof.beforeHash !== null : !hex.test(proof.beforeHash ?? ''))
    )
      return conflict();
    const updated = this.db
      .prepare(
        `UPDATE pi_tool_effects SET proof=?,state='running'
      WHERE operation_id=? AND state='prepared' AND approval=? AND authority=? AND expected=?`,
      )
      .run(JSON.stringify(proof), operationId, row.approval, scope.authority, row.expected);
    return updated.changes ? { kind: 'recorded' } : conflict();
  }

  private observe(scope: Pick<EffectScope, 'workspace' | 'current' | 'previousProject'>, row: Row): EffectReply {
    const { workspace } = scope;
    if (row.state === 'done' && row.reported === 'conflict')
      return {
        kind: 'blocked',
        status: 'conflict',
        error: '该操作的候选已保留，未写入原项目。请核对现有候选，勿再次执行。',
      };
    if (!isFile(row.tool))
      return row.state === 'done' && row.receipt
        ? { kind: 'observed', operationId: row.operation_id }
        : unresolved();
    if (this.db.isTransaction || !row.proof || !scope.current()) return unresolved();
    try {
      const proof = JSON.parse(row.proof) as FileEffectProof;
      if (
        approvedFile(workspace, proof) !== row.expected ||
        row.target !== fileEffectTarget(proof.path, scope.previousProject)
      )
        return unresolved();
      const version = new WorkspaceFiles(workspace, { canonicalRoot: true }).verifyEffect(proof);
      if (!version || (row.after_version && version !== row.after_version) || !scope.current())
        return unresolved();
      // No SQLite write lock is held across filesystem reads. The conditional
      // commit binds the verified bytes to the original authority and proof.
      if (row.state !== 'done') {
        const saved = this.db
          .prepare(
            `UPDATE pi_tool_effects SET state='done',after_version=?,receipt=?
          WHERE operation_id=? AND sid=? AND authority=? AND state=? AND proof=? AND expected=?
          AND (after_version IS NULL OR after_version=?)`,
          )
          .run(
            version,
            effectDigest([version, proof.afterHash]),
            row.operation_id,
            row.sid,
            row.authority,
            row.state,
            row.proof,
            row.expected,
            version,
          );
        if (!saved.changes) return unresolved();
      }
      return { kind: 'observed', operationId: row.operation_id, file: proof.path, hash: proof.afterHash };
    } catch {
      return unresolved();
    }
  }

  recoverableSessions() {
    return this.db
      .prepare(
        `SELECT DISTINCT sid FROM pi_tool_effects
      WHERE state='unknown' AND proof IS NOT NULL`,
      )
      .all()
      .map((row) => String(row.sid));
  }

  // Never call this from a view. The caller must have rechecked the live
  // directory and authority before any target can be read.
  reconcile(s: StoredSession, getGrant: () => ToolAuthority | undefined | false) {
    const binding = () => {
      const grant = getGrant();
      if (
        grant === false ||
        (s.taskId && !grant) ||
        s.archived ||
        s.takeover ||
        this.catalog.sessions.get(s.id) !== s
      )
        return;
      return toolAuthorityDigest(s, grant);
    };
    const authority = binding();
    if (!authority) return;
    const pending = this.db.prepare(`SELECT * FROM pi_tool_effects
      WHERE sid=? AND state='unknown' AND authority=? AND proof IS NOT NULL`);
    const previous = previousFileScope(s, authority);
    for (const scope of [{ workspace: s.workspace, authority, previousProject: undefined }, ...(previous ? [previous] : [])]) {
      const current = () => binding() === authority &&
        (!scope.previousProject || previousFileScope(s, authority)?.authority === scope.authority);
      for (const row of pending.all(s.id, scope.authority) as unknown as Row[])
        if (!s.disabledTools?.includes(row.tool)) this.observe({ ...scope, current }, row);
    }
  }

  finish(scope: EffectScope, receipt: EffectReceipt, current = true): EffectReply {
    const held =
      current &&
      receipt.status === 'conflict' &&
      !!scope.isolatedProject &&
      (receipt.tool === 'run_shell' || receipt.tool === 'run_tests') &&
      receipt.projectHold &&
      !this.db.isTransaction &&
      confirmedProjectHold(
        {
          recoveryRoot: join(realpathSync.native(this.catalog.root), 'project-recovery', scope.sid),
          effectOperation: receipt.operationId,
        },
        scope.workspace,
        receipt.projectHold,
      ) &&
      scope.current();
    const decision = this.atomic<Decision>(() => {
      const row = this.row(scope.sid, receipt.operationId);
      if (
        !row ||
        row.tool !== receipt.tool ||
        row.intent !== scope.intent ||
        row.authority !== scope.authority ||
        !hex.test(receipt.digest) ||
        row.origin !== receipt.callId
      )
        return conflict();
      if (row.state === 'declined' && receipt.status !== 'ok') return { kind: 'recorded' };
      if (row.state === 'done') return current ? { kind: 'observe', row } : conflict();
      if (row.state !== 'prepared' && row.state !== 'running') return unresolved();
      // A trusted isolated project receipt can establish the absence of any
      // published changes. A command's name or nonzero exit cannot.
      const denied =
        row.state === 'prepared' ||
        (isFile(row.tool) && receipt.notApplied === true) ||
        (scope.isolatedProject && isShell(row.tool) && receipt.isolatedUnpublished === true);
      if (current && isFile(row.tool) && !denied) return { kind: 'observe', row };
      const state = denied
        ? 'declined'
        : current && !isFile(row.tool) && (receipt.status === 'ok' || held)
          ? 'done'
          : 'unknown';
      // A real build exit is evidence of quiescence, not of an absent
      // side effect. Keep the UNKNOWN replay barrier and user verification.
      const failedBuild =
        current &&
        !scope.isolatedProject &&
        row.tool === 'run_shell' &&
        row.approval &&
        receipt.status === 'error' &&
        receipt.finishedBuild &&
        supportsIsolatedBuild(receipt.finishedBuild) &&
        row.target === effectDigest(['shell', '.', receipt.finishedBuild]);
      this.db
        .prepare(
          'UPDATE pi_tool_effects SET state=?,receipt=?,reported=?,integrated=? WHERE operation_id=? AND state=?',
        )
        .run(
          state,
          receipt.digest,
          failedBuild ? 'build_error' : receipt.status,
          Number(!!scope.isolatedProject && !!receipt.integrated),
          receipt.operationId,
          row.state,
        );
      if (state !== 'unknown' && row.tool === 'mcp_call' && row.approval)
        this.db
          .prepare('DELETE FROM external_calls WHERE sid=? AND id=? AND call_id=?')
          .run(scope.sid, row.approval, receipt.callId);
      // Preserve an observed process failure for the transcript. Its business
      // effect is still unknown, so the separate verification card remains.
      if (isShell(row.tool) && ['error', 'conflict'].includes(receipt.status)) return { kind: 'recorded' };
      if (denied && receipt.status === 'ok') return conflict();
      return state === 'unknown' ? unresolved() : { kind: 'recorded' };
    });
    if (decision.kind !== 'observe') return decision;
    const observation = this.observe(scope, decision.row);
    if (observation.kind === 'observed') return receipt.status === 'ok' ? { kind: 'recorded' } : observation;
    this.db
      .prepare(
        `UPDATE pi_tool_effects SET state='unknown',reported=?
      WHERE sid=? AND operation_id=? AND state='running' AND authority=?`,
      )
      .run(receipt.status, scope.sid, receipt.operationId, scope.authority);
    return observation;
  }

  // A job ID proves that the background command was launched, not how it
  // finished. A crashed host loses its live job monitor and must not relaunch.
  launch(scope: EffectScope, operationId: string, jobId: string) {
    const receipt = effectDigest(['job', jobId]);
    const result = this.db
      .prepare(
        `UPDATE pi_tool_effects SET state='launched',receipt=?
      WHERE sid=? AND operation_id=? AND tool='start_job' AND state='running' AND authority=? AND approval IS NOT NULL`,
      )
      .run(receipt, scope.sid, operationId, scope.authority);
    if (!result.changes) throw Error('后台命令启动凭证未获确认。');
  }

  jobEnded(scope: EffectScope, operationId: string, info: ShellJob) {
    const safe =
      scope.isolatedProject &&
      info.projectChange?.status === 'retained' &&
      info.projectChange.totalChanges === 0;
    // Failed ordinary jobs already have a visible live result. Keep their
    // replay barrier and surface verification on a retry or cold start.
    let current = false;
    try {
      current = scope.current();
    } catch {
      /* A revoked scope cannot publish a success receipt. */
    }
    const state = !current
      ? 'unknown'
      : info.status === 'completed'
        ? 'done'
        : safe
          ? 'declined'
          : this.catalog.sessions.get(scope.sid)?.taskId
            ? 'unknown'
            : 'job_error';
    this.db
      .prepare(
        `UPDATE pi_tool_effects SET state=?,receipt=?,reported=?,integrated=?
      WHERE sid=? AND operation_id=? AND authority=? AND state='launched' AND receipt=?`,
      )
      .run(
        state,
        effectDigest(info),
        info.status,
        Number(info.projectChange?.status === 'integrated'),
        scope.sid,
        operationId,
        scope.authority,
        effectDigest(['job', info.jobId]),
      );
  }

  /** Only ProjectFollowup may check or repair its separately authorized clean
   * source while a completed build is unresolved. This never releases the
   * operation, starts an unconfirmed command, or grants review authority. */
  completedBuild(s: StoredSession, id: string) {
    const row = this.row(s.id, id);
    if (
      s.taskId ||
      s.kind !== 'chat' ||
      s.parentId ||
      s.archived ||
      s.status !== 'idle' ||
      this.catalog.sessions.get(s.id) !== s ||
      row?.state !== 'unknown' ||
      row.tool !== 'run_shell' ||
      row.reported !== 'build_error' ||
      !row.receipt ||
      !row.approval
    )
      return false;
    try {
      return row.authority === toolAuthorityDigest(s);
    } catch {
      return false;
    }
  }

  /** Mark only the failed build whose pre-edit snapshot and exact replacement
   * have been verified by ProjectFollowup's isolated, authorized runner. An
   * old attempt stays blocked. A later explicit user instruction is distinct. */
  verifiedBuild(s: StoredSession, approvalId: string, callId: string, version: string, retainedId: string) {
    if (!hex.test(version) || !retainedId) return false;
    const match = this.db
      .prepare(
        `SELECT operation_id FROM pi_tool_effects
      WHERE sid=? AND approval=? AND origin=? AND state='unknown' AND reported='build_error'`,
      )
      .get(s.id, approvalId, callId);
    if (!match || !this.completedBuild(s, String(match.operation_id))) return false;
    const proof = effectDigest(['project_verification', approvalId, callId, version, retainedId]);
    return (
      this.db
        .prepare(
          `UPDATE pi_tool_effects SET state='verified',after_version=?,proof=?
      WHERE sid=? AND operation_id=? AND approval=? AND origin=? AND state='unknown' AND reported='build_error'`,
        )
        .run(version, proof, s.id, match.operation_id, approvalId, callId).changes === 1
    );
  }

  requiresInterruption(sid: string) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM external_calls WHERE sid=?
      UNION ALL SELECT 1 FROM pi_tool_effects WHERE sid=? AND state='unknown'
      AND (reported IS NULL OR reported NOT IN ('error','conflict','build_error') OR tool NOT IN ('run_shell','run_tests','start_job')) LIMIT 1`,
      )
      .get(sid, sid);
  }

  pending(sid: string) {
    return this.db
      .prepare(
        `SELECT operation_id, tool, issued FROM pi_tool_effects e
      WHERE sid=? AND state='unknown' AND NOT EXISTS(SELECT 1 FROM external_calls c WHERE c.id=e.approval)`,
      )
      .all(sid)
      .map((row) => ({ id: String(row.operation_id), target: String(row.tool), at: Number(row.issued) }));
  }

  verified(sid: string, id: string) {
    return this.db
      .prepare(
        `UPDATE pi_tool_effects SET state='verified'
      WHERE sid=? AND (operation_id=? OR approval=?) AND state='unknown'`,
      )
      .run(sid, id, id).changes;
  }

  forget(sid: string) {
    this.db.prepare('DELETE FROM pi_tool_attempts WHERE sid=?').run(sid);
    this.db.prepare('DELETE FROM pi_tool_effects WHERE sid=?').run(sid);
  }
}
