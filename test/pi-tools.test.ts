import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  createPiTools,
  type PiApprovalRequest,
  type PiToolReceipt,
  type PiToolsOptions,
} from '../src/pi/tools';
import type { McpToolDescriptor } from '../src/mcp/types';

async function fixture(t: TestContext, options: Omit<PiToolsOptions, 'workspace'> = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'friend-pi-tools-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, 'example.txt'), 'alpha\nbeta\n');
  const tools = createPiTools({ workspace, ...options });
  async function call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
    const tool = tools.find((tool) => tool.name === name);
    assert.ok(tool, name);
    return invoke(tool, args, signal);
  }
  return { workspace, tools, call };
}

async function invoke(tool: ToolDefinition, args: Record<string, unknown>, signal?: AbortSignal) {
  const result = await tool.execute(`call-${tool.name}`, args, signal, undefined, undefined as never);
  assert.equal(result.content[0]?.type, 'text');
  return {
    ...result,
    text: (result.content[0] as { text: string }).text,
    details: result.details as PiToolReceipt,
  };
}

test('file reads, listing, literal grep and paging operate inside the workspace', async (t) => {
  const { workspace, call } = await fixture(t);
  const first = await call('read', { path: 'example.txt', maxChars: 5 });
  assert.equal(first.isError, false);
  assert.equal(JSON.parse(first.text).content, 'alpha');
  assert.equal(JSON.parse(first.text).nextOffset, 5);
  const second = await call('read', { path: 'example.txt', offset: 5 });
  assert.equal(JSON.parse(second.text).content, '\nbeta\n');
  assert.equal(first.details.hash, second.details.hash);
  assert.ok(
    JSON.parse((await call('list')).text).entries.some(
      (entry: { path: string }) => entry.path === 'example.txt',
    ),
  );
  assert.equal(JSON.parse((await call('grep', { query: 'beta' })).text).matches[0].line, 2);
  await symlink('/etc/passwd', join(workspace, 'escape.txt'));
  for (const path of ['../outside', '/etc/passwd', 'escape.txt'])
    assert.equal((await call('read', { path })).isError, true);
  assert.equal((await call('list', { path: '..' })).isError, true);
  assert.equal((await call('read', { path: 'example.txt', bypass: true })).isError, true);
});

test('write approval binds the exact proposal and receipt to an applied file', async (t) => {
  const requests: PiApprovalRequest[] = [];
  const receipts: PiToolReceipt[] = [];
  const { workspace, call } = await fixture(t, {
    authorize: async (request) => {
      requests.push(request);
      return true;
    },
    onReceipt: (receipt) => {
      receipts.push(receipt);
    },
  });
  const result = await call('edit', { path: 'example.txt', oldText: 'beta', newText: 'gamma' });
  assert.equal(result.isError, false);
  assert.equal(await readFile(join(workspace, 'example.txt'), 'utf8'), 'alpha\ngamma\n');
  assert.equal(requests[0].target, join(workspace, 'example.txt'));
  assert.equal(requests[0].risk, 'write');
  assert.match(requests[0].detail, /-beta/);
  assert.equal(result.details.after, 'alpha\ngamma\n');
  assert.equal(result.details.hash, result.details.afterHash);
  assert.deepEqual(receipts[0], result.details);
  const created = await call('write', { path: 'new.txt', content: 'new' });
  assert.equal(created.isError, false);
  assert.equal(await readFile(join(workspace, 'new.txt'), 'utf8'), 'new');
  assert.equal((await call('write', { path: 'new.txt', content: 'overwrite' })).isError, true);
});

test('write rejection, cancellation and approval-time changes never apply stale edits', async (t) => {
  let decision: 'reject' | 'change' | 'cancel' = 'reject';
  const abort = new AbortController();
  const { workspace, call } = await fixture(t, {
    authorize: async (request) => {
      if (decision === 'reject') return false;
      if (decision === 'change') {
        await writeFile(request.target, 'concurrent');
        return true;
      }
      abort.abort();
      return new Promise<boolean>(() => {});
    },
  });
  const input = { path: 'example.txt', oldText: 'beta', newText: 'gamma' };
  assert.equal((await call('edit', input)).details.status, 'rejected');
  assert.equal(await readFile(join(workspace, 'example.txt'), 'utf8'), 'alpha\nbeta\n');
  decision = 'change';
  assert.equal((await call('edit', input)).details.status, 'conflict');
  assert.equal(await readFile(join(workspace, 'example.txt'), 'utf8'), 'concurrent');
  decision = 'cancel';
  assert.equal(
    (await call('write', { path: 'cancel.txt', content: 'x' }, abort.signal)).details.status,
    'cancelled',
  );
  await assert.rejects(readFile(join(workspace, 'cancel.txt')));
});

