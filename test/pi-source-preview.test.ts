import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
// @ts-ignore Plain Node ESM developer script intentionally has no declaration file.
import { isInScopePath, manifestDigest } from '../scripts/pi-source-preview.mjs';

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pi-source-preview.mjs');

const testGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Preview Test',
  GIT_AUTHOR_EMAIL: 'preview-test@example.invalid',
  GIT_COMMITTER_NAME: 'Preview Test',
  GIT_COMMITTER_EMAIL: 'preview-test@example.invalid',
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: testGitEnv,
    shell: false,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${String(result.stderr ?? '')}`);
  return String(result.stdout ?? '').trim();
}

function runCli(cwd: string, args: string[]) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: testGitEnv,
    shell: false,
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

async function writeFixture(repo: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

async function makeRepo() {
  const base = await mkdtemp(join(tmpdir(), 'friend-source-preview-'));
  const repo = join(base, 'repo');
  await mkdir(repo, { recursive: true });
  await writeFixture(repo, {
    'src/alpha.ts': 'export const alpha = 1;\n',
    'src/beta.ts': 'export const beta = 2;\n',
    'test/alpha.test.ts': '// alpha test\n',
    'scripts/tool.mjs': 'console.log("tool");\n',
    'build/asset.txt': 'asset\n',
    'package.json': '{"name":"fixture","private":true}\n',
    'package-lock.json': '{"lockfileVersion":3}\n',
    'README.md': '# Fixture\n',
    '.gitignore': 'node_modules/\n',
    'tsconfig.json': '{}\n',
  });
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-gpg-sign', '-m', 'initial']);
  return { base, repo };
}

function cleanup(t: TestContext, base: string) {
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
}

test('scope and manifest helpers reject outside paths', () => {
  assert.equal(isInScopePath('src/a.ts'), true);
  assert.equal(isInScopePath('build/icon.icns'), true);
  assert.equal(isInScopePath('package.json'), true);
  assert.equal(isInScopePath('.gitignore'), true);
  assert.equal(isInScopePath('src'), false);
  assert.equal(isInScopePath('src/../package.json'), false);
  assert.equal(isInScopePath('src/.git/config'), false);
  assert.equal(isInScopePath('docs/readme.md'), false);
  assert.equal(isInScopePath('node_modules/x/index.js'), false);
  assert.equal(isInScopePath('src\\a.ts'), false);

  const a = manifestDigest([
    { path: 'src/b.ts', mode: '100644', sha256: 'bb' },
    { path: 'src/a.ts', mode: '100644', sha256: 'aa' },
  ]);
  const b = manifestDigest([
    { path: 'src/a.ts', mode: '100644', sha256: 'aa' },
    { path: 'src/b.ts', mode: '100644', sha256: 'bb' },
  ]);
  assert.equal(a, b);
  assert.notEqual(
    a,
    manifestDigest([
      { path: 'src/a.ts', mode: '100644', sha256: 'cc' },
      { path: 'src/b.ts', mode: '100644', sha256: 'bb' },
    ]),
  );
});

test('create copies HEAD scope into an isolated clean baseline and ignores dirty files', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);
  const head = git(repo, ['rev-parse', 'HEAD']);

  // Dirty tracked file, untracked in-scope file, and ignored node_modules must not be copied.
  await writeFile(join(repo, 'src/alpha.ts'), 'export const alpha = 999;\n');
  await writeFile(join(repo, 'src/untracked.ts'), 'untracked\n');
  await writeFixture(repo, { 'node_modules/pkg/index.js': 'not copied\n' });

  const copy = join(base, 'preview');
  const result = runCli(repo, ['create', copy]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Source HEAD: [0-9a-f]{40}/);
  assert.match(result.stdout, /uncommitted changes/);
  assert.match(result.stdout, /HEAD/);

  assert.equal(await readFile(join(copy, 'src/alpha.ts'), 'utf8'), 'export const alpha = 1;\n');
  await assert.rejects(readFile(join(copy, 'src/untracked.ts')), /ENOENT/);
  await assert.rejects(readFile(join(copy, 'node_modules/pkg/index.js')), /ENOENT/);
  for (const rel of [
    'src/beta.ts',
    'test/alpha.test.ts',
    'scripts/tool.mjs',
    'build/asset.txt',
    'package.json',
    'package-lock.json',
    'README.md',
    '.gitignore',
    'tsconfig.json',
  ]) {
    assert.ok((await readFile(join(copy, rel))).length >= 0, rel + ' should exist');
  }

  // New isolated git: one baseline commit, clean, no remotes, hooks/GPG/upload disabled.
  assert.equal(git(copy, ['rev-list', '--count', 'HEAD']), '1');
  assert.equal(git(copy, ['status', '--porcelain']), '');
  assert.equal(git(copy, ['remote']), '');
  assert.equal(git(copy, ['config', '--local', 'commit.gpgsign']), 'false');
  assert.equal(git(copy, ['config', '--local', 'tag.gpgsign']), 'false');
  assert.equal(git(copy, ['config', '--local', 'protocol.allow']), 'never');
  assert.match(git(copy, ['config', '--local', 'core.hooksPath']), /no-hooks/);

  // Source repository content and HEAD are untouched.
  assert.equal(await readFile(join(repo, 'src/alpha.ts'), 'utf8'), 'export const alpha = 999;\n');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.equal(git(repo, ['status', '--porcelain']).length > 0, true);
});

test('diff lists modified, added and deleted files without running copy scripts or touching source', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);
  const copy = join(base, 'preview');
  const created = runCli(repo, ['create', copy]);
  assert.equal(created.status, 0, created.stderr);
  const sourceHead = git(repo, ['rev-parse', 'HEAD']);
  const marker = join(base, 'evil-ran.txt');

  await writeFile(join(copy, 'src/alpha.ts'), 'export const alpha = 42;\nexport const extra = 3;\n');
  await writeFile(join(copy, 'src/new-file.ts'), 'export const fresh = true;\n');
  await rm(join(copy, 'test/alpha.test.ts'));
  await writeFile(
    join(copy, 'scripts/evil.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`,
  );

  const result = runCli(repo, ['diff', '../preview']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /M src\/alpha\.ts/);
  assert.match(result.stdout, /A src\/new-file\.ts/);
  assert.match(result.stdout, /A scripts\/evil\.mjs/);
  assert.match(result.stdout, /D test\/alpha\.test\.ts/);
  assert.match(result.stdout, /-export const alpha = 1;/);
  assert.match(result.stdout, /\+export const alpha = 42;/);
  assert.match(result.stdout, /\+export const fresh = true;/);
  assert.match(result.stdout, /Summary: 1 modified, 2 added, 1 deleted/);

  // The copy's script was never executed and the copy itself was not changed by diff.
  await assert.rejects(readFile(marker), /ENOENT/);
  assert.equal(
    await readFile(join(copy, 'src/alpha.ts'), 'utf8'),
    'export const alpha = 42;\nexport const extra = 3;\n',
  );
  assert.equal(await readFile(join(copy, 'test/alpha.test.ts'), 'utf8').catch(() => 'missing'), 'missing');

  // Real repository unchanged.
  assert.equal(git(repo, ['rev-parse', 'HEAD']), sourceHead);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(await readFile(join(repo, 'src/alpha.ts'), 'utf8'), 'export const alpha = 1;\n');
});

