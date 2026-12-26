import { isolatedShell } from './mac-isolation';
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { MAX_PROJECT_TEST_OUTPUT_BYTES, type ProjectTestCall, type ProjectTestProposal, type ProjectTestResult } from '../contracts';
import { WorkspaceFiles } from './files';
import type { ProjectSandbox } from './project-integration';

const maxScriptBytes = 1024;
const cleanupDelays = [0, 2, 5, 10, 20, 40, 80, 160, 320];

function signalGroup(pid: number, signal: 0 | 'SIGSTOP' | 'SIGKILL' | 'SIGCONT'): 'sent' | 'gone' | 'unknown' {
  try {
    return process.kill(-pid, signal) ? 'sent' : 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
  }
}

function terminateGroup(pid: number) {
  // Stop the shell before killing its wait target; otherwise it can run the next command.
  const paused = signalGroup(pid, 'SIGSTOP');
  if (paused === 'gone') return 'gone';
  const result = signalGroup(pid, 'SIGKILL');
  if (paused === 'sent' && result === 'unknown') signalGroup(pid, 'SIGCONT');
  return result;
}

// A shell exit does not establish that all of its children have exited. On
// macOS, a dying process group can briefly return EPERM even to a zero probe.
async function cleanProjectTestGroup(pid: number, stop = true) {
  const initial = stop ? terminateGroup(pid) : undefined;
  if (initial === 'gone') return { gone: true, delivered: false };
  let delivered = initial === 'sent';
  for (const ms of cleanupDelays) {
    if (ms) await delay(ms);
    const group = signalGroup(pid, 0);
    if (group === 'gone') return { gone: true, delivered };
    // Retry only for a group still observed, including jobs left by a normal shell exit.
    if (group === 'sent' && (!delivered || ms > 0)) {
      const result = terminateGroup(pid);
      if (result === 'gone') return { gone: true, delivered };
      if (result === 'sent') delivered = true;
    }
  }
  return { gone: false, delivered };
}

// Preserve shell line breaks and indentation, but refuse text that can hide or reorder commands in the approval.
const hiddenCharacters = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function directoryIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error('测试工作区已变化');
  return `${stat.dev}:${stat.ino}`;
}

function testEnvironment(workspace: string): NodeJS.ProcessEnv {
  const paths = [join(workspace, 'node_modules', '.bin')];
  if (basename(process.execPath) === 'node') paths.push(dirname(process.execPath));
  paths.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  return {
    PATH: paths.filter(path => !path.includes(':')).join(':'),
    LANG: 'en_US.UTF-8', CI: '1', npm_lifecycle_event: 'test', INIT_CWD: workspace,
  };
}

function notRun(output: string, status: 'not_started' | 'cancelled' = 'not_started'): ProjectTestResult {
  return { status, exitCode: null, signal: null, output, truncated: false };
}

export class ProjectTestRunner {
  constructor(private readonly files: WorkspaceFiles, private readonly timeoutMs = 120_000,
    private readonly trackGroup?: (pid: number | null) => void) {}

  snapshot(): Omit<ProjectTestProposal, 'call'> {
    const workspace = this.files.root;
    const workspaceIdentity = directoryIdentity(workspace);
    const { content, hash } = this.files.readText('package.json');
    if (directoryIdentity(workspace) !== workspaceIdentity) throw new Error('测试工作区已变化');
    let script: unknown;
    try {
      script = JSON.parse(content.replace(/^\uFEFF/, ''))?.scripts?.test;
    } catch {
      throw new Error('项目根目录的 package.json 格式无效');
    }
    if (typeof script !== 'string' || !script.trim()) {
      throw new Error('项目根目录的 package.json 缺少有效的 scripts.test');
    }
    if (Buffer.byteLength(script) > maxScriptBytes || hiddenCharacters.test(script)) {
      throw new Error('scripts.test 超过 1024 字节或含不可见控制字符，无法完整展示审批内容。');
    }
    return { workspace, workspaceIdentity, manifestHash: hash, script };
  }

  propose(call: ProjectTestCall): ProjectTestProposal {
    if (call.name !== 'run_tests' || typeof call.id !== 'string' || !call.id.trim() ||
        Object.keys(call).some(key => key !== 'id' && key !== 'name')) {
      throw new Error('run_tests 不接受命令或参数');
    }
    return { call: { ...call }, ...this.snapshot() };
  }