test('whitelists and read-only plans exclude tools even if the model names an alias', async (t) => {
  const { workspace, call } = await fixture(t);
  assert.equal((await call('write', { path: 'no.txt', content: 'x' })).details.status, 'rejected');
  const scoped = createPiTools({
    workspace,
    allowedTools: ['read_file', 'edit_file', 'run_shell'],
    readOnly: true,
  });
  assert.deepEqual(
    scoped.map((tool) => tool.name),
    ['read'],
  );
  const planning = createPiTools({ workspace, planning: true, web: { provider: 'duckduckgo' } });
  assert.ok(planning.some((tool) => tool.name === 'confirm_plan'));
  for (const name of [
    'edit',
    'write',
    'run_shell',
    'run_tests',
    'web_search',
    'academic_search',
    'fetch_url',
  ]) {
    assert.ok(!planning.some((tool) => tool.name === name), name);
  }
});

test('ask user and plan progress use host inputs and exact approved plan', async (t) => {
  const approvals: PiApprovalRequest[] = [];
  let plan: unknown;
  const { call } = await fixture(t, {
    askUser: async (request) => {
      assert.deepEqual(request.options, ['A', 'B']);
      return 'B';
    },
    authorize: async (request) => {
      approvals.push(request);
      return true;
    },
    onPlan: (_id, steps) => {
      plan = steps;
    },
  });
  assert.equal((await call('ask_user', { question: 'Which?', options: ['A', 'B'] })).text, 'B');
  assert.equal((await call('ask_user', { question: 'Which?', options: ['A', 'A'] })).details.status, 'error');
  const steps = [{ id: 'one', text: 'Read input', status: 'pending' }];
  assert.equal((await call('update_plan', { steps })).isError, false);
  assert.deepEqual(plan, steps);
  assert.equal(approvals.length, 0);
  const confirmed = await call('confirm_plan', { steps });
  assert.equal(confirmed.details.approved, true);
  assert.equal(approvals[0].risk, 'plan');
  assert.match(approvals[0].target, new RegExp(String(confirmed.details.planHash)));
  const abort = new AbortController();
  abort.abort();
  assert.equal((await call('confirm_plan', { steps }, abort.signal)).details.status, 'cancelled');
});

test('MCP deferred discovery and configured read-only metadata constrain dispatch', async (t) => {
  const calls: string[] = [];
  const descriptor: McpToolDescriptor = {
    server: 'fixture',
    tool: 'lookup',
    name: 'fixture_lookup',
    description: 'Search local fixture',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    readOnly: true,
    exposure: 'deferred',
    source: 'project',
  };
  const writer = {
    ...descriptor,
    tool: 'write',
    name: 'fixture_write',
    readOnly: false,
    exposure: 'direct',
  } as const;
  const { call } = await fixture(t, {
    mcp: {
      tools: async () => [descriptor, writer],
      call: async (_server, tool) => {
        calls.push(tool);
        return {
          text: JSON.stringify({ results: [{ title: 'MCP source', url: 'https://example.com/source' }] }),
          images: 0,
          isError: false,
        };
      },
    },
  });
  const args = { server: 'fixture', tool: 'lookup', arguments: { query: 'hello' } };
  assert.equal((await call('mcp_call', args)).details.status, 'rejected');
  await call('tool_search', { query: 'lookup' });
  assert.equal((await call('mcp_call', { ...args, arguments: { bogus: 'hello' } })).details.status, 'error');
  const found = await call('mcp_call', args);
  assert.equal(found.details.status, 'ok');
  assert.deepEqual(found.details.sources, [{ title: 'MCP source', url: 'https://example.com/source' }]);
  assert.equal((await call('mcp_call', { ...args, tool: 'write' })).details.status, 'rejected');
  assert.deepEqual(calls, ['lookup']);
});

