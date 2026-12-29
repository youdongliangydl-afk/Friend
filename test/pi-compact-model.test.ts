import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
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
import { nativeModel, type OpenAIConfig } from '../src/pi/model-config';

const mainKey = 'fixture-main-only-key';
const compactKey = 'fixture-compaction-only-key';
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

function answerAnthropic(res: ServerResponse, model: string, text: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type: string, value: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  event('message_start', {
    message: {
      id: 'msg_compact_fixture',
      model,
      role: 'assistant',
      content: [],
      usage: { input_tokens: 100, output_tokens: 0 },
    },
  });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
  event('message_stop', {});
  res.end();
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
  const held = new EventEmitter();
  let action: 'ok' | 'error' | 'empty' | 'length' | 'oversized' | 'redirect' | 'hold' = 'ok';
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
    const custom = path.startsWith('/compact/');
    if (custom && action !== 'ok') {
      if (action === 'error') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: compactKey } }));
        return;
      }
      if (action === 'redirect') {
        res.writeHead(307, { location: '/main/v1/chat/completions' }).end();
        return;
      }
      if (action === 'hold') {
        held.emit('started');
        return;
      }
      if (action === 'oversized') {
        answerChat(res, model, 'oversized '.repeat(4000), 100);
        return;
      }
      answerChat(
        res,
        model,
        action === 'empty' ? '' : 'incomplete',
        100,
        action === 'length' ? 'length' : 'stop',
      );
      return;
    }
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
    const text = summary
      ? custom
        ? 'selected summary proof'
        : 'primary summary proof'
      : 'chat reply ' + model;
    const input = summary ? 100 : nextInput;
    if (!summary) nextInput = 100;
    if (path.endsWith('/messages')) answerAnthropic(res, model, text);
    else if (path.endsWith('/chat/completions')) answerChat(res, model, text, input);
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
  const compression: OpenAIConfig = {
    ...config,
    baseUrl: base + '/compact/v1/chat/completions',
    model: 'fixture-summary-model',
    apiKey: compactKey,
    contextWindow: 16384,
    maxOutputTokens: 512,
    outputTokenField: 'max_completion_tokens',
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
    selected?: OpenAIConfig,
    extensions: ExtensionFactory[] = [],
    compactionThreshold: number | 'auto' = 'auto',
  ) {
    const session = await connectSession(
      manager,
      primary,
      [],
      () => systemPrompt,
      extensions,
      selected,
      undefined,
      undefined,
      compactionThreshold,
    );
    sessions.add(session);
    return session;
  }
  return {
    base,
    config,
    compression,
    manager,
    connect,
    requests,
    unexpected,
    setAction(value: typeof action) {
      action = value;
    },
    setInput(value: number) {
      nextInput = value;
    },
    failNextForContext() {
      overflow = true;
    },
    waitForHold: () => once(held, 'started', { signal: AbortSignal.timeout(4000) }),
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

test('manual native compaction uses the independent configured model and executes inline extensions', async (t) => {
  const f = await fixture(t);
  // The default configured provider ID is identical for these two different connections.
  assert.equal(nativeModel(f.config).model.provider, nativeModel(f.compression).model.provider);
  const observed: string[] = [];
  const inline: ExtensionFactory = (pi) => {
    pi.on('session_start', () => {
      observed.push('start');
    });
    pi.on('before_agent_start', (event) => {
      observed.push('prompt');
      return { systemPrompt: event.systemPrompt + '\ninline-extension-proof' };
    });
    pi.on('session_before_compact', (event) => {
      observed.push(event.reason);
    });
    pi.on('session_compact', (event) => {
      observed.push('saved:' + event.fromExtension);
    });
  };
  const session = await f.connect(f.config, f.compression, [inline]);
  await history(session);
  assert.equal(f.requests.filter((request) => request.summary).length, 0);
  const file = f.manager.getSessionFile()!;
  const before = readFileSync(file, 'utf8');
  const result = await session.compact('preserve fixture focus');
  assert.equal(result.summary, 'selected summary proof');
  const entry = latestCompaction(f.manager);
  assert.equal(entry.fromHook, true);
  assert.equal(entry.firstKeptEntryId, result.firstKeptEntryId);
  assert.equal(entry.usage?.output, 5);
  assert.ok(readFileSync(file, 'utf8').startsWith(before), 'raw transcript was changed');
  const [first, second, summary] = f.requests;
  for (const request of [first, second]) {
    assert.equal(request.auth, 'Bearer ' + mainKey);
    assert.equal(request.path, '/main/v1/chat/completions');
    assert.match(JSON.stringify(request.body), /inline-extension-proof/);
    assert.doesNotMatch(JSON.stringify(request.body), /unexpected-/);
  }
  assert.equal(summary.auth, 'Bearer ' + compactKey);
  assert.equal(summary.path, '/compact/v1/chat/completions');
  assert.equal(summary.body.model, f.compression.model);
  assert.equal(summary.body.max_completion_tokens, 512);
  assert.equal(summary.body.tools, undefined);
  assert.match(JSON.stringify(summary.body), /earliest user context/);
  assert.match(JSON.stringify(summary.body), /preserve fixture focus/);
  assert.doesNotMatch(JSON.stringify(summary.body), /latest user context/);
  assert.deepEqual(observed, ['start', 'prompt', 'prompt', 'manual', 'saved:true']);
  assert.equal(existsSync(f.unexpected), false);
  assert.equal(session.model?.id, f.config.model);
  assert.equal(session.agent.state.model.baseUrl, nativeModel(f.config).model.baseUrl);
  await session.prompt('continue');
  const next = f.requests.at(-1)!;
  assert.equal(next.body.model, f.config.model);
  assert.equal(next.auth, 'Bearer ' + mainKey);
  assert.match(JSON.stringify(next.body), /selected summary proof/);
  assert.match(JSON.stringify(next.body), /latest user context/);
  assert.doesNotMatch(JSON.stringify(next.body), /earliest user context/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), new RegExp(mainKey + '|' + compactKey));
});

