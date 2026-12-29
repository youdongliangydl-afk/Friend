import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SourceSample } from '../src/pi/companion-contract';
import { cleanupPrivateWork, PrivateWorkError, runPrivateWork, type PrivateWorkInput } from '../src/pi/companion-work';
import { PiHost } from '../src/pi/host';
import { reviseOutgoingBody } from '../src/pi/companion-outgoing-revision';
import { searchMessages } from '../src/pi/search';
import type { Profile } from '../src/pi/shared';

const key = 'test-private-key-never-store';
const header = 'test-private-header-never-store';
const quote = '北门步行 120 米可到电梯';
const material: SourceSample = {
  kind: 'files',
  key: '/do-not-transmit/local/source.txt',
  title: '测试展馆通行通知',
  text: quote + '。内部备注仅供本轮使用。',
  at: 10,
};
const good = {
  title: '展馆通行路线',
  plan: ['核对开放入口', '整理路线'],
  reason: '北门的电梯距离已查明。',
  body: '走北门到电梯。[1]',
  evidence: [{ source: 1, quote }],
};
type Request = {
  model: string;
  messages: { role: string; content: string | object[] }[];
  tools?: unknown;
  max_tokens?: number;
  max_completion_tokens?: number;
};
type Action = (res: ServerResponse, model: string) => void;

function completion(answer: unknown, usage = true): Action {
  return (res, model) => {
    function chunk(delta: object, finish_reason: string | null = null) {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write('data: ' + JSON.stringify({ id: 'controlled', model, choices }) + '\n\n');
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const value = JSON.stringify(answer);
    // Deliberately split content across stream events to exercise complete-output checks.
    const half = Math.floor(value.length / 2);
    chunk({ role: 'assistant', content: value.slice(0, half) });
    chunk({ content: value.slice(half) });
    chunk({}, 'stop');
    if (usage) res.write('data: ' + JSON.stringify({
      id: 'controlled', model, choices: [],
      usage: { prompt_tokens: 93, completion_tokens: 22, total_tokens: 115 },
    }) + '\n\n');
    res.end('data: [DONE]\n\n');
  };
}

async function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-companion-work-')));
  const requests: { body: Request; raw: string; auth?: string; header?: string }[] = [];
  const actions: Action[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request;
    requests.push({ body, raw, auth: req.headers.authorization, header: String(req.headers['x-test-secret'] ?? '') });
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    (actions.shift() ?? completion(good))(res, body.model);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  const profiles: Profile[] = [
    { id: 'ordinary', model: 'ordinary-model', baseUrl, locked: false, active: true },
    { id: 'preparation', model: 'selected-preparation-model', baseUrl, locked: false, active: false },
  ];
  const host = new PiHost(root, fileURLToPath(new URL('../src/pi/worker.ts', import.meta.url)), {
    get: () => ({ profiles, permission: 'ask', defaultMode: 'followUp', webProvider: '', webConfigured: false }),
    model: (id) => {
      const profile = profiles.find((candidate) => candidate.id === id)!;
      return {
        baseUrl: profile.baseUrl, model: profile.model, apiKey: key, modelProfileId: profile.id,
        modelProxy: 'http://127.0.0.1:1', headers: { 'X-Test-Secret': header },
      };
    },
    web: () => { throw new Error('该会话不可使用网页工具'); },
  }, () => {});
  const input = (sessionId: string, overrides: Partial<PrivateWorkInput> = {}): PrivateWorkInput => ({
    host,
    owner: 'owner-1',
    sessionId,
    profileId: 'preparation',
    task: '整理北门到电梯的路线。',
    materials: [material],
    signal: new AbortController().signal,
    check() {},
    ...overrides,
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, requests, actions, host, input, profiles };
}

test('stock Pi creates and extends one private session with audited evidence and no Work catalog entry', async (t) => {
  const f = await fixture(t);
  const dir = join(f.root, 'companion-work', 'private-original');
  const preview = await runPrivateWork(f.input('private-original', { maxTokens: 2400 }));
  assert.equal(preview.title, good.title);
  assert.match(preview.body, /测试展馆通行通知 · 北门步行 120 米可到电梯/);
  assert.equal(preview.usage, 115);
  assert.equal(preview.usageMeasured, true);
  assert.equal(f.requests.length, 1);
  const { body, raw, auth, header: receivedHeader } = f.requests[0];
  assert.equal(body.model, 'selected-preparation-model');
  assert.equal(auth, 'Bearer ' + key);
  assert.equal(receivedHeader, header);
  assert.equal(body.tools, undefined);
  assert.ok(Buffer.byteLength(raw) + (body.max_tokens ?? body.max_completion_tokens ?? Infinity) <= 2400);
  assert.doesNotMatch(raw, /test-private-key|local\/source\.txt/);
  const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'))!;
  const original = readFileSync(join(dir, file), 'utf8');
  const recorded = JSON.parse(original.split('\n')[0]);
  assert.equal(recorded.type, 'session');
  assert.equal(recorded.cwd, dir);
  assert.equal(f.host.catalog.sessions.has('private-original'), false);
  assert.deepEqual(f.host.catalog.list(), []);
  assert.throws(() => f.host.catalog.get('private-original'), /找不到会话/);
  assert.deepEqual(await searchMessages('北门', ['private-original'], id => f.host.view(id)), { hits: [], skipped: 1 });
  const stored = readFileSync(join(dir, 'result.json'), 'utf8');
  assert.doesNotMatch(original + stored, /test-private-key|test-private-header|内部备注仅供本轮使用/);
  await assert.rejects(runPrivateWork(f.input('private-original', { followup: true, owner: 'another-owner' })), PrivateWorkError);
  assert.equal(f.requests.length, 1);
  const fence = String.fromCharCode(96).repeat(3);
  f.actions.push(completion({
    ...good, title: '路线便签', body: fence + 'json\n{"route":"北门"}\n' + fence, evidence: [],
  }));
  const modified = await runPrivateWork(f.input('private-original', {
    followup: true, task: '把上一份方案整理为 JSON。', materials: [],
  }));
  assert.deepEqual(JSON.parse(modified.body), { route: '北门' });
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].raw, /走北门到电梯/);
  assert.doesNotMatch(f.requests[1].raw, /内部备注仅供本轮使用/);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.jsonl')), [file]);
  assert.ok(readFileSync(join(dir, file), 'utf8').startsWith(original));
  assert.equal(f.host.catalog.sessions.has('private-original'), false);
  assert.throws(() => cleanupPrivateWork(f.root, 'private-original', 'another-owner'), /归属/);
  cleanupPrivateWork(f.root, 'private-original', 'owner-1');
  cleanupPrivateWork(f.root, 'private-original');
  assert.equal(existsSync(dir), false);
});

