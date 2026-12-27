import { accessSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import type { ProjectSandbox } from './project-integration';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const ISOLATED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const CLT = '/Library/Developer/CommandLineTools';

type ShellRuntime = {
  binary: string;
  bin: string;
  framework?: string;
  npm?: { root: string; cli: string };
};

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
function projectRuntime(project: ProjectSandbox | undefined, command: string): ShellRuntime | undefined {
  if (!project || project.snapshotOnly || project.linkedGit || !process.versions.electron ||
      !/(?:^|[\s;&|])node(?=\s|$)/u.test(command)) return;
  const runtime = embeddedNode();
  if (!runtime || project.scratch.includes(':')) return;
  const bin = mkdtempSync(join(project.scratch,'runtime-'));
  symlinkSync(runtime.binary,join(bin,'node'));
  return {...runtime,bin};
}

function embeddedNode() {
  if (!process.versions.electron) return;
  const binary = realpathSync.native(process.execPath);
  const contents = dirname(dirname(binary));
  if (basename(dirname(binary)) !== 'MacOS' || basename(contents) !== 'Contents' ||
      !dirname(contents).endsWith('.app') || !lstatSync(binary).isFile()) return;
  const framework = join(contents,'Frameworks');
  if (!lstatSync(framework).isDirectory() || realpathSync.native(framework) !== framework) return;
  return {binary,framework};
}

function administratorPath(path: string, file: boolean) {
  for (let current = path;; current = dirname(current)) {
    const entry = lstatSync(current);
    if (entry.uid !== 0 || (entry.mode & 0o022) ||
        (current === path && file ? !entry.isFile() : !entry.isDirectory())) return false;
    if (current === dirname(current)) return true;
  }
}

type VerificationNpm = Pick<ShellRuntime,'binary'|'framework'> & {pkg: string; owner: number};

/** Never use the caller's PATH, personal npm configuration, global npm modules or shell hooks. */
export function installedVerificationNpm(): VerificationNpm | undefined {
  const binary = '/usr/local/bin/node';
  const pkg = '/usr/local/lib/node_modules/npm';
  const cli = join(pkg, 'bin', 'npm-cli.js');
  const launcher = '/usr/local/bin/npm';
  try {
    if (administratorPath(binary, true) && administratorPath(cli, true) &&
        lstatSync(launcher).uid === 0 && realpathSync.native(launcher) === cli) {
      accessSync(binary, constants.X_OK);
      accessSync(cli, constants.X_OK);
      return { binary, pkg, owner: 0 };
    }
  } catch { /* The official installer is optional. */ }
  // On Apple Silicon, a Homebrew npm distribution may be owned by this account.
  // Load its staged JS only inside the offline snapshot, using the app's own
  // executable. Do not grant the process access to Homebrew or its Node binary.
  const runtime = embeddedNode();
  const uid = process.getuid?.();
  if (!runtime || !uid || process.arch !== 'arm64') return;
  const homebrew = '/opt/homebrew/lib/node_modules/npm';
  try {
    const command = '/opt/homebrew/bin/npm';
    if (canonical(homebrew) !== homebrew || realpathSync.native(command) !== join(homebrew,'bin/npm-cli.js') ||
        lstatSync(command).uid !== uid || lstatSync(homebrew).uid !== uid) return;
    for (let path = dirname(homebrew); path !== '/'; path = dirname(path)) {
      const info = lstatSync(path);
      if (!info.isDirectory() || ![0,uid].includes(info.uid) || (info.mode & 0o002) ||
          ((info.mode & 0o020) && info.gid !== 80)) return;
    }
    return { ...runtime, pkg: homebrew, owner: uid };
  } catch { return; }
}

function verificationNpm(scratch: string, draft: string, source: string): ShellRuntime {
  const installed = installedVerificationNpm();
  if (!installed || sameTree(installed.pkg,source) || sameTree(installed.pkg,dirname(scratch)) ||
      dirname(scratch) !== dirname(draft) || scratch.includes(':'))
    throw Error('未找到可隔离的 Node 和 npm 运行环境。');
  // Stage only npm's own program and bundled modules. The sandbox never sees the installed package tree.
  const root = mkdtempSync(join(dirname(scratch), 'npm-'));
  const staged = join(root, 'package');
  let files = 0;
  let bytes = 0;
  cpSync(installed.pkg, staged, {
    recursive: true, force: false, errorOnExist: true,
    filter(path) {
      if (basename(path) === '.bin') return false;
      const info = lstatSync(path);
      if (info.uid !== installed.owner || (info.mode & 0o022) || !(info.isFile() || info.isDirectory()) ||
          (info.isFile() && info.nlink !== 1) ||
          ++files > 10_000 || (bytes += info.size) > 64 * 1024 * 1024)
        throw Error('系统 npm 安装无法安全复制。');
      return true;
    },
  });
  const cli = join(staged, 'bin', 'npm-cli.js');
  accessSync(cli, constants.X_OK);
  const bin = join(root, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(installed.binary, join(bin, 'node'));
  symlinkSync(cli, join(bin, 'npm'));
  // npm rejects one path serving as two config sources. Keep both files empty and read-only.
  for (const name of ['global.npmrc','user.npmrc'])
    writeFileSync(join(root,name),'',{ flag: 'wx', mode: 0o400 });
  return { binary: installed.binary, framework: installed.framework, bin, npm: { root, cli } };
}

function profile(workspace: string, project?: ProjectSandbox, git?: string, developer?: string,
                 runtime?: ShellRuntime): string {
  const ancestors = new Set<string>();
  const linked = project?.linkedGit;
  const linkedFiles = linked ? [
    ...['HEAD', 'index', 'commondir', 'gitdir', 'config.worktree'].map((name) => resolve(linked.admin, name)),
    ...['config', 'packed-refs', 'shallow'].map((name) => resolve(linked.common, name)),
    ...(linked.ref ? [linked.ref] : []),
  ] : [];
  const runtimePaths = runtime ? [runtime.binary, ...(runtime.framework ? [runtime.framework] : []),
    ...(runtime.npm ? [runtime.npm.root] : [])] : [];
  for (const path of [workspace, ...runtimePaths, ...(git ? [git] : []), ...(developer ? [developer] : []), ...linkedFiles]) {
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
    ...(runtime?.npm ? [`  (literal ${JSON.stringify(runtime.npm.cli)})`] : []),
    '  (literal "/bin/sh")',
    ...(git ? [`  (literal ${JSON.stringify(git)})`] : []),
    ...(developer ? [`  (subpath ${JSON.stringify(resolve(developer, 'usr/bin'))})`] : []),
    '  (subpath "/bin")',
    '  (subpath "/usr/bin")',
    '  (subpath "/sbin")',
    '  (subpath "/usr/sbin"))',
    '(allow file-read*',
    '  (subpath (param "WORKSPACE"))',
    ...(runtime ? [`  (literal ${JSON.stringify(runtime.binary)})`] : []),
    ...(runtime?.framework ? [`  (subpath ${JSON.stringify(runtime.framework)})`] : []),
    ...(runtime?.npm ? [`  (subpath ${JSON.stringify(runtime.npm.root)})`] : []),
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
    // system.sb can otherwise expose the system application inventory to project commands.
    '(deny file-read* (subpath "/System/Applications"))',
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
  if (project?.npmBuild && (!project.snapshotOnly || !['npm run build', 'npm run check'].includes(command)))
    throw Error('npm 仅用于受支持的隔离构建复验。');
  const real = workspacePath(workspace);
  const developer = project?.snapshotOnly && !project.npmBuild ? systemBuildTools() : undefined;
  const git = project && !project.snapshotOnly ? systemGit() : undefined;
  const scratch = project ? workspacePath(project.scratch) : real;
  const original = project && workspacePath(project.source);
  if (project && (project.draft !== real || !original || original === real || sameTree(original, real) || sameTree(original, scratch)))
    throw Error('隔离命令的原目录与副本必须分开。');
  const runtime = project?.npmBuild ? verificationNpm(scratch, real, original!) : projectRuntime(project, command);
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
      ...(runtime?.framework ? ['ELECTRON_RUN_AS_NODE=1'] : []),
      ...(runtime?.npm ? [
        'npm_config_offline=true', 'npm_config_update_notifier=false', 'npm_config_script_shell=/bin/sh',
        'npm_config_globalconfig=' + join(runtime.npm.root,'global.npmrc'),
        'npm_config_userconfig=' + join(runtime.npm.root,'user.npmrc'),
        'npm_config_cache=' + join(scratch, 'npm-cache'),
      ] : []),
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
