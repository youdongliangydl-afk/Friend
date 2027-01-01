import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { safeReadTargetPath } from './shared';
import { Check } from 'typebox/value';
import { runShell, type ShellResult } from '../tools/shell';
import { executeProject, type ProjectExecution, type ProjectSandbox } from '../tools/project-integration';
import type { Init } from './engine-session';
import type { PiHost } from './host';
import { jobTools } from './job-tools';
import type { JobFailure } from './job-feedback';
import type { OpenAIConfig } from './model-config';
import { addModelSecrets, sessionSecrets } from './session-secrets';
import type { ShellJob, ShellJobOutput } from './shared';
import { captureShellExecution, reviewShell } from './shell-review';
import { ToolFailure } from './tool-execution';

const perSession = 3;
const globalLimit = 8;
const historyLimit = 16;
const defaultTimeout = 30 * 60_000;
type Output = Pick<ShellResult, 'output' | 'truncated'>;
interface Job {
  info: ShellJob;
  abort: AbortController;
  read: () => Output;
  done: Promise<void>;
  feedback?: { request: string; revision: number; epoch?: number; profile?: string; offered?: boolean };
}
interface Scope {
  workspace: string;
  isolated?:boolean;
  projectExecution?: ProjectExecution;
  secrets: Set<string>;
  jobs: Map<string, Job>;
  feedbackTimer?: NodeJS.Timeout;
}

