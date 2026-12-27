import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedShell } from '../src/tools/mac-isolation';

const darwin = process.platform === 'darwin';
const roots: string[] = [];

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-env-')));
  roots.push(root);
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(workspace);
  mkdirSync(outside);
  return { root, workspace, outside };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('isolatedShell environment', () => {
  it('能执行项目命令，但不能列出系统应用清单', () => {
    if (!darwin) return;
    const { workspace } = fixture();
    const run = (command: string) => {
      const { file, args } = isolatedShell(workspace, command);
      return spawnSync(file, args, { cwd: workspace, stdio: 'ignore' }).status;
    };
    assert.equal(run('/usr/bin/true && /bin/ls -A .'), 0);
    assert.equal(run('/bin/ls -A /System/Applications'), 1);
  });

  it('清空继承环境，不传递宿主凭据与 HOME/TMPDIR', () => {
    if (!darwin) return;
    const { workspace, outside } = fixture();
    const secret = 'sk-test-secret-value-1234567890';
    // 模拟调用方忘记过滤环境，直接继承宿主环境。
    const { file, args } = isolatedShell(workspace, '/usr/bin/env');
    const result = spawnSync(file, args, {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: outside,
        TMPDIR: outside,
        LANG: 'C',
        OPENAI_API_KEY: secret,
        ANTHROPIC_API_KEY: secret,
        AWS_SECRET_ACCESS_KEY: secret,
        SSH_AUTH_SOCK: join(outside, 'agent.sock'),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(secret));
    assert.ok(!result.stdout.includes(outside));
    const lines = result.stdout.split('\n');
    assert.ok(lines.includes(`HOME=${workspace}`));
    assert.ok(lines.includes(`TMPDIR=${workspace}`));
    assert.ok(lines.includes('PATH=/usr/bin:/bin:/usr/sbin:/sbin'));
    assert.ok(lines.includes('LANG=en_US.UTF-8'));
    assert.ok(!lines.some((line) => line.startsWith('OPENAI_API_KEY=')));
    assert.ok(!lines.some((line) => line.startsWith('ANTHROPIC_API_KEY=')));
    assert.ok(!lines.some((line) => line.startsWith('AWS_SECRET_ACCESS_KEY=')));
    assert.ok(!lines.some((line) => line.startsWith('SSH_AUTH_SOCK=')));
  });

  it('TMPDIR 固定在工作区内，宿主 TMPDIR 不被写入', () => {
    if (!darwin) return;
    const { workspace, outside } = fixture();
    const { file, args } = isolatedShell(workspace, 'printf ok > "$TMPDIR/probe.txt" && cat "$TMPDIR/probe.txt"');
    const result = spawnSync(file, args, {
      cwd: workspace,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: outside, TMPDIR: outside, LANG: 'en_US.UTF-8' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'ok');
    assert.equal(existsSync(join(workspace, 'probe.txt')), true);
    assert.equal(existsSync(join(outside, 'probe.txt')), false);
  });
});
