import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedShell } from '../src/tools/mac-isolation';

const darwin = process.platform === 'darwin';
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const roots: string[] = [];

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-sandbox-')));
  roots.push(root);
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(workspace);
  mkdirSync(outside);
  return { root, workspace, outside };
}

function run(workspace: string, command: string) {
  const { file, args } = isolatedShell(workspace, command);
  return spawnSync(file, args, {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: workspace,
      TMPDIR: workspace,
      LANG: 'en_US.UTF-8',
    },
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('isolatedShell', () => {
  it('在非 macOS 上明确抛错', () => {
    if (darwin) return;
    assert.throws(() => isolatedShell(tmpdir(), 'echo ok'), /仅支持 macOS/);
  });

  it('拒绝根目录、HOME、符号链接与非法工作区', () => {
    if (!darwin) return;
    const { root, workspace } = fixture();
    const link = join(root, 'link');
    symlinkSync(workspace, link);
    const file = join(root, 'file');
    writeFileSync(file, 'x');

    assert.throws(() => isolatedShell('/', 'echo ok'));
    assert.throws(() => isolatedShell(homedir(), 'echo ok'));
    assert.throws(() => isolatedShell(link, 'echo ok'));
    assert.throws(() => isolatedShell('relative/workspace', 'echo ok'));
    assert.throws(() => isolatedShell(join(root, 'missing'), 'echo ok'));
    assert.throws(() => isolatedShell(file, 'echo ok'));
  });

  it('只组装参数化 profile，并用 /bin/sh -c 包装命令', () => {
    if (!darwin) return;
    const { workspace } = fixture();
    const command = 'echo "$HOME"';
    const result = isolatedShell(workspace, command);

    assert.deepEqual(result.file, '/usr/bin/sandbox-exec');
    assert.deepEqual(result.args.slice(-3), ['/bin/sh', '-c', command]);
    assert.deepEqual(result.args[0], '-D');
    assert.deepEqual(result.args[1], `WORKSPACE=${workspace}`);
    assert.deepEqual(result.args[2], '-p');
    const profile = result.args[3];
    assert.ok(profile.includes('(deny default)'));
    assert.ok(profile.includes('(deny network*)'));
    assert.ok(profile.includes('(deny appleevent-send)'));
    assert.ok(profile.includes('(subpath (param "WORKSPACE"))'));
    assert.ok(!profile.includes(workspace));
  });

  it('运行命令时只允许工作区内读写', () => {
    if (!darwin) return;
    const { workspace, outside } = fixture();
    writeFileSync(join(workspace, 'inside.txt'), 'inside-data\n');
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n');

    const read = run(workspace, `cat ${quote(join(workspace, 'inside.txt'))}`);
    assert.deepEqual(read.status, 0);
    assert.deepEqual(read.stdout, 'inside-data\n');

    const write = run(workspace, `echo written > ${quote(join(workspace, 'new.txt'))}`);
    assert.deepEqual(write.status, 0);
    assert.deepEqual(readFileSync(join(workspace, 'new.txt'), 'utf8'), 'written\n');

    const readOutside = run(workspace, `cat ${quote(join(outside, 'secret.txt'))}`);
    assert.notDeepEqual(readOutside.status, 0);
    assert.ok(!(readOutside.stdout + readOutside.stderr).includes('outside-secret'));

    const writeOutside = run(workspace, `echo leak > ${quote(join(outside, 'leak.txt'))}`);
    assert.notDeepEqual(writeOutside.status, 0);
    assert.deepEqual(existsSync(join(outside, 'leak.txt')), false);

    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link.txt'));
    const escape = run(workspace, `cat ${quote(join(workspace, 'link.txt'))}`);
    assert.notDeepEqual(escape.status, 0);
    assert.ok(!(escape.stdout + escape.stderr).includes('outside-secret'));

    const basic = run(workspace, '/bin/echo ok && /bin/ls -1');
    assert.deepEqual(basic.status, 0);
    assert.ok(basic.stdout.includes('ok'));
    assert.ok(basic.stdout.includes('inside.txt'));
  });
});
