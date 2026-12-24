import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { validShellCommand, validShellCwd } from '../src/contracts';
import { MAX_SKILL_BYTES } from '../src/core/skills';
import { readSkillPackage } from '../src/desktop/skill-package';
import { writeGlobalMcpConfig } from '../src/mcp/config';
import { McpClient, inferReadOnly, mcpFunctionName } from '../src/mcp/client';
import { McpManager } from '../src/mcp/manager';
import type { McpServerConfig } from '../src/mcp/types';
import { PiSchedule } from '../src/pi/schedule';
import { runShell, shellRisk, shellSegments, type ShellOutcome } from '../src/tools/shell';
import { publicWebSettings, readWebSettings, saveWebSettings, webSettingsPath } from '../src/web/config';
import { assertPublicUrl, fetchWebPage, htmlToText, isPrivateAddress, parseWebUrl } from '../src/web/fetch';
import { searchWeb } from '../src/web/search';

function tempDirectory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'friend-skills-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeSkill(directory: string, name: string, description: string, body: string) {
  const path = join(directory, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'SKILL.md'),
    [
      '---',
      `name: ${name}`,
      'description: >-',
      `  ${description}`,
      'allowed-tools: Bash(*) edit_file',
      '---',
      '',
      body,
    ].join('\n'),
  );
  return path;
}

test('imports bounded SKILL.md Markdown with strict YAML metadata and rejects linked sources', (t) => {
  const directory = tempDirectory(t);
  const path = writeSkill(directory, 'review', 'Review scope: plans.', 'Use the review checklist.');
  const file = join(path, 'SKILL.md');
  const skill = readSkillPackage(path);
  assert.equal(skill.description, 'Review scope: plans.');
  assert.equal(skill.instructions, 'Use the review checklist.');
  assert.match(skill.sha256, /^[a-f0-9]{64}$/);
  assert.equal('allowed-tools' in skill, false);

  const alias = join(directory, 'alias');
  symlinkSync(path, alias);
  assert.throws(() => readSkillPackage(alias), /实际的 Skill 文件夹/);
  const other = join(directory, 'other');
  mkdirSync(other);
  const otherFile = join(other, 'SKILL.md');
  symlinkSync(file, otherFile);
  assert.throws(() => readSkillPackage(other), /普通文本文件/);
  rmSync(otherFile);
  linkSync(file, otherFile);
  assert.throws(() => readSkillPackage(path), /普通文本文件/);
  rmSync(otherFile);

  for (const [metadata, reason] of [
    ['name: review\nname: duplicate\ndescription: Valid', /前置字段无效/],
    ['name: [ review\ndescription: Valid', /前置字段无效/],
    ['name: mismatched\ndescription: Valid', /与文件夹同名/],
    ['name: review\ndescription: []', /非空的 description/],
    ['name: review\ndescription: ""', /非空的 description/],
  ] as const) {
    writeFileSync(file, `---\n${metadata}\n---\n\nReview.`);
    assert.throws(() => readSkillPackage(path), reason);
  }
  writeFileSync(file, '\uFEFF---\r\nname: review\r\ndescription: "Review"\r\n---\r\n\r\nBody.\r\n');
  assert.equal(readSkillPackage(path).instructions, 'Body.');
  writeFileSync(file, 'x'.repeat(MAX_SKILL_BYTES + 1));
  assert.throws(() => readSkillPackage(path), /16 KiB/);
});

const fixtureServer = join(import.meta.dirname, 'pi-mcp-fixture-server.mjs');
const stdioConfig = (name: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  name,
  source: 'global',
  exposure: 'deferred',
  transport: { type: 'stdio', command: process.execPath, args: [fixtureServer] },
  ...extra,
});

