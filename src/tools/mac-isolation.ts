import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const ISOLATED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function workspacePath(workspace: string): string {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0') || !isAbsolute(workspace))
    throw new Error('隔离 shell 的工作区必须是绝对路径。');
  if (workspace.includes('\n') || workspace.includes('\r')) throw new Error('隔离 shell 的工作区路径无效。');
  const absolute = resolve(workspace);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(absolute);
  } catch {
    throw new Error('隔离 shell 的工作区不存在或不可访问。');
  }
  if (stat.isSymbolicLink()) throw new Error('隔离 shell 拒绝符号链接工作区。');
  if (!stat.isDirectory()) throw new Error('隔离 shell 的工作区不是目录。');
  const real = realpathSync.native(absolute);
  if (real === parse(real).root) throw new Error('隔离 shell 拒绝根目录工作区。');
  const home = canonical(homedir());
  if (real === home || home.startsWith(real.endsWith(sep) ? real : real + sep))
    throw new Error('隔离 shell 拒绝 HOME 或其上级目录作为工作区。');
  return real;
}

function profile(workspace: string): string {
  const ancestors = new Set<string>();
  let current = dirname(workspace);
  for (;;) {
    ancestors.add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  ancestors.add('/');
  const metadata = Array.from(ancestors, (path) => `(literal ${JSON.stringify(path)})`).join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '(allow file-read* (literal "/private/var/select/sh"))',
    '(deny network*)',
    '(deny appleevent-send)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow process-exec',
    '  (literal "/bin/sh")',
    '  (subpath "/bin")',
    '  (subpath "/usr/bin")',
    '  (subpath "/sbin")',
    '  (subpath "/usr/sbin"))',
    '(allow file-read*',
    '  (subpath (param "WORKSPACE"))',
    '  (subpath "/bin")',
    '  (subpath "/sbin")',
    '  (subpath "/usr/bin")',
    '  (subpath "/usr/lib")',
    '  (subpath "/usr/share")',
    '  (subpath "/usr/sbin")',
    '  (subpath "/System/Library")',
    '  (subpath "/Library/Apple")',
    '  (subpath "/private/var/db/dyld")',
    '  (subpath "/private/var/db/timezone")',
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/random")',
    '  (literal "/dev/urandom"))',
    `(allow file-read-metadata ${metadata})`,
    '(allow file-write*',
    '  (subpath (param "WORKSPACE"))',
    '  (literal "/dev/null"))',
  ].join('\n');
}

/**
 * 组装 macOS 无人值守 shell 沙箱命令，只返回参数，不派发进程。
 * 非 macOS、sandbox-exec 不可用或工作区不安全时明确抛错，不做降级。
 */
export function isolatedShell(workspace: string, command: string): { file: string; args: string[] } {
  if (process.platform !== 'darwin') throw new Error('隔离 shell 仅支持 macOS。');
  try {
    if (!statSync(SANDBOX_EXEC).isFile()) throw new Error('not a file');
    accessSync(SANDBOX_EXEC, constants.X_OK);
  } catch {
    throw new Error('隔离 shell 不可用：缺少 /usr/bin/sandbox-exec。');
  }
  if (typeof command !== 'string') throw new Error('隔离 shell 的命令必须是字符串。');
  const real = workspacePath(workspace);
  return {
    file: SANDBOX_EXEC,
    args: [
      '-D',
      `WORKSPACE=${real}`,
      '-p',
      profile(real),
      // 清空继承环境，避免宿主凭据与 HOME/TMPDIR 泄漏进沙箱；仅保留沙箱内路径。
      '/usr/bin/env',
      '-i',
      `PATH=${ISOLATED_PATH}`,
      `HOME=${real}`,
      `TMPDIR=${real}`,
      'LANG=en_US.UTF-8',
      '/bin/sh',
      '-c',
      command,
    ],
  };
}