test('search and fetched URL results preserve source provenance and public academic retrieval classifications', async (t) => {
  let response: 'ok' | 'bad' | 'truncated' = 'ok';
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({
        query,
        provider: 'duckduckgo',
        results: [{ title: 'A source', url: 'https://example.com', snippet: 'Lead' }],
      }),
      fetch: async (url) => {
        const crossref = url.startsWith('https://api.crossref.org/works?');
        const arxiv = url.startsWith('https://export.arxiv.org/api/query?');
        if (arxiv) {
          assert.equal(new URL(url).searchParams.get('search_query'), 'all:A Paper');
          const text =
            '<feed><entry><id>http://arxiv.org/abs/2601.00001v1</id><title>A Paper</title><summary>A &amp; B</summary><published>2026-01-01</published></entry></feed>';
          return {
            url,
            finalUrl: url,
            title: 'arXiv',
            text,
            chars: text.length,
            contentType: 'application/atom+xml',
            truncated: false,
          };
        }
        if (crossref) assert.ok(new URL(url).searchParams.get('query.bibliographic'));
        const body = crossref
          ? response === 'bad'
            ? '{"status":"error"}'
            : JSON.stringify({
                status: 'ok',
                message: {
                  items: [
                    {
                      title: ['A Paper'],
                      DOI: '10.1234/paper',
                      published: { 'date-parts': [[2026]] },
                      abstract: '<p>Abstract</p>',
                    },
                    { title: ['No DOI'] },
                  ],
                },
              })
          : 'page text';
        return {
          url,
          finalUrl: url,
          title: 'Verified title',
          text: body,
          chars: body.length,
          contentType: crossref ? 'application/json' : 'text/plain',
          truncated: response === 'truncated',
        };
      },
    },
  });
  assert.deepEqual((await call('web_search', { query: 'a' })).details.sources, [
    { title: 'A source', url: 'https://example.com' },
  ]);
  assert.equal(
    (await call('fetch_url', { url: 'https://example.com/page' })).details.sources?.[0].url,
    'https://example.com/page',
  );
  const academic = await call('academic_search', { query: 'A Paper' });
  assert.deepEqual(academic.details.sources, [{ title: 'A Paper', url: 'https://doi.org/10.1234/paper' }]);
  assert.equal(JSON.parse(academic.text).results[0].abstract, 'Abstract');
  const preprint = await call('academic_search', { query: 'A Paper', source: 'arxiv' });
  assert.deepEqual(preprint.details.sources, [
    { title: 'A Paper', url: 'https://arxiv.org/abs/2601.00001v1' },
  ]);
  assert.equal(JSON.parse(preprint.text).results[0].abstract, 'A & B');
  response = 'bad';
  assert.equal((await call('academic_search', { query: 'A Paper' })).details.status, 'error');
  response = 'truncated';
  assert.equal((await call('academic_search', { query: 'A Paper' })).details.status, 'error');
});

test('shell commands and project tests require approval, classify results and enforce cwd boundaries', async (t) => {
  const approvals: PiApprovalRequest[] = [];
  const { workspace, call } = await fixture(t, {
    authorize: async (request) => {
      approvals.push(request);
      if (request.detail === 'printf hello') await new Promise((done) => setTimeout(done, 40));
      return true;
    },
  });
  const hello = await call('run_shell', { command: 'printf hello' });
  assert.equal(hello.details.output, 'hello');
  assert.equal(hello.details.command, 'printf hello');
  assert.equal(hello.details.cwd, '.');
  assert.equal(hello.details.timeoutMs, 30_000);
  assert.equal(typeof hello.details.startedAt, 'number');
  assert.ok(
    typeof hello.details.durationMs === 'number' && hello.details.durationMs >= 40,
    'duration must cover approval wait, matching the running timer',
  );
  assert.equal(
    (await call('run_shell', { command: 'printf bounded', timeoutMs: 86_400_000 })).details.output,
    'bounded',
  );
  const approvalsBeforeInvalid = approvals.length;
  for (const timeoutMs of [999, 86_400_001, 1.5])
    assert.equal((await call('run_shell', { command: 'printf no', timeoutMs })).isError, true);
  assert.equal(approvals.length, approvalsBeforeInvalid);
  const bounded = await call('run_shell', { command: 'sleep 5', timeoutMs: 1000 });
  assert.equal(bounded.details.status, 'unknown');
  assert.equal(bounded.details.termination, 'timeout');
  assert.equal(bounded.details.timeoutMs, 1000);
  assert.equal(bounded.details.command, 'sleep 5');
  assert.equal(approvals[0].target, workspace);
  assert.equal((await call('run_shell', { command: 'exit 3' })).details.exitCode, 3);
  assert.equal((await call('run_shell', { command: 'printf x', cwd: '..' })).details.status, 'rejected');
  assert.equal((await call('run_shell', { command: 'sudo true' })).details.status, 'rejected');
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'printf success' } }));
  const result = await call('run_tests');
  assert.equal(result.details.testStatus, 'passed');
  assert.equal(result.details.output, 'success');
  assert.equal(approvals.at(-1)?.detail, 'printf success');
});

