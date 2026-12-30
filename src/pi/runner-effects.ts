import { relative } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { managementTools } from './management-tools';
import { macTools } from './doro-mac-tools';
import type { BigIntStats } from 'node:fs';
import type { PiHost } from './host';
import { active, type StoredSession } from './catalog';
import type { Pending } from './shared';
import { ToolFailure } from './tool-execution';
import { previousFileScope, toolAuthorityDigest, type EffectScope } from './tool-effects';
import {
  effectDigest,
  effectSpec,
  fileEffectTarget,
  localEffects,
  type EffectCommand,
  type EffectReply,
  type EffectSpec,
} from './tool-effect-contract';

// These are registered host-owned reads, coordination steps or independent
// journals. Unknown remote registrations cannot opt out by declaring a name
// prefix or adding a read-only flag to their arguments.
const internalTools = new Set([
  ...managementTools.map((t) => t.name),
  ...macTools.map((t) => t.name),
  'delivery_progress',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'spawn_agent',
  'list_agent_models',
  'wait_agent',
  'list_agents',
  'stop_agent',
  'send_message',
  'list_jobs',
  'read_job',
  'stop_job',
  'browser_read',
  'browser_fields',
  'browser_find',
]);
const approvedRemote = new Set(['start_job', 'browser_fill', 'browser_open', 'browser_click_link']);

type RunnerState = {
  tools: string[];
  protectedProject?: string;
  userRequestId?: string;
  revision: number;
  stopping?: boolean;
  recoveryReview?: boolean;
};

type Binding = { target: string; operationId: string; scope: EffectScope; tool: string; callId: string };
const stale: EffectReply = {
  kind: 'blocked',
  status: 'superseded',
  error: '原指令、权限或工具已失效，请核实当前范围。',
};

// Only host-owned runtime facts define the business intent. Neither the
// renderer nor tool arguments can supply an operation ID, run or authority.
export class RunnerEffects {
  private readonly claims = new Map<string, Binding>();
  private readonly remoteCall = new AsyncLocalStorage<{ tool: string; callId: string }>();

  constructor(
    private host: PiHost,
    private session: StoredSession,
    private runner: RunnerState,
    private original: BigIntStats,
  ) {}

  private scope(tool: string, finishingJob = false, previousProject?: true,
    previousPolicy?: Pick<StoredSession, 'permission' | 'effectEpoch'>): EffectScope | undefined {
    const s = this.session,
      r = this.runner;
    if (
      this.host.catalog.sessions.get(s.id) !== s ||
      (!finishingJob && !active(s)) ||
      s.archived ||
      s.readFiles ||
      r.stopping ||
      r.recoveryReview ||
      !r.tools.includes(tool) ||
      s.disabledTools?.includes(tool) ||
      s.workMode === 'plan' ||
      !r.userRequestId ||
      !s.piSessionId
    )
      return;
    const command = this.host.catalog.db
      .prepare("SELECT 1 FROM commands WHERE sid=? AND id=? AND state='consumed'")
      .get(s.id, r.userRequestId);
    if (!command) return;
    const grant = this.host.extension.toolAuthority?.(s);
    if (grant === false || (s.taskId && !s.takeover && !grant)) return;
    const internal = this.host.catalog.internal(r.userRequestId, s.id);
    const intent = effectDigest([
      s.id,
      grant?.delegationId,
      grant?.taskId,
      grant?.runId,
      internal && grant ? 'managed' : r.userRequestId,
      'execution',
    ]);
    const primary = toolAuthorityDigest(previousPolicy ? { ...s, ...previousPolicy } : s, grant, this.original);
    const files = previousProject ? previousFileScope(s, primary) : { workspace: s.workspace, authority: primary };
    if (!files || (previousProject && (grant || (tool !== 'write' && tool !== 'edit') ||
        this.host.extension.managed?.(s) || this.host.extension.isDelegatedChild?.(s)))) return;
    return {
      sid: s.id,
      ...files,
      intent,
      isolatedProject: r.protectedProject === s.workspace,
      personal: s.kind === 'assistant' || !!grant,
      current: () => this.scope(tool, tool === 'start_job', previousProject)?.authority === files.authority,
    };
  }