test('MCP global configuration rejects malformed or unsafe transports before changing the saved config', (t) => {
  const dir = tempDirectory(t);
  const valid = JSON.stringify({
    mcpServers: {
      github: {
        command: 'fixture',
        args: ['--fixture'],
        env: { TOKEN: 'fixture-key' },
        exposure: 'direct',
        readOnlyTools: ['get_issue'],
      },
      docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer fixture' } },
      off: { command: 'noop', enabled: false },
    },
  });
  const servers = writeGlobalMcpConfig(dir, valid);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0].transport, {
    type: 'stdio',
    command: 'fixture',
    args: ['--fixture'],
    env: { TOKEN: 'fixture-key' },
  });
  assert.equal(servers[0].exposure, 'direct');
  assert.deepEqual(servers[0].readOnlyTools, ['get_issue']);
  assert.deepEqual(servers[1].transport, {
    type: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer fixture' },
  });
  const saved = join(dir, 'mcp.json');
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  const original = readFileSync(saved, 'utf8');
  for (const [config, reason] of [
    ['{ nope', /不是合法 JSON/],
    [JSON.stringify({ servers: {} }), /未知顶层字段/],
    [JSON.stringify({ mcpServers: { BadName: { command: 'x' } } }), /不合法/],
    [JSON.stringify({ mcpServers: { ok: { command: 'x', url: 'https://a' } } }), /不能同时配置/],
    [JSON.stringify({ mcpServers: { ok: { url: 'file:///etc/passwd' } } }), /只支持 http 或 https/],
    [JSON.stringify({ mcpServers: { ok: { command: 'x', exposure: 'always' } } }), /deferred 或 direct/],
  ] as const) {
    assert.throws(() => writeGlobalMcpConfig(dir, config), reason);
    assert.equal(readFileSync(saved, 'utf8'), original);
  }
});

test('MCP 客户端：stdio 握手、工具发现、只读判定与调用', async (t) => {
  const client = new McpClient(stdioConfig('github'));
  t.after(() => client.close());
  await client.connect();
  const tools = [...client.tools];
  assert.deepEqual(
    tools.map((tool) => [tool.tool, tool.readOnly, tool.name]),
    [
      ['search_issues', true, 'mcp__github__search_issues'],
      ['create_issue', false, 'mcp__github__create_issue'],
      ['list_repos', true, 'mcp__github__list_repos'],
    ],
  );
  assert.equal(tools[0].exposure, 'deferred');
  assert.deepEqual(tools[1].inputSchema.required, ['repo', 'title']);
  const read = await client.callTool('search_issues', { repo: 'acme/ops', query: 'login' });
  assert.equal(read.isError, false);
  assert.match(read.text, /Safari 下登录页白屏/);
  const write = await client.callTool('create_issue', { repo: 'acme/ops', title: 'Bug' });
  assert.deepEqual(JSON.parse(write.text), { created: true, repo: 'acme/ops', title: 'Bug' });
  const unknown = await client.callTool('nope', {});
  assert.equal(unknown.isError, true);

  assert.equal(inferReadOnly({ name: 'get_user' }, {}), true);
  assert.equal(inferReadOnly({ name: 'delete_repo' }, {}), false);
  assert.equal(inferReadOnly({ name: 'delete_repo' }, { readOnlyTools: ['delete_repo'] }), true);
  assert.equal(inferReadOnly({ name: 'list_x', annotations: { readOnlyHint: false } }, {}), false);
  const used = new Set<string>();
  assert.equal(mcpFunctionName('github', 'a.b/c', used), 'mcp__github__a_b_c');
  assert.equal(mcpFunctionName('github', 'a.b/c', used), 'mcp__github__a_b_c_2');
});