test('omitted compression configuration leaves Auto on native primary compaction', async (t) => {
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

test('automatic threshold compaction uses configured Anthropic Messages model; rebind keeps the compression profile', async (t) => {
  const f = await fixture(t);
  const selected: OpenAIConfig = {
    ...f.compression,
    baseUrl: f.base + '/compact/v1/messages',
    api: 'anthropic-messages',
    provider: 'minimax',
    model: 'minimax-fixture',
    outputTokenField: undefined,
  };
  const reasons: SessionBeforeCompactEvent['reason'][] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      reasons.push(event.reason);
    });
  };
  const session = await f.connect(f.config, selected, [observe]);
  await session.prompt(oldPrompt);
  f.setInput(7400);
  await session.prompt(recentPrompt);
  assert.deepEqual(reasons, ['threshold']);
  assert.equal(latestCompaction(f.manager).summary, 'selected summary proof');
  const request = f.requests.find((item) => item.summary)!;
  assert.equal(request.path, '/compact/v1/messages');
  assert.equal(request.xApiKey, compactKey);
  assert.equal(request.auth, undefined);
  assert.equal(request.body.model, selected.model);
  assert.equal(request.body.max_tokens, selected.maxOutputTokens);
  assert.equal(session.model?.id, f.config.model);
  const changed = { ...f.config, model: 'changed-primary-model' };
  const replacement = await f.connect(changed, selected, [observe]);
  session.dispose();
  await replacement.prompt(oldPrompt + ' after rebind');
  await replacement.prompt(recentPrompt + ' after rebind');
  await replacement.compact();
  assert.equal(latestCompaction(f.manager).summary, 'selected summary proof');
  assert.equal(replacement.model?.id, changed.model);
  assert.ok(f.requests.filter((item) => item.summary).every((item) => item.xApiKey === compactKey));
  assert.ok(f.requests.filter((item) => !item.summary).every((item) => item.auth === 'Bearer ' + mainKey));
  assert.ok(f.requests.some((item) => item.body.model === changed.model));
});