  // A permission change can cross the worker's reserve → request boundary.
  // Reconstruct the *immediately preceding* scope from current host facts. A
  // changed project, intent, grant or intervening epoch cannot be revived.
  refreshPermission(previous: Pick<StoredSession, 'permission' | 'effectEpoch'>) {
    if (this.session.effectEpoch !== (previous.effectEpoch ?? 0) + 1) return;
    for (const claim of this.claims.values()) {
      const {tool, scope} = claim;
      const prior = this.scope(tool, false, scope.previousProject, previous);
      if (!prior || prior.authority !== scope.authority || prior.intent !== scope.intent) continue;
      const next = this.scope(tool, false, scope.previousProject);
      if (!next || next.intent !== scope.intent || next.workspace !== scope.workspace ||
          next.personal !== scope.personal || next.isolatedProject !== scope.isolatedProject) continue;
      if (this.host.catalog.effects.refreshPrepared(claim, next.authority)) claim.scope = next;
    }
  }

  currentCallId(tool?: string) {
    const current = this.remoteCall.getStore();
    return current && current.tool === tool ? current.callId : undefined;
  }

  // Publishing an isolated candidate is a second decision on a running
  // command. It must not re-authorize or consume the command's approval.
  publicationCurrent(operationId: string) {
    const claim = [...this.claims.values()].find(c => c.operationId === operationId);
    if (!claim || (claim.tool !== 'run_shell' && claim.tool !== 'run_tests')) return false;
    const current = this.scope(claim.tool);
    return current?.authority === claim.scope.authority && current.intent === claim.scope.intent &&
      !!this.host.catalog.db.prepare(`SELECT 1 FROM pi_tool_effects WHERE sid=? AND operation_id=?
        AND state='running' AND approval IS NOT NULL AND origin=?`).get(current.sid, operationId, claim.callId);
  }

  isPreviousProject(req: Pending) {
    const claim = req.callId && this.claims.get(req.callId);
    return !!claim && claim.tool === req.tool && claim.scope.previousProject === true;
  }

  approval(req: Pending, accepted: boolean) {
    const claim = req.callId && this.claims.get(req.callId);
    if (!claim || claim.tool !== req.tool) {
      if (accepted && req.tool && localEffects.has(req.tool)) throw Error('缺少原始工具调用。');
      return;
    }
    if (!accepted) return claim;
    if (claim.scope.previousProject && (!req.target || req.risk !== 'write' ||
        fileEffectTarget(relative(claim.scope.workspace, req.target), true) !== claim.target))
      throw Error('原项目写入位置已变化，请重新确认。');
    const current = this.scope(claim.tool, false, claim.scope.previousProject);
    if (current?.authority !== claim.scope.authority || current.intent !== claim.scope.intent)
      throw Error('操作的原始权限已变化。');
    return claim;
  }

  private reserve(spec: EffectSpec, revision: number, opaque = false): EffectReply {
    if (this.runner.revision !== revision || this.claims.has(spec.callId)) return stale;
    const scope = this.scope(spec.tool, false, spec.previousProject);
    if (!scope) return stale;
    const reply = this.host.catalog.effects.reserve(scope, spec, opaque);
    if (reply.kind === 'reserved')
      this.claims.set(spec.callId, {
        tool: spec.tool,
        callId: spec.callId,
        operationId: reply.operationId,
        target: spec.target,
        scope,
      });
    return reply;
  }

