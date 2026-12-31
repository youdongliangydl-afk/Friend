import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverWorkExtensions, prepareWorkExtension, previewWorkMcp } from '../src/pi/work-extensions';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'friend-ext-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const workspace = join(home, 'project');
  mkdirSync(workspace);
  function file(path: string, body: string, root = workspace) {
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, body);
  }
  const shim = fileURLToPath(new URL('../scripts/friend.mjs', import.meta.url));
  const cli = (...args: string[]) => spawnSync(shim, args, {
    env: { HOME: home, PATH: process.env.PATH }, cwd: workspace, encoding: 'utf8', timeout: 15_000,
  });
  return { home, workspace, file, cli };
}

test('executable shim routes help, project and explicitly selected local extensions from another cwd', t => {
  const { file, home, cli } = fixture(t);
  file('tsconfig.json', '{"extends":"missing-project-base.json"}');
  file('.claude/commands/check.md', '检查 $1 的手机端间距，给出行号。');
  file('.codex/agents/reviewer.toml', 'name = "reviewer"\ndeveloper_instructions = """\n只说 $1 个风险。\n"""');
  file('.claude/commands/check.md', 'personal prompt', home);
  for (const command of ['extensions', 'parallel', 'git']) {
    const usage = cli(command, '--help');
    assert.equal(usage.status, 0, usage.stderr);
    assert.ok(usage.stdout.includes('friend ' + command));
  }
  const found = cli('extensions', 'list', '--json');
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout).entries.map((e: { id: string }) => e.id),
    ['work/claude/command/check', 'work/codex/role/reviewer']);
  assert.match(cli('extensions', 'list', '--local').stdout, /local\/claude\/command\/check/);
  const command = cli('extensions', 'use', 'work/claude/command/check', '--', 'site.css');
  assert.equal(command.status, 0, command.stderr);
  assert.match(command.stdout, /^检查 site\.css 的手机端间距，给出行号。$/mu);
  assert.doesNotMatch(command.stdout, /personal prompt/);
  const role = cli('extensions', 'use', 'work/codex/role/reviewer', '--json', '--', '检查 site.css');
  assert.match(JSON.parse(role.stdout).prompt, /只说 \$1 个风险。[\s\S]*检查 site\.css/);
  assert.equal(existsSync(join(home, '.friend')), false);
});

test('MCP preview strips credentials, avoids unsupported commands and never loads hook scripts', t => {
  const { workspace, file, cli } = fixture(t);
  file('.codex/config.toml', [
    '[mcp_servers.docs]', 'url = "https://demo:secret@example.invalid/mcp?key=secret#secret"',
    'bearer_token_env_var = "DOCS_TOKEN"', '[mcp_servers.docs.http_headers]', 'Authorization = "secret"',
  ].join('\n'));
  file('.mcp.json', JSON.stringify({ mcpServers: {
    disabled: { enabled: false, command: 'npx', args: ['example'] },
    unknown: { command: 'node', args: ['secret.js'] },
    mixed: { type: 'http', url: 'https://example.invalid/mcp', args: ['secret'] },
    stdio: { command: 'npx', args: ['-y', '@example/test@1.0.0'], env: { API_KEY: 'secret' } },
  } }));
  file('.claude-plugin/plugin.json', '{"name":"layout","version":"1.0.0"}');
  file('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ command: 'touch secret' }] } }));
  const listing = cli('extensions', 'list', '--json');
  assert.doesNotMatch(listing.stdout + listing.stderr, /secret|DOCS_TOKEN/);
  assert.match(listing.stdout, /work\/claude-plugin\/plugin\/layout/);
  assert.match(listing.stdout, /work\/claude-settings\/hook\/PreToolUse/);
  const result = cli('extensions', 'mcp-config', 'work/codex/mcp/docs', '--json');
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.deepEqual(preview.config.mcpServers.docs, { type: 'http', url: 'https://example.invalid/mcp' });
  assert.match(preview.review.join(' '), /环境变量及认证请求头未复制/);
  assert.doesNotMatch(result.stdout + result.stderr, /secret|DOCS_TOKEN/);
  assert.equal(existsSync(join(workspace, 'secret')), false);
  for (const name of ['disabled', 'unknown', 'mixed'])
    assert.equal(previewWorkMcp({ workspace }, 'work/project/mcp/' + name).config, undefined);
  const stdio = previewWorkMcp({ workspace }, 'work/project/mcp/stdio');
  assert.deepEqual(stdio.config?.mcpServers.stdio, { type: 'stdio', command: 'npx', args: ['-y', '@example/test@1.0.0'] });
  assert.doesNotMatch(JSON.stringify(stdio), /secret/);
});

test('linked files, malformed sources, shell interpolation and oversized expansion cannot become prompts', async t => {
  const { workspace, home, file, cli } = fixture(t);
  file('.claude/commands/group/shell.md', '查看：!`touch should-not-run`');
  file('.claude/commands/expand.md', '$1 $1 $1 $1 $1');
  file('.claude/commands/ordinary.md', 'no authority', home);
  symlinkSync(join(home, '.claude/commands/ordinary.md'), join(workspace, '.claude/commands/link.md'));
  file('.claude/settings.json', '{"token":"secret"');
  const catalog = await discoverWorkExtensions({ workspace });
  assert.doesNotMatch(JSON.stringify(catalog), /secret/);
  assert.ok(catalog.issues.some(issue => issue.path === '.claude/settings.json'));
  const id = 'work/claude/command/group/shell';
  assert.equal(catalog.entries.find(entry => entry.id === id)?.support, 'inspect-only');
  assert.match(cli('extensions', 'show', id).stdout, /touch should-not-run/);
  await assert.rejects(prepareWorkExtension({ workspace }, id), /Shell 插值/);
  await assert.rejects(prepareWorkExtension({ workspace }, 'work/claude/command/link'));
  await assert.rejects(prepareWorkExtension({ workspace }, 'work/claude/command/expand', ['x'.repeat(40_000)]), /180,000/);
  assert.equal(existsSync(join(workspace, 'should-not-run')), false);
});