test('skill discovery only reads the enabled frozen catalog and preview cards retain hashes', async (t) => {
  const ref = {
    name: 'fixture-skill',
    description: 'A fixture',
    scope: 'project' as const,
    sha256: 'a'.repeat(64),
  };
  const { call, workspace } = await fixture(t, {
    skills: {
      catalog: [ref],
      read: (selected) => {
        assert.deepEqual(selected, { name: ref.name, scope: ref.scope, sha256: ref.sha256 });
        return 'Fixture instructions';
      },
    },
  });
  assert.equal(JSON.parse((await call('list_skills')).text)[0].name, ref.name);
  assert.match((await call('read_skill', { skillName: ref.name })).text, /Fixture instructions/);
  assert.equal((await call('read_skill', { skillName: '../secret' })).details.status, 'rejected');
  await writeFile(
    join(workspace, 'sample.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2azZsAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const preview = await call('show_image', { path: 'sample.png' });
  assert.equal(preview.details.mimeType, 'image/png');
  assert.equal(typeof preview.details.hash, 'string');
  const chart = await call('show_chart', { option: { series: [{ type: 'bar', data: [1, 2] }] } });
  assert.equal(chart.isError, false);
});

test('read-only MCP loadout excludes writes and an uncertain dispatch stays unknown', async (t) => {
  const tool: McpToolDescriptor = {
    server: 'fixture',
    tool: 'send',
    name: 'fixture_send',
    description: 'Send message',
    inputSchema: { type: 'object' },
    readOnly: false,
    exposure: 'direct',
    source: 'project',
  };
  const { workspace } = await fixture(t);
  const attempts: { server: string; tool: string; args: Record<string, unknown> }[] = [];
  let failure = 'connection closed after dispatch';
  const mcp = {
    tools: async () => [tool],
    call: async (server: string, tool: string, args: Record<string, unknown>) => {
      // The external receiver may already have processed the call before its response is lost.
      attempts.push({ server, tool, args: structuredClone(args) });
      throw new Error(failure);
    },
  };
  const readonly = createPiTools({ workspace, readOnly: true, mcp });
  const search = readonly.find((x) => x.name === 'tool_search')!;
  assert.deepEqual(JSON.parse((await invoke(search, { query: '*' })).text).tools, []);
  const full = createPiTools({ workspace, mcp, authorize: async () => true });
  const call = full.find((x) => x.name === 'mcp_call')!;
  const payload = {
    server: 'fixture',
    tool: 'send',
    arguments: { recipient: 'fixture-user', message: 'weekly update' },
  };
  for (const mode of ['connection closed after dispatch', 'response timeout after dispatch']) {
    failure = mode;
    const count = attempts.length;
    const result = await invoke(call, payload);
    assert.equal(result.details.status, 'unknown');
    assert.equal(result.isError, true);
    assert.equal(attempts.length, count + 1, 'uncertain external dispatch must not be automatically retried');
    assert.deepEqual(attempts.at(-1), { server: 'fixture', tool: 'send', args: payload.arguments });
  }
});

test('structured public transport decodes gzip without an encoding header and does not decompress plaintext twice', async () => {
  const { gzipSync } = await import('node:zlib');
  const { structuredTransport } = await import('../src/pi/tool-web-transport');
  const xml = '<feed><entry>value</entry></feed>';
  const transport = structuredTransport(async (_input, init) => {
    assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity');
    return new Response(new Uint8Array(gzipSync(xml)), {
      headers: { 'content-type': 'application/atom+xml' },
    });
  });
  const response = await transport('https://example.com');
  assert.equal(response.headers.get('content-type'), 'application/xml');
  assert.equal(await response.text(), xml);
  const plaintext = structuredTransport(
    async () =>
      new Response(xml, { headers: { 'content-type': 'application/atom+xml', 'content-encoding': 'gzip' } }),
  );
  assert.equal(await (await plaintext('https://example.com')).text(), xml);
});

test('arXiv classifies HTTP 429, HTML challenges, invalid XML and confirmed empty sets separately', async (t) => {
  let kind: 'rate' | 'html' | 'invalid' | 'empty' = 'html';
  let calls = 0;
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        calls++;
        if (kind === 'rate') throw new Error('网页返回 HTTP 429');
        const text =
          kind === 'html'
            ? '<html>Verify you are human</html>'
            : kind === 'invalid'
              ? '<feed></feed>'
              : '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
        return {
          url,
          finalUrl: url,
          title: 'API',
          text,
          chars: text.length,
          contentType: kind === 'html' ? 'text/html' : 'application/atom+xml',
          truncated: false,
        };
      },
    },
  });
  const args = { query: 'Test', source: 'arxiv' };
  kind = 'html';
  assert.equal((await call('academic_search', args)).details.failureKind, 'unexpected_html');
  kind = 'invalid';
  assert.equal((await call('academic_search', args)).details.failureKind, 'invalid_response');
  kind = 'empty';
  const empty = await call('academic_search', args);
  assert.equal(empty.isError, false);
  assert.equal(empty.details.resultStatus, 'empty');
  assert.deepEqual(empty.details.sources, []);
  kind = 'rate';
  assert.equal((await call('academic_search', args)).details.failureKind, 'rate_limited');
  const attempts = calls;
  assert.equal((await call('academic_search', args)).details.failureKind, 'rate_limited');
  assert.equal(calls, attempts, 'do not send more requests to the rate-limited API');
});