function redact(value: string, secrets: Set<string>, partial = false) {
  for (const key of secrets) {
    if (!key) continue;
    value = value.replaceAll(key, '[已隐藏]');
    // A read can land in the middle of a credential or at the 64 KiB cap.
    if (partial) {
      for (let n = Math.min(key.length - 1, value.length); n > 0; n--) {
        if (value.endsWith(key.slice(0, n))) {
          value = value.slice(0, -n);
          break;
        }
      }
    }
  }
  return value
    .replace(/(\bBearer\s+)[^\s"']+/gi, '$1[已隐藏]')
    .replace(
      /((?:api[_-]?key|token|secret|password|cookie|authorization)["']?\s*[:=]\s*)[^\r\n]+/gi,
      '$1[已隐藏]',
    )
    .replace(/\b(?:sk-|gh[pousr]_)[a-zA-Z0-9_-]{8,}/g, '[已隐藏]');
}

/** Owned by the host, never by a model turn. IDs and output do not cross session bindings. */
export class ShellJobs {
  private readonly scopes = new Map<string, Scope>();
  private running = 0;
  onChange?: (id: string) => void;

  constructor(private readonly host: PiHost, private readonly notifyFailure?: (id: string) => void) {}

  bind(init: Init) {
    if (init.kind === 'assistant') return;
    this.scopes.set(init.id, { workspace: init.workspace, isolated: init.isolatedShell, projectExecution: init.projectExecution, secrets: sessionSecrets(init), jobs: new Map() });
  }

  addModel(id: string, config: OpenAIConfig) {
    const scope = this.scopes.get(id);
    if (scope) addModelSecrets(scope.secrets, config);
  }

  private scope(id: string) {
    const scope = this.scopes.get(id);
    const session = this.host.catalog.sessions.get(id);
    if (
      !scope ||
      !session ||
      session.archived ||
      session.kind === 'assistant' ||
      session.workspace !== scope.workspace
    )
      return;
    return scope;
  }

  active(id: string) {
    return Array.from(this.scopes.get(id)?.jobs.values() ?? []).some((job) => job.info.status === 'running');
  }

  list(id: string): ShellJob[] {
    const scope = this.scope(id);
    return scope ? Array.from(scope.jobs.values(), (job) => ({ ...job.info })).reverse() : [];
  }

  private find(id: string, jobId: string) {
    const scope = this.scope(id);
    const job = scope?.jobs.get(jobId);
    if (!scope || !job) throw new ToolFailure('当前会话没有此后台命令，可能已释放。', 'rejected');
    return { scope, job };
  }

  read(id: string, jobId: string, maxChars = 65_536): ShellJobOutput {
    const { job, scope } = this.find(id, jobId);
    const raw = job.read();
    const output = redact(raw.output, scope.secrets, raw.truncated || job.info.status === 'running');
    return {
      ...job.info,
      output: output.slice(0, maxChars),
      truncated: raw.truncated || output.length > maxChars,
    };
  }

  // Keep the original record for the task page. Only the issuing Agent's
  // terminal read or a matching model dispatch consumes its notification.
  acknowledge(id: string, jobIds: string[]) {
    const scope = this.scopes.get(id);
    for (const key of jobIds) {
      const job = scope?.jobs.get(key);
      if (job && job.info.status !== 'running') job.feedback = undefined;
    }
  }

  failures(id: string, request: string, revision: number, wake: boolean) {
    const scope = this.scope(id);
    const result: JobFailure[] = [];
    if (!scope || (wake && scope.feedbackTimer)) return result;
    const s = this.host.catalog.get(id);
    for (const job of scope.jobs.values()) {
      const owner = job.feedback;
      if (!owner || (!wake && owner.offered) || !job.info.endedAt || job.abort.signal.aborted ||
          (job.info.status !== 'failed' && job.info.status !== 'timeout') ||
          owner.revision !== revision || owner.request !== request || owner.epoch !== s.effectEpoch ||
          owner.profile !== s.profileId) continue;
      const { jobId, command, cwd, status, exitCode, signal, timeoutMs, output, truncated, projectChange } =
        this.read(id, job.info.jobId, 4000);
      result.push({
        jobId, command: redact(command, scope.secrets), cwd: redact(cwd, scope.secrets),
        status, exitCode, signal, timeoutMs, output, truncated, publication: projectChange?.status,
      });
      // An active turn may already have sent its last request. Keep its offer
      // until acknowledged, or consume it once on the next idle transition.
      if (wake) job.feedback = undefined;
      else owner.offered = true;
    }
    return result;
  }

  completion(id: string, jobId: string) {
    const { job } = this.find(id, jobId);
    return job.done.then(() => ({ ...job.info }));
  }

  async stop(id: string, jobId: string) {
    const { job } = this.find(id, jobId);
    job.abort.abort();
    await job.done;
    return { ...job.info };
  }

  stopAll(id: string) {
    for (const job of this.scopes.get(id)?.jobs.values() ?? []) job.abort.abort();
  }

  async release(id: string) {
    const scope = this.scopes.get(id);
    if (!scope) return;
    this.stopAll(id);
    clearTimeout(scope.feedbackTimer);
    this.scopes.delete(id);
    if (scope.jobs.size) this.onChange?.(id);
    await Promise.all(Array.from(scope.jobs.values(), (job) => job.done));
  }

  async call(
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    revision: number,
    callId?: string,
  ) {
    const scope = this.scope(id);
    const tool = jobTools.find((item) => item.name === name);
    if (!scope || !tool || !Check(tool.schema, args))
      throw new ToolFailure('后台命令参数或会话无效。', 'rejected');
    const check = () => {
      signal.throwIfAborted();
      const s = this.host.catalog.get(id);
      if (
        this.scope(id) !== scope ||
        !['running', 'waiting'].includes(s.status) ||
        s.workMode === 'plan' ||
        s.disabledTools?.includes('run_shell') ||
        s.disabledTools?.includes(name) ||
        this.host.extension.terminalBlocked?.(s) ||
        this.host.extension.isDelegatedChild?.(s)
      ) {
        throw new ToolFailure('此会话当前不可使用后台命令。', 'rejected');
      }
    };
    check();
    if (name === 'list_jobs') return this.list(id);
    if (name === 'read_job') {
      const result = this.read(id, args.jobId as string, (args.maxChars as number | undefined) ?? 8000);
      this.acknowledge(id, [result.jobId]);
      return result;
    }
    if (name === 'stop_job') return this.stop(id, args.jobId as string);

    const {
      command,
      cwd = '.',
      timeoutMs = defaultTimeout,
    } = args as { command: string; cwd?: string; timeoutMs?: number };
    const capacity = () => {
      const active = Array.from(scope.jobs.values()).filter((job) => job.info.status === 'running');
      if (active.length >= perSession || this.running >= globalLimit)
        throw new ToolFailure(
          `后台命令并发已满（每会话 ${perSession} 条，全局 ${globalLimit} 条）。`,
          'rejected',
        );
    };
    capacity();
    if (realpathSync.native(scope.workspace) !== scope.workspace)
      throw new ToolFailure('项目目录已变化。', 'rejected');
    // A single-character placeholder used by a local endpoint is not a command blacklist.
    const credentials = new Set([...scope.secrets].filter((key) => key.length >= 8));
    for (const value of [command, cwd]) {
      if (value.includes('[已隐藏]') || redact(value, credentials) !== value)
        throw new ToolFailure('请勿在后台命令或路径中传入凭据。', 'rejected');
    }
    const review = reviewShell(scope.workspace, command, cwd, timeoutMs);
    const { verify, ...approval } = captureShellExecution(command, scope.workspace, review, {
      isolated: scope.isolated, managed: !!scope.projectExecution,
    });
    const allowed = await this.host.confirm(
      id,
      {
        tool: name,
        callId,
        title: `${scope.projectExecution ? '在项目副本中启动后台命令' : '启动后台命令'}（最多 ${Math.ceil(timeoutMs / 1000)} 秒）`,
        target: review.directory,
        detail: command,
        risk: 'execute',
        ...approval,
      },
      signal,
      revision,
    );
    if (!allowed) throw new ToolFailure('用户拒绝此次操作。', 'rejected');
    check();
    capacity();
    if (this.host.extension.protectProject?.(this.host.catalog.get(id)) && !scope.projectExecution)
      throw new ToolFailure('项目协作权限已变化，请重新打开会话后继续。', 'superseded');
    verify();
    const info: ShellJob = {
      jobId: randomUUID(),
      command,
      cwd,
      timeoutMs,
      startedAt: Date.now(),
      status: 'running',
    };
    const abort = new AbortController();
    let read: Job['read'] | undefined;
    const dispatch = async (projectSandbox?: ProjectSandbox) => {
      let directory: string;
      try {
        signal.throwIfAborted();
        directory = verify(projectSandbox);
      } catch (error) {
        return { blocked: true as const, error: error instanceof Error ? error.message : '后台命令未执行。' };
      }
      return runShell({
        root: projectSandbox?.draft ?? scope.workspace,
        isolated: scope.isolated,
        projectSandbox,
        command,
        cwd: directory,
        timeoutMs,
        signal: abort.signal,
        onJobStart: (snapshot) => { read = snapshot; },
      });
    };
    const committedRequest = this.host.currentRequestId(id);
    // A detached job cannot collect a decision for a particular live draft.
    // Keep replacements in recovery for review; creation still uses the normal gate.
    const personal = !!committedRequest && !!this.host.extension.reviewUsageBinding?.(
      this.host.catalog.get(id), committedRequest);
    // A job launched under a read-only instruction cannot inherit a later grant.
    const publishAtLaunch = !!scope.projectExecution &&
      this.host.extension.canPublishProject?.(this.host.catalog.get(id),true) !== false;
    const validProject = (changed = false, paths?: readonly string[]) => this.scope(id) === scope &&
      (!changed || publishAtLaunch) &&
      (!changed || !personal || (!!paths?.length && paths.every(path =>
        safeReadTargetPath(path) && !existsSync(join(scope.workspace,path))))) &&
      (!this.host.extension.coordinated?.(this.host.catalog.get(id)) ||
        (!!committedRequest && this.host.currentRequestId(id) === committedRequest)) &&
      this.host.extension.canPublishProject?.(this.host.catalog.get(id),changed,paths) !== false &&
      this.host.extension.protectProject?.(this.host.catalog.get(id)) === true &&
      !this.host.extension.terminalBlocked?.(this.host.catalog.get(id));
    const result = scope.projectExecution
      ? executeProject(scope.projectExecution, scope.workspace, abort.signal, (sandbox) => {
          if (!validProject()) throw Error('托管项目已变化，后台命令未执行。');
          return dispatch(sandbox);
        }, (end) => !('blocked' in end) && end.exitCode === 0, validProject).then(({ result, change }) => {
          info.projectChange = change;
          return result;
        })
      : dispatch();
    if (!scope.projectExecution && !read) {
      const failure = await result;
      throw new ToolFailure('blocked' in failure ? failure.error : '命令进程未能启动。');
    }
    const job: Job = { info, abort, read: () => read?.() ?? { output: '', truncated: false }, done: Promise.resolve() };
    if (committedRequest) {
      const s = this.host.catalog.get(id);
      job.feedback = { request: committedRequest, revision, epoch: s.effectEpoch, profile: s.profileId };
    }
    this.running++;
    if (scope.jobs.size >= historyLimit) {
      const oldest = Array.from(scope.jobs.values()).find((item) => item.info.status !== 'running');
      if (oldest) scope.jobs.delete(oldest.info.jobId);
    }
    scope.jobs.set(info.jobId, job);
    job.done = result
      .then((end) => {
        if ('blocked' in end) throw new ToolFailure(end.error, 'rejected');
        job.read = () => end;
        info.exitCode = end.exitCode;
        info.signal = end.signal;
        info.status =
          end.termination === 'abort'
            ? 'stopped'
            : end.termination === 'timeout'
              ? 'timeout'
              : end.exitCode === 0 && (!info.projectChange || ['integrated', 'unchanged'].includes(info.projectChange.status))
                ? 'completed'
                : 'failed';
      })
      .catch((error: unknown) => {
        info.status = abort.signal.aborted ? 'stopped' : 'failed';
        job.read = () => ({ output: error instanceof Error ? error.message : '后台命令失败。', truncated: false });
      })
      .finally(() => {
        this.running--;
        info.endedAt = Date.now();
        if (this.scopes.get(id) === scope) this.onChange?.(id);
        if (this.scopes.get(id) === scope && job.feedback && !abort.signal.aborted &&
            (info.status === 'failed' || info.status === 'timeout')) {
          // Coalesce nearby failures and let a foreground command (e.g. changing
          // project) take priority over an idle wake. An in-flight turn can still
          // use the result as soon as RunnerEffects commits its terminal receipt.
          clearTimeout(scope.feedbackTimer);
          scope.feedbackTimer = setTimeout(() => {
            scope.feedbackTimer = undefined;
            if (this.scopes.get(id) === scope) this.notifyFailure?.(id);
          }, 250).unref();
          setImmediate(() => {
            if (this.scopes.get(id) === scope && job.feedback && !abort.signal.aborted &&
                this.host.catalog.sessions.get(id)?.status !== 'idle') this.notifyFailure?.(id);
          });
        }
      });
    this.onChange?.(id);
    return { ...info };
  }
}
