import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import type { WorkGitErrorCode } from './work-git-contract.js';

export class WorkGitError extends Error {
  constructor(readonly code: WorkGitErrorCode, message: string) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new WorkGitError('invalid-request', message);
}

const environment = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'PATHEXT',
  'TMPDIR', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'TERM', 'GPG_TTY', 'SSH_AUTH_SOCK', 'SSH_ASKPASS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS',
];

export const maxGitOutput = 32 * 1024 * 1024;

export function redactGitOutput(value: string): string {
  return value.replace(/([a-z]+:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/([a-z]+:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1[redacted]');
}

// A status refresh can otherwise run a configured clean/process filter. Fail
// closed on files that actually need one, without breaking unrelated repos
// on machines where a global Git LFS driver is installed.
const filterOptions = new AsyncLocalStorage<string[]>();
export async function withLocalFilters<T>(root: string, action: () => Promise<T>): Promise<T> {
  const keys = await gitText(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], [0, 1]);
  const names = new Set(keys.split('\0').filter(Boolean).map(key => key.slice(0, key.lastIndexOf('.'))));
  const args = [...names].flatMap(name => ['-c', name + '.clean=', '-c', name + '.smudge=', '-c', name + '.process=', '-c', name + '.required=true']);
  return filterOptions.run(args, action);
}

type GitOptions = { hooksPath?: string; transport?: boolean };
export function git(root: string, args: string[], accepted = [0], options: GitOptions = {}): Promise<{ stdout: Buffer; stderr: string; code: number }> {
  const env = Object.fromEntries(environment.map(name => [name, process.env[name]]));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' });
  const pushing = options.transport === true;
  env.GIT_ALLOW_PROTOCOL = pushing ? 'file:https:http:git:ssh' : '';
  const detached = process.platform !== 'win32';
  const inspectSettings = args[0] === 'config' || args[0] === 'rev-parse';
  return new Promise((resolve, reject) => {
    const child = spawn('git', [
      '--no-pager', '--no-optional-locks', '--literal-pathspecs',
      '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
      ...(inspectSettings ? [] : ['-c', 'core.hooksPath=' + (options.hooksPath ?? '/dev/null'), ...(filterOptions.getStore() ?? [])]),
      '-C', root, ...args,
    ], { env, detached, stdio: ['ignore', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    const timer = setTimeout(() => stop(pushing ?
      'Git push timed out. Check the destination branch before retrying.' : 'Git did not finish in time.'), pushing ? 120_000 : 30_000);

    function stop(message: string): void {
      failed = true;
      clearTimeout(timer);
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The process may have exited before the signal was sent.
      }
      reject(new WorkGitError('git-failed', message));
    }

    function collect(target: Buffer[], chunk: Buffer): void {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > maxGitOutput) stop('Git output exceeds the 32 MiB limit.');
      else target.push(chunk);
    }

    child.stdout.on('data', (chunk: Buffer) => collect(output, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(errors, chunk));
    child.once('error', error => {
      clearTimeout(timer);
      reject(new WorkGitError('git-failed', error.message));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (failed) return;
      const stdout = Buffer.concat(output);
      const stderr = redactGitOutput(Buffer.concat(errors).toString('utf8').trim());
      if (code === null || !accepted.includes(code)) {
        const details = redactGitOutput([stderr, stdout.toString('utf8').trim()].filter(Boolean).join('\n')).slice(0, 8192);
        reject(new WorkGitError('git-failed', details || `Git exited with ${code ?? 'a signal'}.`));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

export async function gitText(root: string, args: string[], accepted?: number[]): Promise<string> {
  const { stdout } = await git(root, args, accepted);
  return stdout.toString('utf8');
}

export const gitLine = (line: string): string => line.replace(/\r?\n$/, '');
export const localBranch = (ref: string): string => ref.replace(/^refs\/heads\//, '');

export async function commitRef(root: string, name: string): Promise<string> {
  if (!name || name.startsWith('-') || /[\x00-\x20\x7f]/.test(name)) invalid('Provide a commit ID or a Git ref.');
  const format = await git(root, ['check-ref-format', '--allow-onelevel', name], [0, 1]);
  if (format.code) invalid(`Invalid Git ref ${name}.`);
  return gitLine(await gitText(root, ['rev-parse', '--verify', '--end-of-options', `${name}^{commit}`]));
}