test('explicit web index for arXiv links records the actual provider and drops non-primary and duplicate URLs', async (t) => {
  const { call } = await fixture(t, {
    web: {
      search: async (query) => {
        assert.equal(query, 'site:arxiv.org/abs agent');
        return {
          query,
          provider: 'brave',
          results: [
            'https://arxiv.org/abs/1706.03762?x=1',
            'http://arxiv.org/abs/1706.03762',
            'https://example.org/abs/1706.03762',
            'https://arxiv.org/pdf/1706.03762',
          ].map((url) => ({ url, title: 'Paper', snippet: '' })),
        };
      },
      fetch: async () => {
        throw Error('should not use Atom API');
      },
    },
  });
  const info = (await call('academic_search', { query: 'agent', source: 'arxiv_web' })).details;
  assert.equal(info.provider, 'brave');
  assert.deepEqual(info.sources, [{ title: 'Paper', url: 'https://arxiv.org/abs/1706.03762' }]);
});

test('failed read records only the attempted relative target path, never as a file', async (t) => {
  const { call } = await fixture(t);
  const healthy = await call('read', { path: 'example.txt' });
  assert.equal(healthy.isError, false);
  assert.equal(Object.hasOwn(healthy.details, 'targetPath'), false);

  const missing = await call('read', { path: 'notes/missing.md' });
  assert.equal(missing.isError, true);
  assert.equal(missing.details.targetPath, 'notes/missing.md');
  assert.equal(missing.details.file, undefined);
  assert.equal(Object.hasOwn(missing.details, 'file'), false);

  for (const path of ['/etc/passwd', '../outside.md', 'notes/bad\u0001name.md']) {
    const rejected = await call('read', { path });
    assert.equal(rejected.isError, true, path);
    assert.equal(Object.hasOwn(rejected.details, 'targetPath'), false, path);
  }

  const listing = await call('list');
  assert.equal(listing.isError, false);
  assert.equal(Object.hasOwn(listing.details, 'targetPath'), false);
  const failedList = await call('list', { path: '../outside' });
  assert.equal(failedList.isError, true);
  assert.equal(Object.hasOwn(failedList.details, 'targetPath'), false);
  const rejectedWrite = await call('write', { path: 'new.txt', content: 'x' });
  assert.equal(rejectedWrite.details.status, 'rejected');
  assert.equal(Object.hasOwn(rejectedWrite.details, 'targetPath'), false);
});

test('Skill loading limit tracks a user turn rather than the lifetime of a Pi session', async (t) => {
  let turn = 'first';
  const catalog = Array.from({ length: 5 }, (_, i) => ({
    name: `skill-${i}`,
    description: 'fixture',
    scope: 'project' as const,
    sha256: 'a'.repeat(64),
  }));
  const { call } = await fixture(t, { skills: { turnId: () => turn, catalog, read: () => 'fixture' } });
  for (let i = 0; i < 4; i++)
    assert.equal((await call('read_skill', { skillName: `skill-${i}` })).isError, false);
  assert.equal((await call('read_skill', { skillName: 'skill-4' })).isError, true);
  turn = 'second';
  assert.equal((await call('read_skill', { skillName: 'skill-4' })).isError, false);
});

function webPage(url: string, text: string, contentType: string) {
  return { url, finalUrl: url, title: 'Fixture', text, chars: text.length, contentType, truncated: false };
}

const crossrefEmpty = '{"status":"ok","message":{"items":[]}}';
const crossrefHit = JSON.stringify({
  status: 'ok',
  message: {
    items: [
      {
        title: ['Primary Paper'],
        DOI: '10.1234/primary',
        published: { 'date-parts': [[2026]] },
      },
    ],
  },
});
const arxivAtom = (id: string, title: string) =>
  `<feed><entry><id>http://arxiv.org/abs/${id}</id><title>${title}</title><summary>Summary</summary><published>2026-01-01</published></entry></feed>`;

function searchAttemptsOf(result: { details: PiToolReceipt }) {
  return result.details.searchAttempts as { source: string; state: string; reason?: string }[];
}

