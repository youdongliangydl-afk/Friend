import { runWorkGit, type WorkGitRequest } from '../pi/work-git.js';

const usage = `Usage: friend git [--cwd <worktree-root>] [--allow-hooks] <command>

  status
  diff [--base <ref>] [--path <file>]
  branches
  worktrees
  branch-create <name> [--from <ref>]
  branch-switch <name>
  worktree-add <path> [--branch <name> | [--new-branch <name>] [--from <ref>]]
  stage -- <file> [<file> ...]
  unstage -- <file> [<file> ...]
  commit --message <message>
  push <remote> <branch>`;

function options(args: string[], names: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = args.slice(index, index + 2);
    if (!names.includes(name) || result.has(name) || !value || value.startsWith('--')) throw new Error('Invalid Git command arguments.');
    result.set(name, value);
  }
  return result;
}

function operand(value: string | undefined): string {
  if (!value || value.startsWith('-')) throw new Error('Provide a Git command argument.');
  return value;
}

function parse(command: string | undefined, args: string[]): WorkGitRequest {
  switch (command) {
    case 'status':
    case 'branches':
    case 'worktrees':
      options(args, []);
      return { op: command };
    case 'diff': {
      const flags = options(args, ['--base', '--path']);
      return { op: command, base: flags.get('--base'), path: flags.get('--path') };
    }
    case 'branch-create': {
      const [name, ...rest] = args;
      return { op: command, name: operand(name), from: options(rest, ['--from']).get('--from') };
    }
    case 'branch-switch':
      if (args.length === 1) return { op: command, name: operand(args[0]) };
      break;
    case 'worktree-add': {
      const [path, ...rest] = args;
      const flags = options(rest, ['--branch', '--new-branch', '--from']);
      return { op: command, path: operand(path), branch: flags.get('--branch'), newBranch: flags.get('--new-branch'), from: flags.get('--from') };
    }
    case 'stage':
    case 'unstage':
      if (args[0] === '--' && args.length > 1) return { op: command, paths: args.slice(1) };
      break;
    case 'commit':
      if (args.length === 2 && args[0] === '--message') return { op: command, message: args[1] };
      break;
    case 'push':
      if (args.length === 2) return { op: command, remote: operand(args[0]), branch: operand(args[1]) };
      break;
  }
  throw new Error('Invalid Git command arguments.');
}

export async function runGit(args: string[]): Promise<number> {
  if (!args.length || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  let workspace = process.cwd();
  let request: WorkGitRequest;
  try {
    if (args[0] === '--cwd') {
      workspace = operand(args[1]);
      args = args.slice(2);
    }
    const allowHooks = args[0] === '--allow-hooks';
    if (allowHooks) args = args.slice(1);
    request = parse(args[0], args.slice(1));
    if (allowHooks) {
      if (request.op === 'status' || request.op === 'diff' || request.op === 'branches' || request.op === 'worktrees' ||
          request.op === 'history' || request.op === 'commit-diff' || request.op === 'push-preview') {
        throw new Error('Git hooks apply only to write commands.');
      }
      request.allowHooks = true;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage}\n`);
    return 2;
  }
  const result = await runWorkGit(workspace, request);
  if (!result.ok) {
    process.stderr.write(`${result.message}\n`);
    return result.code === 'invalid-request' ? 2 : 1;
  }
  // A machine-readable status can be piped to logs. Only the local desktop
  // review needs hook script bodies. CLI authorization lists hook names.
  if (result.op === 'status') delete result.status.hooks;
  if (result.op === 'diff') delete result.diff.status.hooks;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}