  local(command: EffectCommand, revision: number): EffectReply {
    if (command.phase === 'reserve')
      return localEffects.has(command.tool) ? this.reserve(command, revision) : stale;
    const binding =
      command.phase === 'staged'
        ? [...this.claims.values()].find((item) => item.operationId === command.operationId)
        : this.claims.get(command.callId);
    if (!binding || command.operationId !== binding.operationId) return stale;
    const current = this.scope(binding.tool, false, binding.scope.previousProject);
    const authorized = !!current && current.authority === binding.scope.authority;
    if (command.phase === 'staged') {
      if (!authorized) return stale;
      // A queued follow-up or a steer arriving after a user's decision
      // cannot revoke an already committed ordinary approval. Managed file
      // publication still needs the current project's exact revision.
      if (
        current.intent !== binding.scope.intent ||
        (this.session.taskId && revision !== this.runner.revision)
      )
        return stale;
      return this.host.catalog.effects.staged(current, command.operationId, command.proof);
    }
    const receipt = this.host.catalog.effects.finish(binding.scope, command, authorized);
    this.claims.delete(binding.callId);
    return receipt;
  }

  // Only effectful remote tools enter this path. Manager and child receipts
  // have their own journals. MacReceipts retains its stricter replay policy.
  async remote(
    tool: string,
    args: Record<string, unknown>,
    callId: string | undefined,
    revision: number,
    invoke: () => Promise<unknown>,
  ) {
    if (internalTools.has(tool)) return invoke();
    const opaque = !approvedRemote.has(tool);
    const reply = this.reserve(effectSpec(tool, callId ?? '', args), revision, opaque);
    if (reply.kind === 'blocked') throw new ToolFailure(reply.error, reply.status);
    if (reply.kind === 'observed') return { status: 'already_applied', repeated: false };
    if (reply.kind !== 'reserved' || !callId) throw new ToolFailure('无法确认原始操作。', 'rejected');
    const complete = (status: 'ok' | 'error', value: unknown) =>
      this.local(
        {
          phase: 'receipt',
          tool,
          callId,
          operationId: reply.operationId,
          digest: effectDigest([status, value]),
          status,
        },
        revision,
      );
    let value: unknown;
    try {
      value = await this.remoteCall.run({ tool, callId }, invoke);
    } catch (error) {
      const result = complete('error', null);
      if (error instanceof ToolFailure && error.status === 'superseded') throw error;
      if (result.kind === 'blocked') throw new ToolFailure(result.error, result.status);
      throw error;
    }
    if (
      tool === 'start_job' &&
      value &&
      typeof value === 'object' &&
      'jobId' in value &&
      typeof value.jobId === 'string'
    ) {
      const binding = this.claims.get(callId);
      if (!binding) throw new ToolFailure('命令已启动，请先核实实际结果。', 'unknown');
      const completion = this.host.jobs.completion(binding.scope.sid, value.jobId);
      const ledger = this.host.catalog.effects;
      ledger.launch(binding.scope, binding.operationId, value.jobId);
      this.claims.delete(callId);
      void completion
        .then((info) => {
          ledger.jobEnded(binding.scope, binding.operationId, info);
          this.host.changed(binding.scope.sid);
        })
        .catch(() => {
          /* A missing final receipt retains the durable launch barrier. */
        });
      return value;
    }
    const error =
      value == null ||
      value === false ||
      value === '' ||
      (typeof value === 'object' &&
        (('isError' in value && value.isError === true) ||
          ('ok' in value && value.ok === false) ||
          ('error' in value && !!value.error) ||
          ('status' in value &&
            ['error', 'failed', 'unknown', 'cancelled', 'aborted', 'pending', 'timeout'].includes(
              String(value.status),
            ))));
    const result = complete(error ? 'error' : 'ok', value);
    if (result.kind === 'blocked') throw new ToolFailure(result.error, result.status);
    return value;
  }

  interrupt() {
    if (this.claims.size) this.host.catalog.effects.interrupt(this.session.id);
    this.claims.clear();
  }
}
