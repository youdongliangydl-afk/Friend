import { createTwoFilesPatch } from 'diff';
// Creates an isolated, reviewable copy of Friend's tracked source at HEAD and
// previews changes inside that copy without touching the real repository.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOP_FILES = new Set(['package.json', 'package-lock.json', 'README.md', '.gitignore', 'tsconfig.json']);
const SCOPE_DIRS = ['src', 'test', 'scripts', 'build'];
const SCOPE_PATHSPECS = [...SCOPE_DIRS, ...TOP_FILES];
const METADATA_NAME = 'pi-source-preview.json';
const MAX_GIT_BUFFER = 512 * 1024 * 1024;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const isHexCommit = (value) => typeof value === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);

export function isInScopePath(path) {
  if (typeof path !== 'string' || !path || path.includes('\0') || path.includes('\\')) return false;
  if (path.startsWith('/') || path.endsWith('/')) return false;
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part === '.git')) return false;
  if (TOP_FILES.has(path)) return true;
  return SCOPE_DIRS.includes(parts[0]) && parts.length > 1;
}

export function manifestDigest(entries) {
  const canonical = [...entries]
    .map(({ path, mode, sha256: hash }) => [path, mode, hash])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(Buffer.from(JSON.stringify(canonical)));
}

const toText = (value) => (typeof value === 'string' ? value : value ? value.toString('utf8') : '');

function gitEnv(extra) {
  const { PATH, HOME, LANG, TMPDIR } = process.env;
  return {
    PATH,
    HOME,
    LANG,
    TMPDIR,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    ...extra,
  };
}

function runGit(cwd, args, { input, encoding = 'utf8', allowFailure = false, env } = {}) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
    encoding,
    input,
    shell: false,
    maxBuffer: MAX_GIT_BUFFER,
    env: gitEnv(env),
  });
  if (result.error) throw new Error('Failed to run git: ' + result.error.message);
  if (!allowFailure && result.status !== 0) {
    const stderr = toText(result.stderr).trim();
    const command = args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? 'command';
    throw new Error(`git ${command} failed${stderr ? ': ' + stderr : ''}`);
  }
  return result;
}

function isSameOrInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function resolveExistingAncestors(target) {
  let current = target;
  const tail = [];
  while (true) {
    let info = null;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    if (info) {
      if (!info.isSymbolicLink() && !info.isDirectory()) {
        throw new Error('Preview path ancestor is not a directory: ' + current);
      }
      const real = await realpath(current);
      const realInfo = await lstat(real);
      if (!realInfo.isDirectory()) {
        throw new Error('Preview path ancestor is not a directory: ' + current);
      }
      return tail.length ? join(real, ...tail.reverse()) : real;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error('Preview path has no existing ancestor: ' + target);
    tail.push(basename(current));
    current = parent;
  }
}

async function findSourceRepo() {
  const result = runGit(process.cwd(), ['rev-parse', '--show-toplevel'], { allowFailure: true });
  const top = result.status === 0 ? result.stdout.trim() : '';
  if (!top) throw new Error('Source repository not found from the current directory.');
  return realpath(top);
}

function resolveSourceHead(repo) {
  const head = runGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  if (!isHexCommit(head)) throw new Error('Source repository HEAD is not a valid commit.');
  return head;
}

function isRepositoryDirty(repo) {
  const result = runGit(repo, ['--no-optional-locks', 'status', '--porcelain']);
  return result.stdout.trim().length > 0;
}

function parseLsTree(buffer) {
  const entries = [];
  for (const record of buffer.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) throw new Error('Invalid git ls-tree output.');
    const header = record.slice(0, tab).split(' ');
    if (header.length !== 3) throw new Error('Invalid git ls-tree output.');
    entries.push({
      mode: header[0],
      type: header[1],
      oid: header[2],
      path: record.slice(tab + 1),
    });
  }
  return entries;
}

// Lists only the in-scope, tracked files at a specific commit. Symlinks and
// unsupported entries in scope are rejected rather than copied or followed.
function readTree(repo, commit) {
  const result = runGit(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...SCOPE_PATHSPECS], {
    encoding: null,
    env: { GIT_LITERAL_PATHSPECS: '1' },
  });
  const entries = [];
  for (const entry of parseLsTree(result.stdout)) {
    if (!isInScopePath(entry.path)) continue;
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
      throw new Error('Source commit contains a symlink or unsupported entry in scope: ' + entry.path);
    }
    if (!isHexCommit(entry.oid)) throw new Error('Invalid git object id for ' + entry.path);
    entries.push({ path: entry.path, mode: entry.mode, oid: entry.oid });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

