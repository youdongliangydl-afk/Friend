import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPiSettings } from '../src/pi/settings';

const fakeStorage = {
  isAsyncEncryptionAvailable: async () => false,
  async encryptStringAsync(): Promise<never> {
    throw new Error('unexpected key storage access');
  },
  async decryptStringAsync(): Promise<never> {
    throw new Error('unexpected key storage access');
  },
};

function skill(dir: string, name: string, body: string) {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  const file = join(path, 'SKILL.md');
  writeFileSync(file, `---\nname: ${name}\ndescription: fixture description\n---\n${body}\n`);
  return file;
}

test('Pi installs only selected Skills, preserves concurrent installations and rejects a conflicting package', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-resources-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const inputDir = join(dataDir, 'source');
  const first = skill(inputDir, 'first-skill', 'First instructions');
  const second = skill(inputDir, 'second-skill', 'Second instructions');
  const ignored = skill(inputDir, 'unselected-skill', 'Unselected instructions');
  const conflict = skill(join(dataDir, 'other'), 'first-skill', 'Unexpected instructions');
  const link = join(inputDir, 'linked-skill');
  symlinkSync(join(inputDir, 'first-skill'), link, 'dir');
  let changes = 0;
  const start = () =>
    createPiSettings(
      dataDir,
      () => {
        changes++;
      },
      { env: {}, safeStorage: fakeStorage },
    );
  const settings = start();
  t.after(() => settings.close());
  await Promise.all([
    settings.act({ type: 'resource', op: 'installSkill', value: first }),
    settings.act({ type: 'resource', op: 'installSkill', value: second }),
  ]);
  assert.deepEqual(settings.get().resources, { skills: ['first-skill', 'second-skill'], servers: [] });
  assert.equal(changes, 2);
  const installed = settings.resources().skills!;
  assert.equal(installed[0].instructions, 'First instructions');
  assert.equal(installed[0].scope, 'global');
  assert.equal(installed[0].enabled, true);
  assert.match(installed[0].sha256, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(
    JSON.stringify(settings.get()),
    /First instructions|unselected-skill|Second instructions/,
  );
  assert.ok(readFileSync(ignored, 'utf8').includes('Unselected instructions'));
  await assert.rejects(settings.act({ type: 'resource', op: 'installSkill', value: conflict }), /同名/);
  await assert.rejects(
    settings.act({ type: 'resource', op: 'installSkill', value: join(link, 'SKILL.md') }),
    /Skill 文件夹/,
  );
  await assert.rejects(settings.act({ type: 'resource', op: 'installSkill', value: 'SKILL.md' }), /实际/);
  await settings.act({ type: 'resource', op: 'removeSkill', value: 'second-skill' });
  assert.equal(changes, 3);
  await settings.close();

  const restarted = start();
  t.after(() => restarted.close());
  assert.deepEqual(restarted.get().resources, { skills: ['first-skill'], servers: [] });
  assert.deepEqual(restarted.resources().skills, installed.slice(0, 1));
  assert.equal(statSync(join(dataDir, 'pi-settings', 'resources', 'skills.sqlite')).mode & 0o777, 0o600);
});