test('revoked, oversized, locked and cross-owner claims do not reach the model', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  await assert.rejects(runPrivateWork(f.input('revoked', {
    check() { if (++checks === 3) throw new Error('grant revoked before transport'); },
  })), (error: PrivateWorkError) => error.usage === 0);
  assert.equal(checks, 3);
  await assert.rejects(runPrivateWork(f.input('tiny-budget', { maxTokens: 600 })), (error: PrivateWorkError) =>
    error.usage === 0 && error.message.includes('额度'));
  await assert.rejects(runPrivateWork(f.input('explicit-unknown', { profileId: 'removed' })), PrivateWorkError);
  f.profiles[1].locked = true;
  await assert.rejects(runPrivateWork(f.input('locked')), PrivateWorkError);
  assert.equal(f.requests.length, 0);
  assert.equal(existsSync(join(f.root, 'companion-work', 'revoked')), false);
});

test('cancellation keeps spent usage, terminates the private run, and protects unrelated files', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  let onRequest!: () => void;
  const started = new Promise<void>((resolve) => { onRequest = resolve; });
  f.actions.push((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': waiting\n\n');
    onRequest();
  });
  const pending = runPrivateWork(f.input('cancelled', { signal: controller.signal, maxTokens: 2400 }));
  const rejected = assert.rejects(pending, (error: PrivateWorkError) =>
    error instanceof PrivateWorkError && !error.usageMeasured && error.usage > 0 && error.usage <= 2400 && /停止/.test(error.message));
  await started;
  const startedAbortAt = performance.now();
  controller.abort();
  await rejected;
  assert.ok(performance.now() - startedAbortAt < 2000);
  assert.equal(existsSync(join(f.root, 'companion-work', 'cancelled')), false);
  const original = join(f.root, 'owned-work.txt');
  writeFileSync(original, 'original');
  symlinkSync(f.root, join(f.root, 'companion-work', 'linked'), 'dir');
  assert.throws(() => cleanupPrivateWork(f.root, 'linked'), /无效/);
  assert.throws(() => cleanupPrivateWork(f.root, '../owned-work.txt'), /无效/);
  assert.equal(readFileSync(original, 'utf8'), 'original');
  assert.equal(f.requests.length, 1);
});