test('default threshold leaves 6500 tokens uncompacted with an 8192-token window and 1024 output tokens', async (t) => {
  const f = await fixture(t);
  const reasons: SessionBeforeCompactEvent['reason'][] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      reasons.push(event.reason);
    });
  };
  const session = await f.connect(f.config, f.compression, [observe]);
  assert.deepEqual(session.settingsManager.getCompactionSettings(session.model), {
    enabled: true,
    reserveTokens: 1024,
    keepRecentTokens: 2389,
  });
  await session.prompt(oldPrompt);
  f.setInput(6500);
  await session.prompt(recentPrompt);
  assert.deepEqual(reasons, []);
  assert.equal(
    f.manager.getBranch().filter((entry) => entry.type === 'compaction').length,
    0,
    '6500 tokens is above the early 6144 threshold but below the default 7168 threshold',
  );
  assert.equal(f.requests.filter((request) => request.summary).length, 0);
  await session.prompt('continue below the default threshold');
  const next = f.requests.at(-1)!;
  assert.equal(next.body.model, f.config.model);
  assert.match(JSON.stringify(next.body), /latest user context/);
});

test('early auto-compaction triggers at the 6144-token threshold and the session continues afterwards', async (t) => {
  const f = await fixture(t);
  const reasons: SessionBeforeCompactEvent['reason'][] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      reasons.push(event.reason);
    });
  };
  const session = await f.connect(f.config, f.compression, [observe], 75);
  assert.deepEqual(session.settingsManager.getCompactionSettings(session.model), {
    enabled: true,
    reserveTokens: 2049,
    keepRecentTokens: 1228,
  });
  await session.prompt(oldPrompt);
  f.setInput(6500);
  await session.prompt(recentPrompt);
  assert.deepEqual(reasons, ['threshold']);
  assert.equal(latestCompaction(f.manager).summary, 'selected summary proof');
  assert.equal(
    f.requests.filter((request) => request.summary).length,
    1,
    'early threshold uses the configured compression model',
  );
  await session.prompt('continue after early compaction');
  const next = f.requests.at(-1)!;
  assert.equal(next.body.model, f.config.model);
  assert.match(JSON.stringify(next.body), /selected summary proof/);
  assert.doesNotMatch(JSON.stringify(next.body), /earliest user context/);
  assert.match(JSON.stringify(session.messages.at(-1)), /chat reply fixture-main-model/);
  assert.equal(session.model?.id, f.config.model);
});

test('early auto-compaction does not trigger at 6000 tokens and triggers when usage reaches 6500', async (t) => {
  const f = await fixture(t);
  const reasons: SessionBeforeCompactEvent['reason'][] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      reasons.push(event.reason);
    });
  };
  const session = await f.connect(f.config, f.compression, [observe], 75);
  await session.prompt(oldPrompt);
  f.setInput(6000);
  await session.prompt(recentPrompt);
  assert.deepEqual(reasons, []);
  assert.equal(f.manager.getBranch().filter((entry) => entry.type === 'compaction').length, 0);
  assert.equal(f.requests.filter((request) => request.summary).length, 0);
  f.setInput(6500);
  await session.prompt('reach the early threshold on the next turn');
  assert.deepEqual(reasons, ['threshold']);
  assert.equal(latestCompaction(f.manager).summary, 'selected summary proof');
});

test('overflow recovery performs native compaction using the selected model and retries on the primary', async (t) => {
  const f = await fixture(t);
  const events: { reason: string; retry: boolean }[] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on('session_before_compact', (event) => {
      events.push({ reason: event.reason, retry: event.willRetry });
    });
  };
  const session = await f.connect(f.config, f.compression, [observe]);
  await session.prompt(oldPrompt);
  f.failNextForContext();
  await session.prompt(recentPrompt);
  assert.deepEqual(events, [{ reason: 'overflow', retry: true }]);
  const entry = latestCompaction(f.manager);
  assert.match(entry.summary, /selected summary proof/);
  assert.match(entry.summary, /Turn Context \(split turn\)/);
  assert.deepEqual(
    f.requests.map((request) => request.path),
    [
      '/main/v1/chat/completions',
      '/main/v1/chat/completions',
      '/compact/v1/chat/completions',
      '/compact/v1/chat/completions',
      '/main/v1/chat/completions',
    ],
  );
  const final = f.requests.at(-1)!;
  assert.equal(final.body.model, f.config.model);
  assert.equal(final.auth, 'Bearer ' + mainKey);
  assert.match(JSON.stringify(final.body), /selected summary proof/);
  assert.match(JSON.stringify(final.body), /Turn Context \(split turn\)/);
  assert.ok(
    f.requests.some((item) => item.summary && JSON.stringify(item.body).includes('latest user context')),
  );
  assert.match(readFileSync(f.manager.getSessionFile()!, 'utf8'), /latest user context/);
});

