import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

/** Compare the working bytes, index and HEAD directly. These reads avoid hooks, filters and index writes. */
export function trackedFileIsClean(workspace: string, path: string): boolean {
  try {
    const run = (...args: string[]) => execFileSync('/usr/bin/git', [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null', '-C', workspace, ...args,
    ], {
      encoding: 'utf8',
      timeout: 750,
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' },
    }).trim();
    const project = realpathSync.native(run('rev-parse', '--show-toplevel'));
    if (project !== workspace) return false;
    const entry = /^([0-7]{6}) ([a-f0-9]{40,64}) 0\t([^\0]+)\0$/.exec(run('ls-files', '--stage', '-z', '--', path));
    const head = /^([0-7]{6}) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(run('ls-tree', '-z', 'HEAD', '--', path));
    if (!entry || !head || entry[1] !== head[1] || entry[2] !== head[2] || entry[3] !== path || head[3] !== path)
      return false;
    const info = lstatSync(join(workspace, path));
    return info.isFile() && (info.mode & 0o100 ? '100755' : '100644') === entry[1] &&
      run('hash-object', '--no-filters', '--', path) === head[2];
  } catch {
    return false;
  }
}