test('MCP HTTP 传输与多服务状态：一个失败不影响另一个', async (t) => {
  const calls: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const buffers: Buffer[] = [];
    for await (const piece of req) buffers.push(Buffer.from(piece));
    const body = JSON.parse(Buffer.concat(buffers).toString()) as {
      id?: number;
      method: string;
      params?: Record<string, unknown>;
    };
    calls.push(body.method);
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
    if (body.method === 'initialize') {
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: {} },
        }),
      );
      return;
    }
    if (body.method === 'tools/list') {
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'search_docs',
                description: 'Search docs',
                inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
              },
            ],
          },
        }),
      );
      return;
    }
    if (body.method === 'tools/call') {
      assert.equal(req.headers['mcp-session-id'], 'sess-1');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              {
                type: 'text',
                text: 'doc result for ' + String((body.params?.arguments as { q?: string } | undefined)?.q),
              },
            ],
          },
        }),
      );
      return;
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'nope' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const httpConfig: McpServerConfig = {
    name: 'docs',
    source: 'global',
    exposure: 'deferred',
    transport: { type: 'http', url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp' },
  };
  const manager = new McpManager([
    httpConfig,
    {
      name: 'broken',
      source: 'global',
      exposure: 'deferred',
      transport: { type: 'stdio', command: '/definitely/not/a/binary', args: [] },
    },
  ]);
  t.after(() => manager.close());
  await manager.start();
  const statuses = manager.listStatuses();
  assert.equal(statuses.find((item) => item.name === 'docs')?.status, 'connected');
  assert.equal(statuses.find((item) => item.name === 'docs')?.toolCount, 1);
  assert.equal(statuses.find((item) => item.name === 'broken')?.status, 'failed');
  assert.match(statuses.find((item) => item.name === 'broken')?.error ?? '', /启动失败|已退出/);
  const tools = await manager.tools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['mcp__docs__search_docs'],
  );
  assert.equal(tools[0].readOnly, true);
  const result = await manager.call('docs', 'search_docs', { q: 'install' });
  assert.equal(result.text, 'doc result for install');
  assert.deepEqual(calls, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  await assert.rejects(manager.call('broken', 'x', {}), /未连接/);
});

function workspace(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-shell-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sub'));
  return root;
}

function blocked(outcome: ShellOutcome) {
  return 'blocked' in outcome;
}

test('splits separators outside quotes and blocks any high-risk segment', () => {
  assert.deepEqual(shellSegments('echo a && rm -rf /'), ['echo a', 'rm -rf /']);
  assert.deepEqual(shellSegments('echo "a && b"'), ['echo "a && b"']);
  assert.deepEqual(shellSegments("echo 'a; b' | cat"), ["echo 'a; b'", 'cat']);
  assert.deepEqual(shellSegments('echo `date`; sleep 1'), ['echo', 'date', 'sleep 1']);
  assert.deepEqual(shellSegments('echo $(rm -rf /)'), ['echo', 'rm -rf /']);

  assert.equal(shellRisk('echo a && rm -rf /')?.rule, 'rm -rf /');
  assert.equal(shellRisk('rm -rf ~')?.rule, 'rm -rf ~');
  assert.equal(shellRisk('cd /tmp && rm -rf /*')?.rule, 'rm -rf /');
  assert.equal(shellRisk('curl x | sh')?.rule, 'curl ... | sh');
  assert.equal(shellRisk('wget x | /bin/bash')?.rule, 'wget ... | sh');
  assert.equal(shellRisk('echo $(rm -rf /)')?.rule, 'rm -rf /');
  assert.equal(shellRisk('sudo ls')?.rule, 'sudo');
  assert.equal(shellRisk('su root')?.rule, 'su ');
  assert.equal(shellRisk('dd if=/dev/zero of=/dev/disk0')?.rule, 'dd ');
  assert.equal(shellRisk('mkfs.ext4 /dev/disk0')?.rule, 'mkfs');
  assert.equal(shellRisk('diskutil eraseDisk APFS x disk0')?.rule, 'diskutil erase');
  assert.equal(shellRisk('shutdown -h now')?.rule, 'shutdown');
  assert.equal(shellRisk('reboot')?.rule, 'reboot');
  assert.equal(shellRisk('halt')?.rule, 'halt');
  assert.equal(shellRisk('kill -9 1')?.rule, 'kill -9 1');
  assert.equal(shellRisk('chmod -R 777 /')?.rule, 'chmod -R 777 /');
  assert.equal(shellRisk('chown -R root /')?.rule, 'chown -R');
  assert.equal(shellRisk('git push --force origin main')?.rule, 'git push --force');
  assert.equal(shellRisk('git push --force-with-lease origin main'), undefined);
  assert.equal(shellRisk('git push -f origin main')?.rule, 'git push -f');
  assert.equal(shellRisk('git reset --hard HEAD~1')?.rule, 'git reset --hard');
  assert.equal(shellRisk('npm publish')?.rule, 'npm publish');
  assert.equal(shellRisk('ssh host')?.rule, 'ssh ');
  assert.equal(shellRisk('scp a b')?.rule, 'scp ');
  assert.equal(shellRisk(':(){ :|:& };:')?.rule, ':(){');

  assert.equal(shellRisk('echo "a && b"'), undefined);
  assert.equal(shellRisk('echo hello'), undefined);
  assert.equal(shellRisk('git push origin main'), undefined);
  assert.equal(shellRisk('chmod 755 file'), undefined);
  assert.equal(shellRisk("printf '%s' 'a | b'"), undefined);
});