test('Pi global MCP settings never read project or legacy configs, never expose secrets, and replace atomically', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-mcp-settings-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const legacy = join(dataDir, 'mcp.json');
  const project = join(dataDir, '.friend');
  mkdirSync(project);
  writeFileSync(legacy, JSON.stringify({ mcpServers: { legacy: { command: 'must-not-run' } } }));
  writeFileSync(
    join(project, 'mcp.json'),
    JSON.stringify({ mcpServers: { project: { command: 'must-not-run' } } }),
  );
  let changes = 0;
  const start = () =>
    createPiSettings(
      dataDir,
      () => {
        changes++;
      },
      { env: {}, safeStorage: fakeStorage },
    );
  const settings = start();
  t.after(() => settings.close());
  assert.deepEqual(settings.resources(), {});
  const config = JSON.stringify({
    mcpServers: {
      trusted: { command: 'fixture-command', env: { TOKEN: 'fixture-mcp-secret' }, readOnlyTools: ['read'] },
      disabled: { enabled: false, command: 'must-not-run' },
    },
  });
  await settings.act({ type: 'resource', op: 'saveMcp', value: config });
  assert.deepEqual(settings.get().resources, { skills: [], servers: ['trusted'] });
  assert.doesNotMatch(
    JSON.stringify(settings.get()),
    /fixture-mcp-secret|fixture-command|TOKEN|legacy|project|disabled/,
  );
  assert.deepEqual(settings.resources().mcpServers, [
    {
      name: 'trusted',
      source: 'global',
      exposure: 'deferred',
      readOnlyTools: ['read'],
      transport: { type: 'stdio', command: 'fixture-command', env: { TOKEN: 'fixture-mcp-secret' } },
    },
  ]);
  await assert.rejects(
    settings.act({ type: 'resource', op: 'saveMcp', value: '"bad secret fixture-mcp-secret' }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /fixture-mcp-secret/);
      return true;
    },
  );
  assert.deepEqual(settings.get().resources?.servers, ['trusted']);
  assert.equal(changes, 1);
  const mcpFile = join(dataDir, 'pi-settings', 'resources', 'mcp.json');
  assert.equal(statSync(mcpFile).mode & 0o777, 0o600);
  assert.match(readFileSync(mcpFile, 'utf8'), /fixture-mcp-secret/);
  await settings.close();
  const restarted = start();
  t.after(() => restarted.close());
  assert.deepEqual(restarted.get().resources?.servers, ['trusted']);
  await Promise.all([
    restarted.act({
      type: 'resource',
      op: 'saveMcp',
      value: JSON.stringify({ mcpServers: { replacement: { url: 'https://example.com/mcp' } } }),
    }),
    restarted.act({ type: 'resource', op: 'saveMcp', value: '{"mcpServers":{}}' }),
  ]);
  assert.deepEqual(restarted.resources(), {});
  assert.match(readFileSync(legacy, 'utf8'), /must-not-run/);
  assert.equal(changes, 3);
});


test('resource testMcp reports server connection status and hides header secrets', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pi-mcp-probe-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('./pi-mcp-fixture-server.mjs', import.meta.url));
  const http = createServer((request, response) => {
    response
      .writeHead(401, { 'content-type': 'text/plain' })
      .end('attempt 1 token probe-secret-value ' + request.url);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp?token=url-secret-123456`;
  const inherited = process.env.MCP_PROBE_INHERITED_SECRET;
  process.env.MCP_PROBE_INHERITED_SECRET = 'inherited-secret-123456';
  t.after(() => {
    if (inherited === undefined) delete process.env.MCP_PROBE_INHERITED_SECRET;
    else process.env.MCP_PROBE_INHERITED_SECRET = inherited;
  });
  const settings = createPiSettings(dataDir, () => undefined, { env: {}, safeStorage: fakeStorage });
  t.after(() => settings.close());
  await settings.act({
    type: 'resource',
    op: 'saveMcp',
    value: JSON.stringify({
      mcpServers: {
        probe: { command: process.execPath, args: [fixture] },
        broken: { command: '/definitely/missing/friend-mcp' },
        leaky: { url, headers: { Authorization: 'Bearer probe-secret-value', 'X-Debug': '1' } },
        envleak: {
          command: process.execPath,
          args: [
            '-e',
            "console.error('ENV=' + (process.env.MCP_PROBE_INHERITED_SECRET ?? 'absent')); process.exit(1)",
          ],
        },
        argsleak: {
          command: process.execPath,
          args: ['-e', "console.error(process.argv.join(' ')); process.exit(1)", '--', '--api-key', 'arg-secret-123456'],
        },
      },
    }),
  });
  const result = await settings.act({ type: 'resource', op: 'testMcp' });
  const byName = Object.fromEntries((result.mcp ?? []).map((item) => [item.name, item]));
  assert.equal(byName.probe?.status, 'connected');
  assert.equal(byName.probe?.toolCount, 3);
  assert.equal(byName.broken?.status, 'failed');
  assert.equal(byName.leaky?.status, 'failed');
  assert.match(JSON.stringify(result), /已隐藏/);
  assert.doesNotMatch(JSON.stringify(result), /probe-secret-value|url-secret-123456|arg-secret-123456|inherited-secret-123456/);
  assert.match(byName.envleak?.error ?? '', /absent/);
  assert.match(byName.leaky?.error ?? '', /attempt 1/);
  assert.match(byName.argsleak?.error ?? '', /\[已隐藏\]/);
  assert.match(result.message ?? '', /已测试 5 个 MCP 服务：1 个连接成功，4 个失败/);
  await settings.act({ type: 'resource', op: 'saveMcp', value: '{"mcpServers":{}}' });
  const empty = await settings.act({ type: 'resource', op: 'testMcp' });
  assert.deepEqual(empty.mcp, []);
});
