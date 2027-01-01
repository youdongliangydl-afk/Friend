import type { ProjectSandbox } from './project-integration';
import { isolatedShell } from './mac-isolation';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Readable } from 'node:stream';

export const SHELL_TIMEOUT_MS = 30_000;
export const SHELL_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const SHELL_MAX_BYTES = 64 * 1024;

export interface ShellRunOptions {
  isolated?: boolean;
  projectSandbox?: ProjectSandbox;
  root: string;
  command: string;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  /** A managed job gets a bounded snapshot reader, never the child or its pid. */
  onJobStart?: (read: () => Pick<ShellResult, 'output' | 'truncated'>) => void;
}

/** 命令确实被派发过。 */
export interface ShellResult {
  exitCode: number | null;
  signal: string | null;
  termination?: 'timeout' | 'abort';
  output: string;
  truncated: boolean;
  durationMs: number;
}

/** 在派发前被拒绝：工作目录越界或命中高危表。 */
export interface ShellBlocked {
  blocked: true;
  error: string;
  segment?: string;
  rule?: string;
}

export type ShellOutcome = ShellResult | ShellBlocked;

type Rule = { rule: string; test: (segment: string) => boolean };

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const unquote = (token: string) => token.replace(/^[("'`]+|[)"'`]+$/g, '');

/** rm 只有同时具备递归与强制、且目标是根或家目录时才算高危。 */
function destructiveRm(segment: string): 'root' | 'home' | undefined {
  const tokens = normalize(segment).split(' ');
  const start = tokens.findIndex((token) => unquote(token) === 'rm');
  if (start < 0) return;
  const args = tokens.slice(start + 1);
  const short = args
    .filter((token) => /^-[^-]/.test(token))
    .map((token) => token.slice(1))
    .join('');
  const long = args.filter((token) => token.startsWith('--')).map((token) => token.slice(2));
  const recursive = short.includes('r') || long.includes('recursive');
  const force = short.includes('f') || long.includes('force');
  if (!recursive || !force) return;
  for (const argument of args) {
    if (argument.startsWith('-')) continue;
    const target = unquote(argument);
    if (target === '/' || target === '/*') return 'root';
    if (target === '~' || target === '~/' || target === '$HOME' || target === '${HOME}') return 'home';
  }
}

const rules: Rule[] = [
  { rule: 'rm -rf /', test: (segment) => destructiveRm(segment) === 'root' },
  { rule: 'rm -rf ~', test: (segment) => destructiveRm(segment) === 'home' },
  { rule: 'sudo', test: (segment) => /\bsudo\b/.test(segment) },
  { rule: 'su ', test: (segment) => /(?:^|[\s;&|()])su(?:\s|$)/.test(segment) },
  { rule: 'dd ', test: (segment) => /(?:^|[\s;&|()])dd\s/.test(segment) },
  { rule: 'mkfs', test: (segment) => /\bmkfs/.test(segment) },
  { rule: 'diskutil erase', test: (segment) => /\bdiskutil\s+erase/.test(segment) },
  { rule: 'shutdown', test: (segment) => /(?:^|[\s;&|()])shutdown(?:\s|$)/.test(segment) },
  { rule: 'reboot', test: (segment) => /(?:^|[\s;&|()])reboot(?:\s|$)/.test(segment) },
  { rule: 'halt', test: (segment) => /(?:^|[\s;&|()])halt(?:\s|$)/.test(segment) },
  { rule: 'kill -9 1', test: (segment) => /\bkill\s+-9\s+1(?:\s|$)/.test(segment) },
  { rule: 'chmod -R 777 /', test: (segment) => /\bchmod\s+(?:-[a-z]+\s+)*777\s+\//.test(segment) },
  { rule: 'chown -R', test: (segment) => /\bchown\s+(?:-[a-z]+\s+)*-[a-z]*r/.test(segment) },
  // 管道两侧被分段切开，这两条只能在整条命令上判定。
  {
    rule: 'curl ... | sh',
    test: (segment) => /\bcurl\b[^|]*\|\s*(?:\/[^\s|]*\/)?(?:ba|da|z|k)?sh(?:\s|$)/.test(segment),
  },
  {
    rule: 'wget ... | sh',
    test: (segment) => /\bwget\b[^|]*\|\s*(?:\/[^\s|]*\/)?(?:ba|da|z|k)?sh(?:\s|$)/.test(segment),
  },
  { rule: 'git push --force', test: (segment) => /\bgit\s+push\b.*--force(?:\s|$)/.test(segment) },
  { rule: 'git push -f', test: (segment) => /\bgit\s+push\b.*\s-f(?:\s|$)/.test(segment) },
  { rule: 'git reset --hard', test: (segment) => /\bgit\s+reset\b.*--hard\b/.test(segment) },
  { rule: 'npm publish', test: (segment) => /\bnpm\s+publish\b/.test(segment) },
  { rule: 'ssh ', test: (segment) => /(?:^|[\s;&|()])ssh\s/.test(segment) },
  { rule: 'scp ', test: (segment) => /(?:^|[\s;&|()])scp\s/.test(segment) },
  { rule: ':(){', test: (segment) => /:\(\)\s*\{/.test(segment) },
];

/**
 * 按 && || ; | 换行 $() 反引号 与右括号切段。单引号内全部字面；
 * 双引号内只切仍然会执行的 $() 与反引号。
 */
export function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: '"' | "'" | undefined;
  const take = (end: number) => {
    const segment = command.slice(start, end).trim();
    if (segment) segments.push(segment);
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (char === '\\') {
        index++;
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === '`' || (char === '$' && command[index + 1] === '(')) {
        take(index);
        index += char === '$' ? 1 : 0;
        start = index + 1;
      }
      continue;
    }
    if (char === '\\') {
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '`' || (char === '$' && command[index + 1] === '(')) {
      take(index);
      index += char === '$' ? 1 : 0;
      start = index + 1;
      continue;
    }
    if ((char === '&' && command[index + 1] === '&') || (char === '|' && command[index + 1] === '|')) {
      take(index);
      index++;
      start = index + 1;
      continue;
    }
    if (char === ';' || char === '|' || char === '\n' || char === '\r' || char === ')') {
      take(index);
      start = index + 1;
    }
  }
  take(command.length);
  return segments;
}

/** 任一段命中即整条拒绝；管道规则回退到整条命令判定。 */
export function shellRisk(command: string): ShellBlocked | undefined {
  const segments = shellSegments(command);
  const normalized = segments.map(segment => normalize(segment).toLowerCase());
  const whole = segments.length > 1 ? normalize(command).toLowerCase() : undefined;
  for (const { rule, test } of rules) {
    for (let i = 0; i < segments.length; i++) {
      if (!test(normalized[i])) continue;
      return { blocked: true, error: `命令包含高危操作（${rule}），已拒绝执行。`, segment: segments[i], rule };
    }
    if (whole !== undefined && test(whole)) {
      return {
        blocked: true,
        error: `命令包含高危操作（${rule}），已拒绝执行。`,
        segment: normalize(command),
        rule,
      };
    }
  }
}

function workspaceDirectory(root: string, cwd?: string): { path: string } | { error: string } {
  let base: string;
  try {
    base = realpathSync(root);
  } catch {
    return { error: '项目工作区当前不可访问。' };
  }
  if (cwd !== undefined && (isAbsolute(cwd) || cwd.includes('\0')))
    return { error: 'cwd 必须是项目工作区内的相对路径。' };
  let target: string;
  try {
    target = realpathSync(resolve(base, cwd || '.'));
  } catch {
    return { error: 'cwd 不存在或不可访问。' };
  }
  const inside = relative(base, target);
  if (inside === '..' || inside.startsWith('..' + '/') || isAbsolute(inside))
    return { error: 'cwd 超出项目工作区。' };
  return { path: target };
}

/** 只保留命令真正需要的变量，模型可调用的命令读不到会话凭据。 */
function shellEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  env.PATH ||= '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  env.LANG ||= 'en_US.UTF-8';
  env.TERM = 'dumb';
  return env;
}

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch {
    /* fall through to a direct kill */
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

export async function runShell({
  isolated,
  projectSandbox,
  root,
  command,
  cwd,
  signal,
  timeoutMs = SHELL_TIMEOUT_MS,
  maxBytes = SHELL_MAX_BYTES,
  onJobStart,
}: ShellRunOptions): Promise<ShellOutcome> {
  const startedAt = performance.now();
  const risk = shellRisk(command);
  if (risk) return risk;
  const directory = workspaceDirectory(root, cwd);
  if ('error' in directory) return { blocked: true, error: directory.error };
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : SHELL_MAX_BYTES;
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : SHELL_TIMEOUT_MS;
  if (signal?.aborted)
    return {
      exitCode: null,
      signal: null,
      termination: 'abort',
      output: '',
      truncated: false,
      durationMs: 0,
    };

  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    const sandboxed = isolated || projectSandbox;
    const executable = sandboxed ? isolatedShell(root, command, projectSandbox) : { file: '/bin/sh', args: ['-c', command] };
    child = spawn(executable.file, executable.args, {
      cwd: directory.path,
      env: sandboxed ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, LANG: 'en_US.UTF-8' } : shellEnvironment(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return {
      exitCode: null,
      signal: null,
      output: isolated || projectSandbox ? '隔离环境未能启动，命令未执行。' : '命令进程未能启动。',
      truncated: false,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
  const pid = child.pid;
  if (!pid) {
    child.once('error', () => {}); // Node also reports a failed spawn asynchronously.
    return {
      exitCode: null,
      signal: null,
      output: '命令进程未能启动。',
      truncated: false,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const chunks: Buffer[] = [];
  let length = 0;
  let truncated = false;
  const collect = (chunk: Buffer) => {
    if (truncated) return; // 排空两个管道，但不再累积。
    const room = limit - length;
    if (chunk.byteLength <= room) {
      chunks.push(chunk);
      length += chunk.byteLength;
      return;
    }
    if (room > 0) {
      chunks.push(chunk.subarray(0, room));
      length += room;
    }
    truncated = true;
  };

  const read = () => {
    const output = Buffer.concat(chunks).toString('utf8');
    return { output: output.replace(/\uFFFD+$/, ''), truncated };
  };
  const closed = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
    child.once('close', (exitCode, exitSignal) => resolve({ exitCode, signal: exitSignal }));
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const onExit = () => killGroup(pid);
  process.once('exit', onExit);
  try {
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    if (onJobStart || projectSandbox) {
      // A shell can exit successfully after starting a child with redirected stdio.
      // Reap that group immediately, without ever targeting a recycled individual pid.
      child.once('exit', () => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* group already gone */
        }
      });
      onJobStart?.(read);
    }
    const first = await new Promise<'closed' | 'timeout' | 'abort' | 'error'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeout);
      child.once('close', () => resolve('closed'));
      child.once('error', () => resolve('error'));
      onAbort = () => resolve('abort');
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    if (first === 'error') {
      return {
        exitCode: null,
        signal: null,
        output: '命令进程未能启动。',
        truncated,
        durationMs: Math.round(performance.now() - startedAt),
      };
    }
    if (first !== 'closed') {
      killGroup(pid);
      // The parent shell can exit with zero while a background child still holds the pipes.
      // A timeout or cancellation wins over the group leader's eventual exit status.
      clearTimeout(timer);
      await Promise.race([
        closed,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1000);
        }),
      ]);
    }
    const exit =
      first === 'closed' ? await closed : { exitCode: null, signal: child.signalCode as string | null };
    // 截断可能切在 UTF-8 字符中间；去掉尾部残缺的替换符，避免模型看到乱码。
    const output = Buffer.concat(chunks).toString('utf8');
    return {
      exitCode: exit.exitCode,
      signal: exit.signal,
      ...(first !== 'closed' ? { termination: first } : {}),
      output: truncated ? output.replace(/\uFFFD+$/, '') : output,
      truncated,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    child.stdout.destroy();
    child.stderr.destroy();
    process.removeListener('exit', onExit);
  }
}