function readBlobs(repo, oids) {
  const unique = [...new Set(oids)];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const input = Buffer.from(unique.join('\n') + '\n', 'utf8');
  const output = runGit(repo, ['cat-file', '--batch'], { input, encoding: null }).stdout;
  let offset = 0;
  for (const oid of unique) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) throw new Error('Invalid git cat-file output.');
    const header = output.subarray(offset, newline).toString('utf8');
    offset = newline + 1;
    const [gotOid, type, sizeText] = header.split(' ');
    const size = Number(sizeText);
    if (
      gotOid !== oid ||
      type !== 'blob' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size > output.length
    ) {
      throw new Error('Unexpected git object: ' + header);
    }
    blobs.set(oid, output.subarray(offset, offset + size));
    offset += size;
    if (output[offset] !== 0x0a) throw new Error('Invalid git cat-file output.');
    offset += 1;
  }
  return blobs;
}

function rejectMessage(rejected) {
  const shown = rejected.slice(0, 20).join(', ');
  const more = rejected.length > 20 ? ` (+${rejected.length - 20} more)` : '';
  return `Preview copy contains out-of-scope paths or symlinks: ${shown}${more}`;
}

async function recordFile(abs, info) {
  if (info.size > 16 * 1024 * 1024 || info.nlink !== 1) throw Error('Unreviewable file: ' + abs);
  const bytes = await readFile(abs);
  return {
    mode: info.mode & 0o111 ? '100755' : '100644',
    sha256: sha256(bytes),
    bytes: bytes.length,
  };
}

// Walks a preview copy with lstat only. Symlinks are never followed, and any
// path outside the allowed scope is collected as a rejection.
async function collectPreviewFiles(root) {
  const files = new Map();
  const rejected = [];
  async function visit(relDir) {
    const absDir = relDir ? join(root, ...relDir.split('/')) : root;
    const names = (await readdir(absDir)).sort();
    for (const name of names) {
      const rel = relDir ? relDir + '/' + name : name;
      if (!relDir && name === '.git') continue;
      if (name === '.git') {
        rejected.push(rel + ' (nested .git)');
        continue;
      }
      const abs = join(absDir, name);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) {
        rejected.push(rel + ' (symlink)');
        continue;
      }
      if (!relDir) {
        if (SCOPE_DIRS.includes(name)) {
          if (info.isDirectory()) {
            await visit(rel);
            continue;
          }
          rejected.push(rel + ' (not a directory)');
          continue;
        }
        if (TOP_FILES.has(name)) {
          if (info.isFile()) {
            files.set(rel, await recordFile(abs, info));
            continue;
          }
          rejected.push(rel + ' (not a regular file)');
          continue;
        }
        rejected.push(rel + ' (out of scope)');
        continue;
      }
      if (info.isDirectory()) {
        await visit(rel);
        continue;
      }
      if (!info.isFile() || !isInScopePath(rel)) {
        rejected.push(rel + ' (out of scope)');
        continue;
      }
      files.set(rel, await recordFile(abs, info));
    }
  }
  await visit('');
  return { files, rejected };
}

async function ensureNewPreviewTarget(target, repoRoot) {
  if (await pathExists(target)) throw new Error('Preview directory already exists: ' + target);
  const realRepo = await realpath(repoRoot);
  const resolved = await resolveExistingAncestors(target);
  if (
    isSameOrInside(target, repoRoot) ||
    isSameOrInside(target, realRepo) ||
    isSameOrInside(resolved, realRepo)
  ) {
    throw new Error('Preview directory must be outside the source repository: ' + target);
  }
}

