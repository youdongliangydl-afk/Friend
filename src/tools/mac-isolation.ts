import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { ProjectSandbox } from './project-integration';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const ISOLATED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const CLT = '/Library/Developer/CommandLineTools';

function systemBuildTools(): string {
  // Extend a verification draft only to the installed, administrator-owned toolchain.
  const make = resolve(CLT, 'usr/bin/make');
  for (const path of [CLT, resolve(CLT, 'usr'), resolve(CLT, 'usr/bin'), make]) {
    const entry = lstatSync(path);
    if ((path === make ? !entry.isFile() : !entry.isDirectory()) ||
      entry.uid !== 0 || (entry.mode & 0o022) || canonical(path) !== path)
      throw Error('隔离复验要求系统构建工具。');
  }
  return CLT;
}

function systemGit() {
  const candidates = [
    '/Library/Developer/CommandLineTools/usr/bin/git',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
  ];
  for (const path of candidates) {
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) && canonical(path) === path) return path;
    } catch { /* A macOS system tool is not installed at this location. */ }
  }
}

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

function sameTree(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

// The packaged Pi worker already uses this exact Node runtime. Make it available as
// "node" in the private project draft, without inheriting a user's PATH or package
// manager, reading the app data directory, or changing the source/write boundaries.
function projectRuntime(project: ProjectSandbox | undefined, command: string) {
  if (!project || project.snapshotOnly || project.linkedGit || !process.versions.electron ||
      !/(?:^|[\s;&|])node(?=\s|$)/u.test(command)) return;
  const binary = realpathSync.native(process.execPath);
  const contents = dirname(dirname(binary));
  if (basename(dirname(binary)) !== 'MacOS' || basename(contents) !== 'Contents' ||
      !dirname(contents).endsWith('.app') || !lstatSync(binary).isFile() ||
      project.scratch.includes(':')) return;
  const framework = join(contents,'Frameworks');
  if (!lstatSync(framework).isDirectory() || realpathSync.native(framework) !== framework) return;
  const bin = mkdtempSync(join(project.scratch,'runtime-'));
  symlinkSync(binary,join(bin,'node'));
  return {binary,framework,bin};
}

function profile(workspace: string, project?: ProjectSandbox, git?: string, developer?: string,
                 runtime?: ReturnType<typeof projectRuntime>): string {
  const ancestors = new Set<string>();
  const linked = project?.linkedGit;
  const linkedFiles = linked ? [
    ...['HEAD', 'index', 'commondir', 'gitdir', 'config.worktree'].map((name) => resolve(linked.admin, name)),
    ...['config', 'packed-refs', 'shallow'].map((name) => resolve(linked.common, name)),
    ...(linked.ref ? [linked.ref] : []),
  ] : [];
  for (const path of [workspace, ...(runtime ? [runtime.binary,runtime.framework] : []), ...(git ? [git] : []), ...(developer ? [developer] : []), ...linkedFiles]) {
    let current = dirname(path);
    for (;;) {
      ancestors.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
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
    ...(runtime ? [`  (literal ${JSON.stringify(runtime.binary)})`] : []),
    '  (literal "/bin/sh")',
    ...(git ? [`  (literal ${JSON.stringify(git)})`] : []),
    ...(developer ? [`  (subpath ${JSON.stringify(resolve(developer, 'usr/bin'))})`] : []),
    '  (subpath "/bin")',
    '  (subpath "/usr/bin")',
    '  (subpath "/sbin")',
    '  (subpath "/usr/sbin"))',
    '(allow file-read*',
    '  (subpath (param "WORKSPACE"))',
    ...(runtime ? [`  (literal ${JSON.stringify(runtime.binary)})`, `  (subpath ${JSON.stringify(runtime.framework)})`] : []),
    ...(project && !project.snapshotOnly ? ['  (subpath (param "SOURCE"))'] : []),
    ...(project ? ['  (subpath (param "SCRATCH"))'] : []),
    ...(git ? [`  (literal ${JSON.stringify(git)})`] : []),
    ...(developer ? [`  (subpath ${JSON.stringify(developer)})`] : []),
    ...linkedFiles.map((path) => `  (literal ${JSON.stringify(path)})`),
    ...(linked ? [`  (subpath ${JSON.stringify(resolve(linked.common, 'objects'))})`] : []),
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
    ...(project ? ['  (subpath (param "SCRATCH"))'] : []),
    '  (literal "/dev/null"))',
    ...(project ? ['(deny file-write* (subpath (param "SOURCE")))'] : []),
    ...(project?.snapshotOnly ? ['(deny file-read* (subpath (param "SOURCE")))'] : []),
  ].join('\n');
}

/**
 * 组装 macOS 无人值守 shell 沙箱命令，只返回参数，不派发进程。
 * 非 macOS、sandbox-exec 不可用或工作区不安全时明确抛错，不做降级。
 */
export function isolatedShell(workspace: string, command: string, project?: ProjectSandbox): { file: string; args: string[] } {
  if (process.platform !== 'darwin') throw new Error('隔离 shell 仅支持 macOS。');
  try {
    if (!statSync(SANDBOX_EXEC).isFile()) throw new Error('not a file');
    accessSync(SANDBOX_EXEC, constants.X_OK);
  } catch {
    throw new Error('隔离 shell 不可用：缺少 /usr/bin/sandbox-exec。');
  }
  if (typeof command !== 'string') throw new Error('隔离 shell 的命令必须是字符串。');
  if (project?.snapshotOnly && project.linkedGit) throw Error('复验副本不能连接原项目的 Git 数据。');
  const real = workspacePath(workspace);
  const developer = project?.snapshotOnly ? systemBuildTools() : undefined;
  const git = project && !project.snapshotOnly ? systemGit() : undefined;
  const scratch = project ? workspacePath(project.scratch) : real;
  const original = project && workspacePath(project.source);
  if (project && (project.draft !== real || !original || original === real || sameTree(original, real) || sameTree(original, scratch)))
    throw Error('隔离命令的原目录与副本必须分开。');
  const runtime = projectRuntime(project,command);
  return {
    file: SANDBOX_EXEC,
    args: [
      '-D',
      `WORKSPACE=${real}`,
      ...(project ? ['-D', `SOURCE=${original}`, '-D', `SCRATCH=${scratch}`] : []),
      '-p',
      profile(real, project, git, developer, runtime),
      // 清空继承环境，避免宿主凭据与 HOME/TMPDIR 泄漏进沙箱；仅保留沙箱内路径。
      '/usr/bin/env',
      '-i',
      `PATH=${runtime ? runtime.bin + ':' : ''}${developer ? resolve(developer, 'usr/bin') + ':' : git ? dirname(git) + ':' : ''}${ISOLATED_PATH}`,
      ...(runtime ? ['ELECTRON_RUN_AS_NODE=1'] : []),
      ...(developer ? [`DEVELOPER_DIR=${developer}`] : []),
      `HOME=${real}`,
      `TMPDIR=${scratch}`,
      ...(project ? ['GIT_OPTIONAL_LOCKS=0', 'GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=/dev/null'] : []),
      ...(project?.linkedGit ? [
        `GIT_DIR=${project.linkedGit.admin}`,
        `GIT_COMMON_DIR=${project.linkedGit.common}`,
        `GIT_WORK_TREE=${real}`,
      ] : []),
      'LANG=en_US.UTF-8',
      '/bin/sh',
      '-c',
      command,
    ],
  };
}
