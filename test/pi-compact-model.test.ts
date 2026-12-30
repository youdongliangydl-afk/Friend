import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  SessionManager,
  type AgentSession,
  type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';
import { connectSession, type ExtensionFactory } from '../src/pi/engine-session';
import type { OpenAIConfig } from '../src/pi/model-config';

const mainKey = 'fixture-main-only-key';
const oldPrompt = 'earliest user context ' + 'old '.repeat(2500);
const recentPrompt = 'latest user context ' + 'new '.repeat(2500);
const systemPrompt = 'fixture session instructions';

type Request = {
  path: string;
  body: Record<string, unknown>;
  auth?: string;
  xApiKey?: string;
  summary: boolean;
};

function answerChat(res: ServerResponse, model: string, text: string, input: number, finishReason = 'stop') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: object, reason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({ id: 'compact-fixture', model, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`,
    );
  chunk({ role: 'assistant', content: text });
  chunk({}, finishReason);
  // A past cache read is not proof that the standalone summary request can hit that cache.
  res.write(
    `data: ${JSON.stringify({
      id: 'compact-fixture',
      model,
      choices: [],
      usage: { prompt_tokens: input, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } },
    })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-pi-compression-'));
  const workspace = join(root, 'workspace');
  const dir = join(root, 'session');
  const unexpected = join(root, 'unexpected-extension-loaded');
  for (const resources of [join(workspace, '.pi'), dir]) {
    mkdirSync(join(resources, 'extensions'), { recursive: true });
    writeFileSync(join(resources, 'SYSTEM.md'), 'unexpected-system-prompt');
    writeFileSync(join(resources, 'APPEND_SYSTEM.md'), 'unexpected-append-prompt');
    writeFileSync(join(resources, 'AGENTS.md'), 'unexpected-agents-prompt');
    writeFileSync(
      join(resources, 'extensions', 'unexpected.js'),
      `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(unexpected)},'loaded'); export default () => {};`,
    );
  }
  const requests: Request[] = [];
  let nextInput = 100;
  let overflow = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: Record<string, unknown> = JSON.parse(raw);
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const summary = raw.includes('You are a context summarization assistant.');
    const xApiKey = req.headers['x-api-key'];
    requests.push({
      path,
      body,
      summary,
      auth: req.headers.authorization,
      xApiKey: typeof xApiKey === 'string' ? xApiKey : undefined,
    });
    const model = String(body.model);
    if (!summary && overflow) {
      overflow = false;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: "Request exceeds the model's maximum context length of 8192 tokens" },
        }),
      );
      return;
    }
    const text = summary ? 'primary summary proof' : 'chat reply ' + model;
    const input = summary ? 100 : nextInput;
    if (!summary) nextInput = 100;
    if (path.endsWith('/chat/completions')) answerChat(res, model, text, input);
    else res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const config: OpenAIConfig = {
    baseUrl: base + '/main/v1/chat/completions',
    model: 'fixture-main-model',
    apiKey: mainKey,
    contextWindow: 8192,
    maxOutputTokens: 1024,
    timeoutMs: 4000,
  };
  const manager = SessionManager.create(workspace, dir);
  const sessions = new Set<AgentSession>();
  t.after(() => {
    for (const session of sessions) session.dispose();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function connect(
    primary = config,
    extensions: ExtensionFactory[] = [],
  ) {
    const session = await connectSession(
      manager,
      primary,
      [],
      () => systemPrompt,
      extensions,
    );
    sessions.add(session);
    return session;
  }
  return {
    base,
    config,
    manager,
    connect,
    requests,
    unexpected,
    setInput(value: number) {
      nextInput = value;
    },
    failNextForContext() {
      overflow = true;
    },
  };
}

async function history(session: AgentSession) {
  await session.prompt(oldPrompt);
  await session.prompt(recentPrompt);
}

function latestCompaction(manager: SessionManager) {
  const entry = manager.getBranch().findLast((item) => item.type === 'compaction');
  assert.ok(entry && entry.type === 'compaction');
  return entry;
}

test('manual compaction uses only the current main model', async (t) => {
  const f = await fixture(t);
  // Use the original four-argument entry point, without loading any factories.
  const session = await connectSession(f.manager, f.config, [], () => systemPrompt);
  t.after(() => session.dispose());
  await history(session);
  assert.equal((await session.compact()).summary, 'primary summary proof');
  assert.equal(latestCompaction(f.manager).fromHook, false);
  assert.ok(f.requests.every((request) => request.auth === 'Bearer ' + mainKey));
  assert.ok(f.requests.every((request) => request.body.model === f.config.model));
  assert.equal(existsSync(f.unexpected), false);
  assert.ok(f.requests.every((request) => !JSON.stringify(request.body).includes('unexpected-')));
});

test('reconnecting with another main model rebinds window and summary dispatch', async t => {
  const f = await fixture(t);
  const original = await f.connect();
  await history(original);
  original.dispose();
  const changed = await f.connect({ ...f.config, model: 'switched', contextWindow: 10000 });
  assert.equal(changed.settingsManager.getCompactionSettings(changed.model).reserveTokens, 2001);
  await changed.compact();
  const summaries = f.requests.filter(r=>r.summary);
  assert.ok(summaries.length);
  assert.ok(summaries.every(r=>r.body.model==='switched' && !r.body.tools));
});

test('default threshold leaves 6500 tokens uncompacted with an 8192-token window and 1024 output tokens', async (t) => {
  const f = await fixture(t);
  const reasons: SessionBeforeCompactEvent['reason'][] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      reasons.push(event.reason);
    });
  };
  const session = await f.connect(f.config, [observe]);
  assert.deepEqual(session.settingsManager.getCompactionSettings(session.model), {
    enabled: true,
    reserveTokens: 1639,
    keepRecentTokens: 1310,
  });
  await session.prompt(oldPrompt);
  f.setInput(6500);
  await session.prompt(recentPrompt);
  assert.deepEqual(reasons, []);
  assert.equal(
    f.manager.getBranch().filter((entry) => entry.type === 'compaction').length,
    0,
    '6500 tokens remains below the fixed threshold',
  );
  assert.equal(f.requests.filter((request) => request.summary).length, 0);
  await session.prompt('continue below the default threshold');
  const next = f.requests.at(-1)!;
  assert.equal(next.body.model, f.config.model);
  assert.match(JSON.stringify(next.body), /latest user context/);
});

