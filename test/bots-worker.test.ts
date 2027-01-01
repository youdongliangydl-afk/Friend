import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BotWorker } from '../src/pi/bots-worker';
import { PiHost } from '../src/pi/host';
import type { Profile } from '../src/pi/shared';

const originalKey = 'loopback-bot-credential';
const customHeader = 'loopback-custom-header';
const goodUsage = { prompt_tokens: 91, completion_tokens: 24, total_tokens: 115 };
const resultText = '报名上限 24 人。';

function reply(res: ServerResponse, text = resultText, usage: object | false = goodUsage) {
  const emit = (choices: unknown[], measured?: object) => res.write('data: ' + JSON.stringify({
    id: 'bot-loopback', model: 'reader', choices, usage: measured,
  }) + '\n\n');
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
  emit([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]);
  emit([{ index: 0, delta: {}, finish_reason: 'stop' }]);
  if (usage) emit([], usage);
  res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-bot-worker-')));
  const requests: { url?: string; raw: string; auth?: string; header?: string }[] = [];
  const reports: { id: string; status?: number; usage?: number }[] = [];
  const responses: ((res: ServerResponse) => void)[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push({ url: request.url, raw, auth: request.headers.authorization, header: String(request.headers['x-test-secret'] ?? '') });
    (responses.shift() ?? reply)(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  const profiles: Profile[] = [
    { id: 'reader', model: 'reader', baseUrl, accountId: 'work-account', active: true, locked: false,
      thinkingMode: 'reasoning-effort', reasoningEffort: 'low', reasoningEffortLevels: ['low', 'high'] },
    { id: 'second', model: 'second', baseUrl, accountId: 'second-account', active: false, locked: false },
    { id: 'mmx', model: 'MiniMax-M2.7', baseUrl: 'https://api.minimax.cn/anthropic', api: 'anthropic-messages',
      provider: 'friend-mmx', active: false, locked: false, supportsImages: false },
    { id: 'chatgpt', model: 'gpt-5', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses',
      provider: 'friend-chatgpt', active: false, locked: false },
  ];
  const access = { key: originalKey };
  const host = new PiHost(root, fileURLToPath(new URL('../src/pi/worker.ts', import.meta.url)), {
    get: () => ({ profiles, permission: 'ask', defaultMode: 'followUp', webProvider: '', webConfigured: false }),
    model: (id) => {
      const { baseUrl, api, model, provider, supportsImages, thinkingMode, reasoningEffort, reasoningEffortLevels } = profiles.find((item) => item.id === id)!;
      return {
        baseUrl, api, model, provider, supportsImages, thinkingMode, reasoningEffort, reasoningEffortLevels, timeoutMs: 12_000,
        apiKey: access.key, modelProfileId: id,
        ...(id === 'reader' && { headers: { 'X-Test-Secret': customHeader }, modelProxy: 'http://127.0.0.1:1' }),
        ...(id === 'mmx' && { mmx: { dir: join(root, 'unused-test-cli'), region: 'cn' } as const }),
      };
    },
    web: () => { throw Error('Unexpected web configuration access'); },
    reportAccountUsage: (id, status, usage) => reports.push({ id, status, usage }),
  }, () => {});
  const worker = new BotWorker(host);
  const input = (name: string) => {
    const directory = join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    return { directory, system: '你是读书会小禾。', prompt: '给出这次的报名上限。', signal: new AbortController().signal, check() {} };
  };
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { access, host, input, profiles, reports, requests, responses, root, worker };
}

test('uses stock Pi in a fresh private Work directory, the pinned connection and exact model options', async (t) => {
  const f = await fixture(t);
  const bound = f.worker.bind(undefined, 'high');
  assert.equal(bound.profileId, 'reader');
  f.profiles[0].active = false;
  f.profiles[1].active = true;
  let checks = 0;
  const first = f.input('first');
  const result = await bound.run({ ...first, check: () => { checks++; } });
  assert.deepEqual(result, { text: resultText, usage: 115 });
  assert.equal(checks, 3);
  assert.equal(f.requests.length, 1);
  const request = f.requests[0];
  assert.equal(request.url, '/v1/chat/completions');
  assert.equal(request.auth, 'Bearer ' + originalKey);
  assert.equal(request.header, customHeader);
  const body = JSON.parse(request.raw);
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.model, 'reader');
  assert.equal(body.tools, undefined);
  assert.deepEqual(body.messages, [{ role: 'system', content: first.system }, { role: 'user', content: first.prompt }]);
  assert.doesNotMatch(request.raw, /loopback-bot-credential|loopback-custom-header/);
  const [file] = readdirSync(first.directory);
  assert.match(file, /\.jsonl$/);
  const transcript = readFileSync(join(first.directory, file), 'utf8');
  assert.equal(JSON.parse(transcript.split('\n')[0]).cwd, first.directory);
  assert.match(transcript, /报名上限 24 人/);
  assert.doesNotMatch(transcript, /loopback-bot-credential|loopback-custom-header/);
  assert.deepEqual(f.host.catalog.list(), []);
  assert.deepEqual(f.reports, [{ id: 'reader', status: 200, usage: 115 }]);
  await assert.rejects(bound.run(first), /工作目录不可用/);
  const second = f.input('second-run');
  await f.worker.bind('second').run({ ...second, prompt: '给出本轮交接内容。' });
  assert.doesNotMatch(f.requests[1].raw, /24 人|给出这次的报名上限/);
  assert.equal(JSON.parse(f.requests[1].raw).model, 'second');
});

test('rejects locked, missing and unsupported models and invalid private directories without dispatch', async (t) => {
  const f = await fixture(t);
  assert.throws(() => f.worker.bind('missing'), /模型不可用/);
  f.profiles[1].locked = true;
  assert.throws(() => f.worker.bind('second'), /模型不可用/);
  assert.throws(() => f.worker.bind('reader', 'invalid'), /模型配置不可用/);
  assert.throws(() => f.worker.bind('chatgpt'), /无法用于 Bot/);
  assert.throws(() => f.worker.bind('mmx'), /无法用于 Bot/);
  const bound = f.worker.bind();
  const existing = f.input('prior');
  const secret = join(existing.directory, 'previous-private.txt');
  writeFileSync(secret, '其他讨论组内容');
  await assert.rejects(bound.run(existing), /工作目录不可用/);
  const symlink = join(f.root, 'link');
  symlinkSync(existing.directory, symlink);
  await assert.rejects(bound.run({ ...existing, directory: symlink }), /工作目录不可用/);
  await assert.rejects(bound.run({ ...existing, directory: tmpdir() }), /工作目录不可用/);
  assert.equal(f.requests.length, 0);
  assert.equal(readFileSync(secret, 'utf8'), '其他讨论组内容');
});

test('rechecks the grant and exact credential just before dispatch', async (t) => {
  const f = await fixture(t);
  const bound = f.worker.bind();
  let checks = 0;
  await assert.rejects(bound.run({ ...f.input('revoke'), check() {
    if (++checks === 2) throw Error('private revocation detail ' + originalKey);
  } }), { message: 'Bot 本轮权限已变化。' });
  assert.equal(checks, 2);
  checks = 0;
  await assert.rejects(bound.run({ ...f.input('rotate'), check() {
    if (++checks === 2) f.access.key = 'replacement-credential';
  } }), /模型连接已变化/);
  assert.equal(checks, 2);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.reports, []);
});