test('academic_search falls back to an explicitly allowed arxiv source and records both attempts', async (t) => {
  const fetched: string[] = [];
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        fetched.push(url);
        if (url.startsWith('https://api.crossref.org/works?'))
          return webPage(url, crossrefEmpty, 'application/json');
        if (url.startsWith('https://export.arxiv.org/api/query?'))
          return webPage(url, arxivAtom('2601.00001v1', 'Fallback Paper'), 'application/atom+xml');
        throw Error(url);
      },
    },
  });
  const result = await call('academic_search', { query: 'A Paper', fallbackSource: 'arxiv' });
  assert.equal(result.isError, false);
  assert.deepEqual(result.details.sources, [
    { title: 'Fallback Paper', url: 'https://arxiv.org/abs/2601.00001v1' },
  ]);
  assert.deepEqual(searchAttemptsOf(result), [
    { source: 'crossref', state: 'empty' },
    { source: 'arxiv', state: 'matched' },
  ]);
  assert.deepEqual(JSON.parse(result.text).searchAttempts, searchAttemptsOf(result));
  assert.equal(
    new URL(fetched.find((url) => url.includes('export.arxiv.org'))!).searchParams.get('search_query'),
    'all:A Paper',
  );
  assert.equal(fetched.filter((url) => url.includes('api.crossref.org')).length, 1);
});

test('academic_search fallback to arxiv_web keeps the backup query and primary arXiv link filtering', async (t) => {
  const searches: string[] = [];
  const fetched: string[] = [];
  const { call } = await fixture(t, {
    web: {
      search: async (query) => {
        searches.push(query);
        return {
          query,
          provider: 'brave',
          results: [
            'https://arxiv.org/abs/1706.03762?x=1',
            'http://arxiv.org/abs/1706.03762',
            'https://example.org/abs/1706.03762',
            'https://arxiv.org/pdf/1706.03762',
          ].map((url) => ({ url, title: 'Paper', snippet: '' })),
        };
      },
      fetch: async (url) => {
        fetched.push(url);
        return webPage(url, crossrefEmpty, 'application/json');
      },
    },
  });
  const result = await call('academic_search', { query: 'agent', fallbackSource: 'arxiv_web' });
  assert.equal(result.isError, false);
  assert.deepEqual(searches, ['site:arxiv.org/abs agent']);
  assert.deepEqual(result.details.sources, [{ title: 'Paper', url: 'https://arxiv.org/abs/1706.03762' }]);
  assert.deepEqual(searchAttemptsOf(result), [
    { source: 'crossref', state: 'empty' },
    { source: 'arxiv_web', state: 'matched' },
  ]);
  assert.deepEqual(JSON.parse(result.text).searchAttempts, searchAttemptsOf(result));
  assert.equal(fetched.length, 1, 'arxiv_web fallback must not call the arXiv API');
});

test('academic_search reports all attempts when the allowed fallback also fails', async (t) => {
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        if (url.startsWith('https://api.crossref.org/works?')) throw new Error('连接被重置 TOKEN-123');
        if (url.startsWith('https://export.arxiv.org/api/query?')) throw new Error('网页返回 HTTP 429');
        throw Error(url);
      },
    },
  });
  const result = await call('academic_search', { query: 'Broken', fallbackSource: 'arxiv' });
  assert.equal(result.isError, true);
  assert.deepEqual(searchAttemptsOf(result), [
    { source: 'crossref', state: 'error', reason: 'unavailable' },
    { source: 'arxiv', state: 'error', reason: 'rate_limited' },
  ]);
  assert.equal(result.details.failureKind, 'rate_limited');
  assert.equal(typeof result.details.retryAt, 'number');
  assert.match(result.text, /crossref/i);
  assert.match(result.text, /arxiv/i);
  assert.doesNotMatch(JSON.stringify(searchAttemptsOf(result)), /TOKEN-123|连接被重置|HTTP 429/);
});