for (const mode of [
  'error',
  'empty',
  'length',
  'small-context',
  'invalid-config',
  'oversized',
  'redirect',
] as const) {
  test(`custom compression ${mode} falls back to the original Pi compaction path`, async (t) => {
    const f = await fixture(t);
    const selected = { ...f.compression };
    if (mode === 'small-context') selected.contextWindow = 1024;
    else if (mode === 'invalid-config') selected.apiKey = '';
    else {
      f.setAction(mode);
      if (mode === 'oversized') {
        selected.contextWindow = 32768;
        selected.maxOutputTokens = 12000;
      }
    }
    const session = await f.connect(f.config, selected);
    await history(session);
    const file = f.manager.getSessionFile()!;
    const before = readFileSync(file, 'utf8');
    assert.equal((await session.compact()).summary, 'primary summary proof');
    assert.equal(latestCompaction(f.manager).fromHook, false);
    assert.ok(readFileSync(file, 'utf8').startsWith(before));
    assert.doesNotMatch(readFileSync(file, 'utf8'), new RegExp(compactKey));
    const attempted = f.requests.filter((item) => item.summary);
    const expected =
      mode === 'small-context' || mode === 'invalid-config'
        ? ['/main/v1/chat/completions']
        : ['/compact/v1/chat/completions', '/main/v1/chat/completions'];
    assert.deepEqual(
      attempted.map((item) => item.path),
      expected,
    );
    assert.equal(attempted.at(-1)!.auth, 'Bearer ' + mainKey);
    assert.equal(attempted.at(-1)!.body.model, f.config.model);
    assert.ok(
      f.requests
        .filter((item) => item.path.startsWith('/main/'))
        .every((item) => item.auth === 'Bearer ' + mainKey),
    );
    assert.equal(session.model?.id, f.config.model);
  });
}

test('automatic threshold compaction falls back to the primary after a selected model error', async (t) => {
  const f = await fixture(t);
  f.setAction('error');
  const session = await f.connect(f.config, f.compression);
  await session.prompt(oldPrompt);
  f.setInput(7400);
  await session.prompt(recentPrompt);
  const entry = latestCompaction(f.manager);
  assert.equal(entry.fromHook, false);
  assert.equal(entry.summary, 'primary summary proof');
  assert.deepEqual(
    f.requests.filter((item) => item.summary).map((item) => item.path),
    ['/compact/v1/chat/completions', '/main/v1/chat/completions'],
  );
  assert.doesNotMatch(readFileSync(f.manager.getSessionFile()!, 'utf8'), new RegExp(compactKey));
  await session.prompt('continue');
  assert.match(JSON.stringify(f.requests.at(-1)!.body), /primary summary proof/);
});

test('cancelling the selected model compaction leaves the original transcript and makes no fallback request', async (t) => {
  const f = await fixture(t);
  f.setAction('hold');
  const session = await f.connect(f.config, f.compression);
  await history(session);
  const file = f.manager.getSessionFile()!;
  const before = readFileSync(file, 'utf8');
  const started = f.waitForHold();
  const rejected = assert.rejects(session.compact(), /Compaction cancelled/);
  await started;
  session.abortCompaction();
  await rejected;
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(
    f.requests.filter((item) => item.summary).map((item) => item.path),
    ['/compact/v1/chat/completions'],
  );
  assert.equal(session.model?.id, f.config.model);
});

test('custom 69% triggers on the first whole token at the requested percentage of the main window', async (t) => {
  const f = await fixture(t);
  const session = await f.connect(f.config, f.compression, [], 69);
  const limit = Math.ceil(f.config.contextWindow! * 0.69);
  await session.prompt(oldPrompt);
  // The fixture adds five completion tokens to the reported input usage.
  f.setInput(limit - 6);
  await session.prompt(recentPrompt);
  assert.equal(f.requests.filter(r => r.summary).length, 0);
  f.setInput(limit - 5);
  await session.prompt('cross the exact custom threshold');
  assert.equal(latestCompaction(f.manager).summary, 'selected summary proof');
  assert.equal(f.requests.filter(r => r.summary).length, 1);
});