test('overflow recovery performs native compaction and retries on the primary', async (t) => {
  const f = await fixture(t);
  const events: { reason: string; retry: boolean }[] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      events.push({ reason: event.reason, retry: event.willRetry });
    });
  };
  const session = await f.connect(f.config, [observe]);
  await session.prompt(oldPrompt);
  f.failNextForContext();
  await session.prompt(recentPrompt);
  assert.deepEqual(events, [{ reason: 'overflow', retry: true }]);
  const entry = latestCompaction(f.manager);
  assert.match(entry.summary, /primary summary proof/);
  assert.match(entry.summary, /Turn Context \(split turn\)/);
  assert.deepEqual(
    f.requests.map((request) => request.path),
    [
      '/main/v1/chat/completions',
      '/main/v1/chat/completions',
      '/main/v1/chat/completions',
      '/main/v1/chat/completions',
      '/main/v1/chat/completions',
    ],
  );
  const final = f.requests.at(-1)!;
  assert.equal(final.body.model, f.config.model);
  assert.equal(final.auth, 'Bearer ' + mainKey);
  assert.match(JSON.stringify(final.body), /primary summary proof/);
  assert.match(JSON.stringify(final.body), /Turn Context \(split turn\)/);
  assert.ok(
    f.requests.some((item) => item.summary && JSON.stringify(item.body).includes('latest user context')),
  );
  assert.match(readFileSync(f.manager.getSessionFile()!, 'utf8'), /latest user context/);
});

test('fixed 80% triggers on the first whole token at the threshold', async (t) => {
  const f = await fixture(t);
  const session = await f.connect();
  const limit = Math.ceil(f.config.contextWindow! * 0.8);
  await session.prompt(oldPrompt);
  // The fixture adds five completion tokens to the reported input usage.
  f.setInput(limit - 6);
  await session.prompt(recentPrompt);
  assert.equal(f.requests.filter(r => r.summary).length, 0);
  f.setInput(limit - 5);
  await session.prompt('cross the exact fixed threshold');
  assert.equal(latestCompaction(f.manager).summary, 'primary summary proof');
  assert.equal(f.requests.filter(r => r.summary).length, 1);
});