test('late results fail after revocation and cannot report an HTTP error against a replacement account', async (t) => {
  const f = await fixture(t);
  let revoked = false;
  f.responses.push((res) => {
    revoked = true;
    reply(res);
  });
  await assert.rejects(f.worker.bind().run({ ...f.input('late-permission'), check() {
    if (revoked) throw Error('grant revoked');
  } }), /本轮权限已变化/);
  assert.deepEqual(f.reports, [{ id: 'reader', status: 200, usage: 115 }]);
  f.responses.push((res) => {
    f.profiles[0].accountId = 'replacement-account';
    res.writeHead(401).end('credential appeared in the provider error: ' + originalKey);
  });
  await assert.rejects(f.worker.bind().run(f.input('late-auth')), { message: 'Bot 模型授权不可用，请检查连接。' });
  assert.equal(f.requests.length, 2);
  assert.equal(f.reports.length, 1);
});

test('cancels an in-flight model request and never follows redirects', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  let markStarted!: () => void;
  let markClosed!: () => void;
  const reached = new Promise<void>((resolve) => { markStarted = resolve; });
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  f.responses.push((res) => {
    res.on('close', markClosed);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': waiting\n\n');
    markStarted();
  });
  const input = { ...f.input('cancel'), signal: controller.signal };
  const bound = f.worker.bind();
  const stopped = assert.rejects(bound.run(input), /执行已停止/);
  await reached;
  await assert.rejects(bound.run(input), /工作目录不可用/);
  controller.abort();
  await Promise.all([stopped, closed]);
  assert.equal(f.reports.some((item) => item.usage !== undefined), false);
  f.responses.push((res) => res.writeHead(307, { Location: '/should-not-visit' }).end());
  await assert.rejects(bound.run(f.input('redirect')), /未返回可用内容/);
  assert.deepEqual(f.requests.map((request) => request.url), ['/v1/chat/completions', '/v1/chat/completions']);
});

test('counts only a verifiable provider receipt and keeps credentials out of results and input', async (t) => {
  const f = await fixture(t);
  const bound = f.worker.bind();
  const noDispatch = f.input('credential-in-material');
  await assert.rejects(bound.run({ ...noDispatch, system: '使用 ' + customHeader }), /包含模型连接凭据/);
  await assert.rejects(bound.run({ ...noDispatch, prompt: '材料'.repeat(6_000) }), /超过模型可用额度/);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(readdirSync(noDispatch.directory), []);
  f.responses.push((res) => reply(res, resultText, false));
  assert.deepEqual(await bound.run(f.input('no-usage')), { text: resultText });
  f.responses.push((res) => reply(res, resultText, { prompt_tokens: 91, total_tokens: 115 }));
  assert.deepEqual(await bound.run(f.input('partial-usage')), { text: resultText });
  f.responses.push((res) => reply(res, resultText, {
    ...goodUsage, prompt_tokens_details: { cached_tokens: 400 },
  }));
  assert.deepEqual(await bound.run(f.input('invalid-cache')), { text: resultText, usage: 115 });
  f.responses.push((res) => reply(res, '泄漏 ' + originalKey));
  const output = f.input('unsafe-model-reply');
  await assert.rejects(bound.run(output), { message: 'Bot 模型未返回可用内容，请重试。' });
  for (const file of readdirSync(output.directory))
    assert.doesNotMatch(readFileSync(join(output.directory, file), 'utf8'), /loopback-bot-credential/);
  assert.deepEqual(f.reports.map((item) => item.usage), [undefined, undefined, 115, 115]);
});