test('failed evidence or a credential echoed by the provider preserves the last verified artifact', async (t) => {
  const f = await fixture(t);
  const dir = join(f.root, 'companion-work', 'versioned');
  await runPrivateWork(f.input('versioned'));
  const original = readFileSync(join(dir, 'result.json'), 'utf8');
  f.actions.push(completion({ ...good, evidence: [{ source: 1, quote: '不能从原材料验证的内容' }] }));
  await assert.rejects(runPrivateWork(f.input('versioned', { followup: true })), (error: PrivateWorkError) =>
    error.usage === 115 && !error.message.includes('不能从原材料验证的内容'));
  const escapedKey = '\\u0074' + key.slice(1);
  f.actions.push(completion({ ...good, body: escapedKey }));
  await assert.rejects(runPrivateWork(f.input('versioned', { followup: true })), (error: PrivateWorkError) =>
    error.usage === 115 && !error.message.includes(key));
  assert.equal(readFileSync(join(dir, 'result.json'), 'utf8'), original);
  const file = readdirSync(dir).find((name) => name.endsWith('.jsonl'))!;
  assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /(?:test|u0074est)-private-(key|header)/);
  const valid = await runPrivateWork(f.input('versioned', { followup: true }));
  assert.equal(valid.usage, 115);
  assert.equal(f.requests.length, 4);
});

test('the selected transport refuses redirects and checks authorization again before saving a result', async (t) => {
  const f = await fixture(t);
  f.actions.push((res) => res.writeHead(302, { Location: '/v1/wrong-destination' }).end());
  await assert.rejects(runPrivateWork(f.input('redirected')), (error: PrivateWorkError) =>
    error.usage > 0 && !error.usageMeasured && !error.message.includes('wrong-destination'));
  assert.equal(f.requests.length, 1);
  assert.equal(existsSync(join(f.root, 'companion-work', 'redirected')), false);

  await assert.rejects(runPrivateWork(f.input('revoked-after-completion', {
    check() { if (f.requests.length === 2) throw new Error('grant revoked after dispatch'); },
  })), (error: PrivateWorkError) => error.usage === 115 && error.usageMeasured);
  assert.equal(f.requests.length, 2);
  assert.equal(existsSync(join(f.root, 'companion-work', 'revoked-after-completion')), false);
});

test('a requested outgoing rewrite uses the main chat model without tools and removes the temporary worker transcript', async t => {
  const f = await fixture(t);
  f.actions.push(completion({ ...good, body: '改到明天上午方便吗？', evidence: [] }));
  const result = await reviseOutgoingBody(f.host, 'owner-1', 'ordinary', '我们改到明天上午可以吗？', '简洁一点', () => {});
  assert.equal(result, '改到明天上午方便吗？');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].body.model, 'ordinary-model');
  assert.match(f.requests[0].raw, /简洁一点/);
  assert.match(f.requests[0].raw, /我们改到明天上午可以吗/);
  assert.ok(!f.requests[0].body.tools || !Object.keys(f.requests[0].body.tools).length);
  assert.deepEqual(readdirSync(join(f.root, 'companion-work')), []);
  await assert.rejects(reviseOutgoingBody(f.host, 'owner-1', 'ordinary', '拒绝的请求', '简洁一点', () => {
    throw Error('模型未授权');
  }), /模型未授权/);
  assert.equal(f.requests.length, 1);
});