test('diff still compares against HEAD when the source repository is dirty', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);
  const copy = join(base, 'preview');
  assert.equal(runCli(repo, ['create', copy]).status, 0);

  // Uncommitted source edits must not appear as capability changes.
  await writeFile(join(repo, 'src/alpha.ts'), '// uncommitted source edit\n');
  await writeFile(join(repo, 'src/untracked.ts'), '// untracked source file\n');
  const result = runCli(repo, ['diff', copy]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No capability changes\./);
  assert.match(result.stdout, /uncommitted changes/);
  assert.match(result.stdout, /HEAD/);
  assert.doesNotMatch(result.stdout, /M src\/alpha\.ts/);
  assert.equal(await readFile(join(repo, 'src/alpha.ts'), 'utf8'), '// uncommitted source edit\n');
});

test('create rejects relative, inside-repository, symlinked-parent and existing targets', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);

  const relative = runCli(repo, ['create', 'preview-relative']);
  assert.notEqual(relative.status, 0);
  assert.match(relative.stderr, /absolute/i);
  await assert.rejects(readFile(join(repo, 'preview-relative')), /ENOENT/);

  for (const target of [join(repo, 'inside-preview'), join(repo, 'src', '..', 'inside-preview')]) {
    const inside = runCli(repo, ['create', target]);
    assert.notEqual(inside.status, 0);
    assert.match(inside.stderr, /outside the source repository/i);
    await assert.rejects(readFile(target), /ENOENT/);
  }

  const existing = join(base, 'existing');
  await mkdir(existing);
  await writeFile(join(existing, 'keep.txt'), 'keep\n');
  const collide = runCli(repo, ['create', existing]);
  assert.notEqual(collide.status, 0);
  assert.match(collide.stderr, /already exists/i);
  assert.equal(await readFile(join(existing, 'keep.txt'), 'utf8'), 'keep\n');

  const link = join(base, 'repo-link');
  await symlink(join(repo, 'src'), link);
  const viaLink = runCli(repo, ['create', join(link, 'preview')]);
  assert.notEqual(viaLink.status, 0);
  assert.match(viaLink.stderr, /outside the source repository/i);
  await assert.rejects(readFile(join(repo, 'src/preview')), /ENOENT/);
});

test('create refuses a symlink tracked in source HEAD', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);
  await symlink('alpha.ts', join(repo, 'src', 'link.ts'));
  git(repo, ['add', 'src/link.ts']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-gpg-sign', '-m', 'link']);
  const copy = join(base, 'preview-link');
  const result = runCli(repo, ['create', copy]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlink|unsupported/i);
  await assert.rejects(readFile(join(copy, 'src/alpha.ts')), /ENOENT/);
});

test('diff rejects out-of-scope files, symlinks and tampered baseline metadata', async (t) => {
  const { base, repo } = await makeRepo();
  cleanup(t, base);
  const copy = join(base, 'preview');
  assert.equal(runCli(repo, ['create', copy]).status, 0);

  const wrong = runCli(base, ['diff', copy]);
  assert.notEqual(wrong.status, 0);
  const clean = runCli(repo, ['diff', copy]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No capability changes\./);

  const secret = join(copy, 'secret.txt');
  await writeFile(secret, 'out of scope\n');
  const outside = runCli(repo, ['diff', copy]);
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /out-of-scope|scope/i);
  await rm(secret);

  const link = join(copy, 'src', 'link.ts');
  await symlink(join(copy, 'src', 'alpha.ts'), link);
  const linked = runCli(repo, ['diff', copy]);
  assert.notEqual(linked.status, 0);
  assert.match(linked.stderr, /symlink/i);
  await rm(link);

  const metadataPath = join(copy, '.git', 'pi-source-preview.json');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  metadata.baselineHash = '0'.repeat(64);
  await writeFile(metadataPath, JSON.stringify(metadata));
  const tampered = runCli(repo, ['diff', copy]);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /baseline/i);
});