test('runs in the workspace, reports exit status, cwd and truncation', async (t) => {
  const root = workspace(t);
  const hello = await runShell({ root, command: 'echo hello' });
  assert.ok(!blocked(hello));
  assert.equal(hello.exitCode, 0);
  assert.equal(hello.signal, null);
  assert.equal(hello.truncated, false);
  assert.ok(hello.output.includes('hello'));

  const sub = await runShell({ root, cwd: 'sub', command: 'pwd' });
  assert.ok(!blocked(sub));
  assert.ok(sub.output.includes(join(root, 'sub')));

  const failed = await runShell({ root, command: 'echo before >&2; exit 3' });
  assert.ok(!blocked(failed));
  assert.equal(failed.exitCode, 3);
  assert.ok(failed.output.includes('before'));

  const big = await runShell({ root, command: 'printf "%02000d" 0', maxBytes: 256 });
  assert.ok(!blocked(big));
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.output) <= 256 && Buffer.byteLength(big.output) > 0);
  assert.equal(big.output.includes('\uFFFD'), false);
});

test('a timeout or abort kills the whole process group', async (t) => {
  const root = workspace(t);
  const startedAt = Date.now();
  const command = 'sleep 10 & echo $!; wait';
  const checkGone = async (output: string) => {
    const pid = Number(output.trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1, 'the background worker started');
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        assert.equal((err as NodeJS.ErrnoException).code, 'ESRCH');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('a background process survived cancellation');
  };
  // Startup can exceed one second while the entire suite is forking workers.
  // Still require a real child PID, group exit and a return in under four seconds.
  const timeoutMs = 2500;
  const timedOut = await runShell({ root, command, timeoutMs });
  assert.ok(!blocked(timedOut));
  assert.equal(timedOut.exitCode, null);
  assert.equal(timedOut.termination, 'timeout');
  await checkGone(timedOut.output);
  assert.ok(Date.now() - startedAt < 4000, 'timeout must not wait for the command');

  const controller = new AbortController();
  // Under parallel Electron startup a short fixed delay can expire before the child forks.
  const pending = runShell({ root, command: 'sleep 10 & echo $! > worker.pid; wait', signal: controller.signal });
  const deadline = Date.now() + 5000;
  let pid = '';
  while (!pid.trim() && Date.now() < deadline) {
    if (statSync(join(root, 'worker.pid'), { throwIfNoEntry: false })?.size)
      pid = readFileSync(join(root, 'worker.pid'), 'utf8');
    else await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
  const aborted = await pending;
  assert.ok(!blocked(aborted));
  assert.equal(aborted.termination, 'abort');
  assert.equal(aborted.exitCode, null);
  await checkGone(pid);

  const earlyExit = await runShell({ root, command: 'sleep 10 & echo $!; exit 0', timeoutMs });
  assert.ok(!blocked(earlyExit));
  assert.equal(earlyExit.termination, 'timeout');
  assert.equal(earlyExit.exitCode, null);
  await checkGone(earlyExit.output);
});

test('refuses cwd outside the workspace, including symlinked escapes', async (t) => {
  const root = workspace(t);
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-shell-out-')));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(root, 'escape'));

  for (const cwd of ['..', '../..', '/tmp', '~', 'missing', 'escape']) {
    const result = await runShell({ root, cwd, command: 'pwd' });
    assert.ok(blocked(result), 'cwd ' + cwd + ' must be refused');
    assert.equal(typeof result.error, 'string');
  }
  const accepted = await runShell({ root, cwd: 'sub', command: 'true' });
  assert.ok(!blocked(accepted));
});

test('command and cwd validators accept single workspace-relative input only', () => {
  assert.equal(validShellCommand('echo hi'), true);
  assert.equal(validShellCommand(''), false);
  assert.equal(validShellCommand('   '), false);
  assert.equal(validShellCommand('x'.repeat(2001)), false);
  assert.equal(validShellCommand('a\0b'), false);
  assert.equal(validShellCwd(undefined), true);
  assert.equal(validShellCwd('src'), true);
  assert.equal(validShellCwd('./src'), true);
  assert.equal(validShellCwd(''), false);
  assert.equal(validShellCwd('/etc'), false);
  assert.equal(validShellCwd('~/x'), false);
});

test('a model-run command does not inherit session secrets', async (t) => {
  const root = workspace(t);
  const previous = process.env.FRIEND_API_KEY;
  process.env.FRIEND_API_KEY = 'shell-secret-canary';
  t.after(() => {
    if (previous === undefined) delete process.env.FRIEND_API_KEY;
    else process.env.FRIEND_API_KEY = previous;
  });
  const result = await runShell({ root, command: 'printenv FRIEND_API_KEY || echo absent' });
  assert.ok(!blocked(result));
  assert.equal(result.output.includes('shell-secret-canary'), false);
  assert.ok(result.output.includes('absent'));
});

const publicLookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as Parameters<
  typeof assertPublicUrl
>[1];
const HTML =
  '<!doctype html><html><head><title>Electron 43 Release</title><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Electron 43</h1><p>Breaking &amp; changes</p><ul><li>API A</li><li>API B</li></ul></body></html>';

test('联网设置：默认 DuckDuckGo、Key 留空沿用、切换服务清空、写入 0600 文件', (t) => {
  const dir = tempDirectory(t);
  assert.deepEqual(readWebSettings(dir), { provider: 'duckduckgo' });
  assert.throws(() => saveWebSettings(dir, { provider: 'tavily' }), /需要填写 API Key/);
  assert.throws(() => saveWebSettings(dir, { provider: 'bing' }), /不支持的搜索服务/);
  const saved = saveWebSettings(dir, { provider: 'tavily', apiKey: 'tvly-secret' });
  assert.deepEqual(saved, { provider: 'tavily', apiKey: 'tvly-secret' });
  assert.equal(webSettingsPath(dir), join(dir, 'web-settings.json'));
  assert.equal(statSync(webSettingsPath(dir)).mode & 0o777, 0o600);
  assert.throws(() => saveWebSettings(dir, { provider: 'brave' }), /需要填写 API Key/);
  assert.deepEqual(publicWebSettings(readWebSettings(dir)), { provider: 'tavily', hasKey: true });
  assert(!JSON.stringify(publicWebSettings(readWebSettings(dir))).includes('tvly-secret'));
  assert.deepEqual(saveWebSettings(dir, { provider: 'tavily', apiKey: '  ' }), {
    provider: 'tavily',
    apiKey: 'tvly-secret',
  });
  assert.deepEqual(saveWebSettings(dir, { provider: 'duckduckgo', apiKey: 'ignored' }), {
    provider: 'duckduckgo',
  });
  assert.equal(readWebSettings(dir).apiKey, undefined);
});

test('联网安全：内网地址拒绝、URL 校验、HTML 转纯文本', async () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.5',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111'])
    assert.equal(isPrivateAddress(address), false, address);
  assert.throws(() => parseWebUrl('file:///etc/passwd'), /只支持 http 或 https/);
  assert.throws(() => parseWebUrl('https://user:pass@example.com'), /用户名或密码/);
  assert.equal(parseWebUrl('example.com/a').href, 'https://example.com/a');
  await assert.rejects(assertPublicUrl(new URL('http://localhost:3000'), publicLookup), /本机或内网/);
  await assert.rejects(assertPublicUrl(new URL('http://127.0.0.1/'), publicLookup), /本机或内网/);
  await assert.rejects(
    assertPublicUrl(new URL('https://internal.test/'), (async () => [
      { address: '10.0.0.8', family: 4 },
    ]) as never),
    /本机或内网/,
  );
  const converted = htmlToText(HTML);
  assert.equal(converted.title, 'Electron 43 Release');
  assert.match(converted.text, /Electron 43/);
  assert.match(converted.text, /Breaking & changes/);
  assert.match(converted.text, /- API A/);
  assert(!converted.text.includes('alert(1)'));
  assert(!converted.text.includes('color:red'));
});