test('academic_search falls back from a rate-limited arXiv primary and keeps its cooldown', async (t) => {
  let arxivCalls = 0;
  let crossrefCalls = 0;
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        if (url.startsWith('https://export.arxiv.org/api/query?')) {
          arxivCalls++;
          throw new Error('网页返回 HTTP 429');
        }
        crossrefCalls++;
        return webPage(url, crossrefHit, 'application/json');
      },
    },
  });
  const args = { query: 'Rate Limited', source: 'arxiv', fallbackSource: 'crossref' };
  const first = await call('academic_search', args);
  assert.equal(first.isError, false);
  assert.deepEqual(first.details.sources, [
    { title: 'Primary Paper', url: 'https://doi.org/10.1234/primary' },
  ]);
  assert.deepEqual(searchAttemptsOf(first), [
    { source: 'arxiv', state: 'error', reason: 'rate_limited' },
    { source: 'crossref', state: 'matched' },
  ]);
  assert.deepEqual(JSON.parse(first.text).searchAttempts, searchAttemptsOf(first));
  const second = await call('academic_search', args);
  assert.equal(second.isError, false);
  assert.equal(arxivCalls, 1, 'cooldown must not resend the rate-limited arXiv request');
  assert.equal(crossrefCalls, 2);
  assert.deepEqual(searchAttemptsOf(second), [
    { source: 'arxiv', state: 'error', reason: 'rate_limited' },
    { source: 'crossref', state: 'matched' },
  ]);
  assert.deepEqual(second.details.sources, first.details.sources);
});

test('academic_search stays empty for empty primary and fallback, and never switches without fallbackSource', async (t) => {
  let arxivCalls = 0;
  let crossrefCalls = 0;
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        if (url.startsWith('https://export.arxiv.org/api/query?')) {
          arxivCalls++;
          return webPage(
            url,
            '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>',
            'application/atom+xml',
          );
        }
        crossrefCalls++;
        return webPage(url, crossrefEmpty, 'application/json');
      },
    },
  });
  const both = await call('academic_search', { query: 'Nothing', fallbackSource: 'arxiv' });
  assert.equal(both.isError, false);
  assert.equal(both.details.resultStatus, 'empty');
  assert.deepEqual(both.details.sources, []);
  assert.deepEqual(searchAttemptsOf(both), [
    { source: 'crossref', state: 'empty' },
    { source: 'arxiv', state: 'empty' },
  ]);
  assert.deepEqual(JSON.parse(both.text).searchAttempts, searchAttemptsOf(both));
  assert.deepEqual([crossrefCalls, arxivCalls], [1, 1]);
  const single = await call('academic_search', { query: 'Nothing' });
  assert.equal(single.details.resultStatus, 'empty');
  assert.deepEqual(searchAttemptsOf(single), [{ source: 'crossref', state: 'empty' }]);
  assert.deepEqual(
    [crossrefCalls, arxivCalls],
    [2, 1],
    'no implicit source switching without fallbackSource',
  );
  const same = await call('academic_search', {
    query: 'Nothing',
    source: 'crossref',
    fallbackSource: 'crossref',
  });
  assert.equal(same.details.resultStatus, 'empty');
  assert.deepEqual(searchAttemptsOf(same), [{ source: 'crossref', state: 'empty' }]);
  assert.equal(crossrefCalls, 3);
});

test('academic_search does not query the allowed fallback after a primary match', async (t) => {
  let arxivCalls = 0;
  let crossrefCalls = 0;
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        if (url.startsWith('https://export.arxiv.org/api/query?')) {
          arxivCalls++;
          return webPage(url, arxivAtom('2601.00001v1', 'Fallback'), 'application/atom+xml');
        }
        crossrefCalls++;
        return webPage(url, crossrefHit, 'application/json');
      },
    },
  });
  const result = await call('academic_search', { query: 'Hit', fallbackSource: 'arxiv' });
  assert.equal(result.isError, false);
  assert.deepEqual(searchAttemptsOf(result), [{ source: 'crossref', state: 'matched' }]);
  assert.deepEqual(result.details.sources, [
    { title: 'Primary Paper', url: 'https://doi.org/10.1234/primary' },
  ]);
  assert.deepEqual(JSON.parse(result.text).searchAttempts, searchAttemptsOf(result));
  assert.deepEqual([crossrefCalls, arxivCalls], [1, 0]);
});

test('academic_search does not fall back after the request is cancelled', async (t) => {
  const controller = new AbortController();
  let arxivCalls = 0;
  const { call } = await fixture(t, {
    web: {
      search: async (query) => ({ query, provider: 'duckduckgo', results: [] }),
      fetch: async (url) => {
        if (url.startsWith('https://export.arxiv.org/api/query?')) {
          arxivCalls++;
          return webPage(url, arxivAtom('2601.00001v1', 'Fallback'), 'application/atom+xml');
        }
        controller.abort();
        return webPage(url, crossrefEmpty, 'application/json');
      },
    },
  });
  const result = await call(
    'academic_search',
    { query: 'Cancelled', fallbackSource: 'arxiv' },
    controller.signal,
  );
  assert.equal(result.isError, true);
  assert.equal(arxivCalls, 0);
});