async function initializeBaselineGit(target, message) {
  const hooksDir = join(target, '.git', 'no-hooks');
  const baselineEnv = {
    GIT_AUTHOR_NAME: 'Friend Source Preview',
    GIT_AUTHOR_EMAIL: 'preview@friend.invalid',
    GIT_COMMITTER_NAME: 'Friend Source Preview',
    GIT_COMMITTER_EMAIL: 'preview@friend.invalid',
  };
  runGit(target, ['init', '--quiet', '--template=', '--initial-branch=main'], { env: baselineEnv });
  await mkdir(hooksDir, { recursive: true });
  const settings = [
    ['core.hooksPath', hooksDir],
    ['core.autocrlf', 'false'],
    ['core.fsmonitor', 'false'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
    ['protocol.allow', 'never'],
    ['credential.helper', ''],
    ['push.default', 'nothing'],
    ['user.name', 'Friend Source Preview'],
    ['user.email', 'preview@friend.invalid'],
  ];
  for (const [key, value] of settings) runGit(target, ['config', '--local', key, value]);
  const guards = [
    '-c',
    `core.hooksPath=${hooksDir}`,
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'tag.gpgsign=false',
    '-c',
    'protocol.allow=never',
    '-c',
    'user.name=Friend Source Preview',
    '-c',
    'user.email=preview@friend.invalid',
  ];
  runGit(target, [...guards, 'add', '--force', '--all', '--', '.'], { env: baselineEnv });
  runGit(
    target,
    [...guards, 'commit', '--quiet', '--allow-empty', '--no-verify', '--no-gpg-sign', '-m', message],
    { env: baselineEnv },
  );
  const commit = runGit(target, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  if (!isHexCommit(commit)) throw new Error('Baseline commit could not be verified.');
  if (runGit(target, ['status', '--porcelain']).stdout.trim()) {
    throw new Error('Baseline working tree is not clean after commit.');
  }
  if (runGit(target, ['remote']).stdout.trim()) {
    throw new Error('Baseline repository must not have remotes.');
  }
  if (runGit(target, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim() !== commit) {
    throw new Error('Baseline commit identity mismatch.');
  }
  return commit;
}

export async function createPreview(targetArg) {
  if (typeof targetArg !== 'string' || !isAbsolute(targetArg)) {
    throw new Error('Preview directory must be an absolute path.');
  }
  const target = resolve(targetArg);
  if (basename(target) === '.git') throw new Error('Preview directory cannot be named .git.');
  const repoRoot = await findSourceRepo();
  await ensureNewPreviewTarget(target, repoRoot);
  const sourceHead = resolveSourceHead(repoRoot);
  const sourceDirty = isRepositoryDirty(repoRoot);
  const tree = readTree(repoRoot, sourceHead);
  const blobs = readBlobs(
    repoRoot,
    tree.map((entry) => entry.oid),
  );
  const entries = tree
    .map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      oid: entry.oid,
      sha256: sha256(blobs.get(entry.oid)),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const baselineHash = manifestDigest(entries);
  let created = false;
  try {
    await mkdir(dirname(target), { recursive: true });
    await mkdir(target, { mode: 0o700 });
    created = true;
    for (const entry of entries) {
      const dest = join(target, ...entry.path.split('/'));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, blobs.get(entry.oid), { flag: 'wx' });
      await chmod(dest, entry.mode === '100755' ? 0o755 : 0o644);
    }
    const working = await collectPreviewFiles(target);
    if (working.rejected.length) throw new Error(rejectMessage(working.rejected));
    const workingEntries = [...working.files].map(([path, info]) => ({
      path,
      mode: info.mode,
      sha256: info.sha256,
    }));
    if (workingEntries.length !== entries.length || manifestDigest(workingEntries) !== baselineHash) {
      throw new Error('Baseline copy verification failed.');
    }
    const baselineCommit = await initializeBaselineGit(target, `Source baseline ${sourceHead}`);
    const metadata = {
      tool: 'pi-source-preview',
      version: 1,
      sourceRoot: repoRoot,
      sourceHead,
      sourceDirty,
      baselineCommit,
      baselineHash,
      files: entries,
    };
    await writeFile(join(target, '.git', METADATA_NAME), JSON.stringify(metadata, null, 2) + '\n');
    return { target, sourceHead, sourceDirty, baselineCommit, baselineHash, fileCount: entries.length };
  } catch (error) {
    if (created) {
      try {
        await rm(target, { recursive: true, force: true });
      } catch {
        // Preserve the original failure.
      }
    }
    throw error;
  }
}

// All git commands during review run in the caller's trusted source checkout.
// Nothing in the editable copy, including .git/config, is invoked or trusted as a source path.
export async function diffPreview(copyArg) {
  const repo = await findSourceRepo();
  const copyPath = await realpath(copyArg);
  if (isSameOrInside(copyPath, repo) || isSameOrInside(repo, copyPath))
    throw Error('Expected an independent preview.');
  const gitDir = join(copyPath, '.git'),
    metadataPath = join(gitDir, METADATA_NAME);
  if (!(await lstat(gitDir)).isDirectory()) throw Error('Invalid preview git directory');
  const meta = await lstat(metadataPath);
  if (!meta.isFile() || meta.nlink !== 1 || meta.size > 4 * 1024 * 1024) throw Error('Invalid baseline');
  const { sourceRoot, sourceHead, baselineHash } = JSON.parse(await readFile(metadataPath, 'utf8'));
  if (
    sourceRoot !== repo ||
    !isHexCommit(sourceHead) ||
    runGit(repo, ['merge-base', '--is-ancestor', sourceHead, 'HEAD'], { allowFailure: true }).status !== 0
  )
    throw Error('Preview baseline must belong to this checkout.');
  const tree = readTree(repo, sourceHead);
  const blobs = readBlobs(
    repo,
    tree.map((e) => e.oid),
  );
  const original = new Map(tree.map((e) => [e.path, { ...e, sha256: sha256(blobs.get(e.oid)) }]));
  if (manifestDigest(original.values()) !== baselineHash) throw Error('Invalid preview baseline hash.');
  const { files, rejected } = await collectPreviewFiles(copyPath);
  if (rejected.length) throw Error(rejectMessage(rejected));
  const lines = ['Baseline source HEAD: ' + sourceHead];
  if (isRepositoryDirty(repo))
    lines.push('Local uncommitted changes excluded. Comparing with recorded HEAD.');
  const counts = { M: 0, A: 0, D: 0 };
  for (const name of [...new Set([...original.keys(), ...files.keys()])].sort()) {
    const old = original.get(name),
      cur = files.get(name);
    if (cur && old?.mode === cur.mode && old?.sha256 === cur.sha256) continue;
    const status = !old ? 'A' : cur ? 'M' : 'D';
    counts[status]++;
    lines.push(status + ' ' + name);
    const before = old ? blobs.get(old.oid) : Buffer.alloc(0);
    const after = cur ? await readFile(join(copyPath, name)) : Buffer.alloc(0);
    if (cur && sha256(after) !== cur.sha256) throw Error('File changed during review');
    if (before.includes(0) || after.includes(0) || before.length + after.length > 1024 * 1024) {
      lines.push('Binary or large file, inspect separately.');
      continue;
    }
    const patch = createTwoFilesPatch(name, name, before.toString(), after.toString(), '', '', {
      context: 3,
      timeout: 500,
    });
    lines.push(patch ?? 'Large diff, inspect separately.');
  }
  if (!counts.A && !counts.M && !counts.D) lines.push('No capability changes.');
  lines.push('Summary: ' + counts.M + ' modified, ' + counts.A + ' added, ' + counts.D + ' deleted');
  return { lines };
}

async function main(argv) {
  const [command, target, ...rest] = argv;
  if (command === 'create') {
    if (!target || rest.length) {
      throw new Error('Usage: node scripts/pi-source-preview.mjs create <absolute-new-directory>');
    }
    const result = await createPreview(target);
    console.log(`Created source preview: ${result.target}`);
    console.log(`Source HEAD: ${result.sourceHead} (${result.fileCount} tracked files)`);
    if (result.sourceDirty) {
      console.log(
        `Note: source repository has uncommitted changes; baseline uses HEAD ${result.sourceHead} and excludes them.`,
      );
    }
    console.log(`Baseline commit: ${result.baselineCommit}`);
    console.log(`Baseline SHA-256: ${result.baselineHash}`);
    return;
  }
  if (command === 'diff') {
    if (!target || rest.length) {
      throw new Error('Usage: node scripts/pi-source-preview.mjs diff <preview-directory>');
    }
    const result = await diffPreview(target);
    console.log(result.lines.join('\n'));
    return;
  }
  throw new Error('Usage: node scripts/pi-source-preview.mjs <create|diff> <directory>');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error('pi-source-preview: ' + (error && error.message ? error.message : String(error)));
    process.exitCode = 1;
  });
}