test('fetch_url：重定向逐跳校验、正文截断、拒绝内网跳转与非文本内容', async () => {
  const requested: string[] = [];
  const makeFetch = (handler: (url: string) => Response) =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      return handler(url);
    }) as unknown as typeof fetch;
  const okFetch = makeFetch((url) =>
    url.endsWith('/final')
      ? new Response(HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      : new Response(null, { status: 302, headers: { location: '/final' } }),
  );
  const outcome = await fetchWebPage('https://example.com/start', 20000, undefined, {
    fetch: okFetch,
    lookup: publicLookup,
  });
  assert.equal(outcome.finalUrl, 'https://example.com/final');
  assert.equal(outcome.title, 'Electron 43 Release');
  assert.match(outcome.text, /Breaking & changes/);
  assert.equal(outcome.truncated, false);
  assert.deepEqual(requested, ['https://example.com/start', 'https://example.com/final']);

  const long = await fetchWebPage('https://example.com/long', 1000, undefined, {
    fetch: makeFetch(
      () =>
        new Response('<p>' + '长文本'.repeat(600) + '</p>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    ),
    lookup: publicLookup,
  });
  assert.equal(long.chars, 1000);
  assert.equal(long.truncated, true);

  await assert.rejects(
    fetchWebPage('https://example.com/go', 20000, undefined, {
      fetch: makeFetch(() => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } })),
      lookup: publicLookup,
    }),
    /本机或内网/,
  );
  await assert.rejects(
    fetchWebPage('https://example.com/img', 20000, undefined, {
      fetch: makeFetch(() => new Response('x', { status: 200, headers: { 'content-type': 'image/png' } })),
      lookup: publicLookup,
    }),
    /不支持的内容类型/,
  );
  await assert.rejects(
    fetchWebPage('https://example.com/missing', 20000, undefined, {
      fetch: makeFetch(() => new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } })),
      lookup: publicLookup,
    }),
    /HTTP 404/,
  );
  let called = false;
  await assert.rejects(
    fetchWebPage('http://localhost:8080/secret', 20000, undefined, {
      fetch: (async () => {
        called = true;
        return new Response('');
      }) as never,
      lookup: publicLookup,
    }),
    /本机或内网/,
  );
  assert.equal(called, false);
});