  async execute(proposal: ProjectTestProposal, signal: AbortSignal, isolated=false, project?: ProjectSandbox): Promise<ProjectTestResult> {
    if (signal.aborted) return notRun('测试已取消', 'cancelled');
    let current: ProjectTestProposal;
    try {
      current = this.propose(proposal.call);
    } catch {
      return notRun('无法重新核对已批准的测试脚本，请重新申请审批。');
    }
    if (!isDeepStrictEqual(current, proposal)) return notRun('工作区或 package.json 已变化，请重新申请审批。');
    if (project) {
      const staged = new ProjectTestRunner(new WorkspaceFiles(project.draft)).propose(proposal.call);
      if (project.source !== current.workspace || staged.manifestHash !== current.manifestHash || staged.script !== current.script)
        return notRun('测试副本与已批准的脚本版本不同。');
    }

    // Execute exactly the reviewed script. npm would also run lifecycle hooks and load .npmrc.
    let child;
    try {
      const workspace = project?.draft ?? current.workspace;
      const sandboxed = isolated || project;
      const executable = sandboxed ? isolatedShell(workspace, current.script, project) : { file: '/bin/sh', args: ['-c', '--', current.script] };
      child = spawn(executable.file, executable.args, {
        cwd: workspace, env: sandboxed ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: workspace, LANG: 'en_US.UTF-8' } : testEnvironment(workspace),
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      return notRun('测试进程未能启动。');
    }
    const output = Buffer.alloc(MAX_PROJECT_TEST_OUTPUT_BYTES);
    let length = 0, truncated = false;
    function collect(chunk: string) {
      if (truncated) return; // Keep draining both pipes after the preview fills up.
      const written = output.write(chunk, length);
      length += written;
      truncated = written < Buffer.byteLength(chunk);
    }
    const pid = child.pid;
    if (!pid) {
      return new Promise(resolve => child.once('error', () => resolve(notRun('测试进程未能启动。'))));
    }

    type Stop = 'timed_out' | 'cancelled' | 'unknown';
    type Exit = Pick<ProjectTestResult, 'exitCode' | 'signal'>;
    const closed = new Promise<Exit>(resolve => {
      child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
    });
    const onShutdown = () => { terminateGroup(pid); };
    process.once('exit', onShutdown);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const stopped = await new Promise<Stop | undefined>(resolve => {
        const cancel = () => end('cancelled');
        const timer = setTimeout(() => end('timed_out'), this.timeoutMs);
        function end(reason?: Stop) {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resolve(reason);
        }
        signal.addEventListener('abort', cancel, { once: true });
        for (const stream of [child.stdout, child.stderr]) {
          stream.setEncoding('utf8').on('data', collect).on('error', () => end('unknown'));
        }
        child.once('error', () => end('unknown'));
        child.once('exit', () => end());
        this.trackGroup?.(pid);
      });

      // Keep ownership until both cleanup and the actual process receipt are accounted for.
      const cleanup = cleanProjectTestGroup(pid, stopped !== undefined);
      if (stopped) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      const missing = new Promise<Exit>(resolve => {
        deadline = setTimeout(() => resolve({ exitCode: null, signal: null }), 1000);
      });
      const group = await cleanup;
      if (!group.gone && child.exitCode === null && child.signalCode === null) {
        // A direct kill can still stop the owned child if group signalling was denied.
        // It cannot prove that all descendants were stopped.
        try { child.kill('SIGKILL'); } catch { /* The receipt stays unknown. */ }
      }
      const { exitCode, signal: exitSignal } = await Promise.race([closed, missing]);
      const known = group.gone && (stopped
        ? group.delivered && exitSignal === 'SIGKILL'
        : exitCode !== null || exitSignal !== null);
      return {
        status: !known ? 'unknown' : stopped ?? (exitCode === 0 ? 'passed' : 'failed'),
        exitCode, signal: exitSignal, output: output.toString('utf8', 0, length), truncated,
      };
    } finally {
      clearTimeout(deadline);
      child.stdout.destroy();
      child.stderr.destroy();
      process.removeListener('exit', onShutdown);
      this.trackGroup?.(null);
    }
  }
}