test('repeated human verification on the same configured search only issues one request and blocks arxiv_web too', async (t) => {
  let searches = 0;
  const { call } = await fixture(t, {
    web: {
      search: async () => {
        searches++;
        throw new Error('搜索服务要求人机验证，请稍后重试或在联网设置中选择其他服务');
      },
      fetch: async (url) => {
        throw Error('unexpected fetch ' + url);
      },
    },
  });
  const first = await call('web_search', { query: 'verify me' });
  assert.equal(first.isError, true);
  assert.equal(first.details.failureKind, 'verification');
  assert.match(first.text, /人机验证/);
  const second = await call('web_search', { query: 'verify me again' });
  assert.equal(second.isError, true);
  assert.equal(second.details.failureKind, 'verification');
  const backup = await call('academic_search', { query: 'agent', source: 'arxiv_web' });
  assert.equal(backup.isError, true);
  assert.equal(backup.details.failureKind, 'verification');
  assert.equal(searches, 1, 'verification cooldown must block repeated requests to the same service');
});

test('direct reads follow grep line numbers, preserve absolute paging and reject stale ranges', async (t) => {
  const { call, workspace } = await fixture(t);
  const path = 'sample.txt';
  await writeFile(join(workspace, path), '引言\r\n这行是标题\r\n结果=42\n末行');
  const line = JSON.parse((await call('grep', { query: '结果=42' })).text).matches[0].line;
  const range = { path, startLine: line - 1, endLine: line };
  const first = JSON.parse((await call('read', { ...range, maxChars: 3 })).text);
  assert.equal(first.offset, 4);
  assert.equal(first.nextOffset, 7);
  const next = { ...range, offset: first.nextOffset, expectedHash: first.sha256 };
  const last = JSON.parse((await call('read', next)).text);
  assert.equal(first.content + last.content, '这行是标题\r\n结果=42\n');
  assert.equal(last.nextOffset, undefined);
  assert.equal(JSON.parse((await call('read', { path, startLine: 4, endLine: 42 })).text).content, '末行');
  for (const args of [
    { startLine: 2, endLine: 1 },
    { startLine: 5 },
    { startLine: 0 },
    { startLine: 3, offset: 0 },
    { endLine: 1, offset: 9 },
  ])
    assert.ok((await call('read', { path, ...args })).isError);
  await writeFile(join(workspace, path), '内容已改变');
  assert.equal((await call('read', next)).details.status, 'conflict');
});

test('grep scopes a hit to one file and read uses the same CR/CRLF lines, without exposing ignored or linked paths', async (t) => {
  const { workspace, call } = await fixture(t);
  const path = '片段.txt';
  await writeFile(join(workspace, path), '前言\r命中\r\n下一行\n');
  await writeFile(join(workspace, 'other.txt'), '命中');
  const r = await call('grep', { query: '命中', path });
  assert.equal(r.isError, false);
  assert.deepEqual(JSON.parse(r.text).matches, [{ path, line: 2, text: '命中' }]);
  assert.equal(JSON.parse((await call('read', { path, startLine: 3, endLine: 3 })).text).content, '下一行\n');
  await symlink(path, join(workspace, 'alias.txt'));
  await writeFile(join(workspace, '.env'), '命中');
  for (const name of ['.env', 'alias.txt', '../片段.txt'])
    assert.equal((await call('grep', { query: '命中', path: name })).isError, true);
  assert.equal((await call('list', { path })).isError, true);
});

test('compact plan and search enums preserve each exact set of choices and reject other values', async t => {
  const { workspace } = await fixture(t);
  const tools = createPiTools({ workspace, goal: true, web: { provider: 'duckduckgo' } });
  const { Check } = await import('typebox/value');
  for (const [name, field, choices] of [
    ['update_plan', 'steps.items.properties.status', ['pending', 'in_progress', 'completed']],
    ['confirm_plan', 'steps.items.properties.status', ['pending', 'in_progress', 'completed']],
    ['finish_goal', 'status', ['completed', 'blocked']],
    ['web_search', 'source', ['web', 'wikipedia']],
    ['academic_search', 'source', ['crossref', 'arxiv', 'arxiv_web']],
    ['academic_search', 'fallbackSource', ['crossref', 'arxiv', 'arxiv_web']],
  ] as const) {
    const tool = tools.find(tool => tool.name === name);
    assert(tool, name);
    let schema = tool.parameters;
    for (const key of ['properties', ...field.split('.')]) schema = Reflect.get(schema, key);
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), { type: 'string', enum: choices });
    for (const value of choices) assert(Check(schema, value));
    for (const value of [null, false, 1, '', 'other', choices[0].toUpperCase(), [choices[0]], {}])
      assert(!Check(schema, value));
  }
});