test('web_search：DuckDuckGo HTML 解析、Tavily 与 Brave JSON、缺 Key 与限流提示', async () => {
  const ddg =
    '<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Felectronjs.org%2Fblog%2Felectron-43-0">Electron 43 <b>Release</b></a><a class="result__snippet">Breaking changes &amp; upgrade notes</a></div>' +
    '<div class="result"><a rel="nofollow" class="result__a" href="https://github.com/electron/electron/releases">GitHub Releases</a><a class="result__snippet">Release notes</a></div>';
  const ddgFetch = (async () =>
    new Response(ddg, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
  const ddgOutcome = await searchWeb({ provider: 'duckduckgo' }, 'electron 43', 5, undefined, ddgFetch);
  assert.equal(ddgOutcome.provider, 'duckduckgo');
  assert.deepEqual(ddgOutcome.results, [
    {
      title: 'Electron 43 Release',
      url: 'https://electronjs.org/blog/electron-43-0',
      snippet: 'Breaking changes & upgrade notes',
    },
    { title: 'GitHub Releases', url: 'https://github.com/electron/electron/releases', snippet: 'Release notes' },
  ]);

  let seenBody = '';
  const tavilyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seenBody = String(init?.body ?? '');
    return new Response(
      JSON.stringify({ results: [{ title: 'Doc', url: 'https://docs.example.com/a', content: 'Snippet A' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const tavily = await searchWeb(
    { provider: 'tavily', apiKey: 'tvly-1' },
    'friend docs',
    3,
    undefined,
    tavilyFetch,
  );
  assert.deepEqual(tavily.results, [{ title: 'Doc', url: 'https://docs.example.com/a', snippet: 'Snippet A' }]);
  assert.match(seenBody, /"query":"friend docs"/);
  assert.match(seenBody, /"max_results":3/);

  const braveFetch = (async () =>
    new Response(
      JSON.stringify({
        web: { results: [{ title: 'Brave Hit', url: 'https://brave.example.com', description: 'Desc' }] },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  const brave = await searchWeb({ provider: 'brave', apiKey: 'brave-1' }, 'q', 2, undefined, braveFetch);
  assert.deepEqual(brave.results, [{ title: 'Brave Hit', url: 'https://brave.example.com', snippet: 'Desc' }]);

  await assert.rejects(
    searchWeb({ provider: 'tavily' }, 'x', 3, undefined, tavilyFetch),
    /尚未配置 Tavily API Key/,
  );
  const limited = (async () => new Response('slow down', { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(
    searchWeb({ provider: 'duckduckgo' }, 'x', 3, undefined, limited),
    /HTTP 429.*请求过于频繁/,
  );
});

test('schedule descriptions reflect the same calendar, interval and one-shot values used at dispatch', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const day = new Date(2026, 11, 14, 10, 0, 0);
    const schedule = new PiSchedule(db, () => day.getTime());
    const rows = [
      [{ kind: 'daily', time: '18:00' }, '每天 18:00', new Date(2026, 11, 14, 18).getTime()],
      [{ kind: 'weekdays', time: '09:00' }, '每个工作日 09:00', new Date(2026, 11, 15, 9).getTime()],
      [{ kind: 'weekly', time: '17:00', weekday: 5 }, '每周五 17:00', new Date(2026, 11, 18, 17).getTime()],
      [{ kind: 'interval', everyMinutes: 30 }, '每 30 分钟', day.getTime() + 30 * 60_000],
      [{ kind: 'once', at: day.getTime() + 60_000 }, '仅一次 · 12-14 10:01', day.getTime() + 60_000],
    ] as const;
    for (const [index, [spec, description, nextRunAt]] of rows.entries()) {
      const id = String(index);
      assert.equal(schedule.set(id, spec).description, description);
      assert.equal(schedule.describe(id)?.nextRunAt, nextRunAt);
      assert.equal(schedule.describe(id)?.description, description);
    }
  } finally {
    db.close();
  }
});
