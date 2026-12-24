import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { connectSession } from '../src/pi/engine-session';
import { nativeBaseUrl, validateModelConfig } from '../src/pi/model-config';
import type { CredentialStorage } from '../src/pi/model-profiles';
import { createPiSettings } from '../src/pi/settings';
import { sessionMode, thinkingChoices } from '../src/pi/session-thinking';
import type { ModelApi, ModelOptions } from '../src/pi/shared';

const fixtureKey = 'fixture-third-party-key';
const baseOptions = { contextWindow: 32768, maxOutputTokens: 2048, timeoutMs: 8000, supportsImages: false };
type WireRequest = {
  path: string;
  method: string;
  auth?: string;
  xApiKey?: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
};

function sse(response: ServerResponse, type: string, data: object) {
  response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}
function chatChunk(
  response: ServerResponse,
  model: string,
  delta: object,
  finishReason: string | null = null,
) {
  response.write(
    `data: ${JSON.stringify({ id: 'completion-fixture', model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
  );
}
function answerResponses(response: ServerResponse) {
  const item = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'OK', annotations: [] }],
  };
  sse(response, 'response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: { ...item, content: [] },
  });
  sse(response, 'response.output_text.delta', {
    type: 'response.output_text.delta',
    output_index: 0,
    delta: 'OK',
  });
  sse(response, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
  sse(response, 'response.completed', {
    type: 'response.completed',
    response: { id: 'response_1', status: 'completed', output: [item] },
  });
  response.end();
}
function answerAnthropic(response: ServerResponse, model: string) {
  sse(response, 'message_start', {
    type: 'message_start',
    message: {
      id: 'message_1',
      model,
      role: 'assistant',
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  });
  sse(response, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  sse(response, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'OK' },
  });
  sse(response, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(response, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 2 },
  });
  sse(response, 'message_stop', { type: 'message_stop' });
  response.end();
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-model-options-'));
  const ciphertexts = new Map<string, string>();
  const calls = { encrypt: 0, decrypt: 0, changed: 0 };
  const safeStorage: CredentialStorage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value) {
      calls.encrypt++;
      const encrypted = Buffer.from(randomUUID());
      ciphertexts.set(encrypted.toString(), value);
      return encrypted;
    },
    async decryptStringAsync(value) {
      calls.decrypt++;
      const cleartext = ciphertexts.get(value.toString());
      if (!cleartext) throw new Error();
      return { result: cleartext, shouldReEncrypt: false };
    },
  };
  const opened = new Set<ReturnType<typeof createPiSettings>>();
  function open() {
    const instance = createPiSettings(
      dir,
      () => {
        calls.changed++;
      },
      { env: {}, safeStorage },
    );
    opened.add(instance);
    return instance;
  }
  const settings = open();
  const requests: WireRequest[] = [];
  let reject = false;
  let tool = false;
  let pagedModels = false;
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const xApiKey = request.headers['x-api-key'];
    requests.push({
      path,
      method: request.method ?? '',
      auth: request.headers.authorization,
      xApiKey: typeof xApiKey === 'string' ? xApiKey : undefined,
      headers: request.headers,
      body,
    });
    if (reject || body.model === 'rejected')
      return response.writeHead(401).end(JSON.stringify({ error: fixtureKey }));
    if (request.method === 'GET' && path.endsWith('/models')) {
      const pageToken = new URL(request.url ?? '/', 'http://localhost').searchParams.get('pageToken');
      if (pagedModels && pageToken === 'page-2')
        return response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ models: [{ name: 'models/third' }, { name: 'models/fourth' }] }));
      return response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          data: [{ id: 'first' }, { id: 'second' }, { id: fixtureKey }],
          models: [{ name: 'models/first' }, { name: 'models/second' }, { name: 'models/' + fixtureKey }],
          ...(pagedModels ? { nextPageToken: 'page-2' } : {}),
        }),
      );
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (path.endsWith('/chat/completions')) {
      if (tool) {
        tool = false;
        chatChunk(response, body.model, {
          role: 'assistant',
          reasoning_content: 'native-thinking-replay',
          tool_calls: [
            {
              id: 'call_fixture',
              index: 0,
              type: 'function',
              function: { name: 'fixture_tool', arguments: '{}' },
            },
          ],
        });
        chatChunk(response, body.model, {}, 'tool_calls');
      } else chatChunk(response, body.model, { role: 'assistant', content: 'OK' }, 'stop');
      return response.end('data: [DONE]\n\n');
    }
    if (path.endsWith('/responses')) return answerResponses(response);
    if (path.endsWith('/v1/messages')) return answerAnthropic(response, body.model);
    if (path.endsWith(':streamGenerateContent')) {
      response.write(
        'data: ' +
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }) +
          '\n\n',
      );
      return response.end();
    }
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    for (const instance of [...opened]) {
      opened.delete(instance);
      await instance.close();
    }
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    settings,
    requests,
    origin,
    calls,
    open,
    reject: (value: boolean) => {
      reject = value;
    },
    setPagedModels: (value: boolean) => {
      pagedModels = value;
    },
    useTool: () => {
      tool = true;
    },
  };
}

test('draft connections dispatch through the selected native Pi protocol with only the chosen thinking control', async (t) => {
  const { settings, requests, origin } = await setup(t);
  async function probe(api: ModelApi, options: ModelOptions, suffix = '/v1') {
    await settings.act({
      type: 'model',
      op: 'testDraft',
      provider: 'fixture',
      model: 'deepseek-alias',
      baseUrl: origin + suffix,
      apiKey: fixtureKey,
      api,
      ...baseOptions,
      ...options,
    });
    return requests.at(-1)!;
  }
  const chatModes: { options: ModelOptions; key?: string; value?: unknown }[] = [
    { options: { thinkingMode: 'default' } },
    { options: { thinkingMode: 'thinking-enabled' }, key: 'thinking', value: { type: 'enabled' } },
    { options: { thinkingMode: 'thinking-disabled' }, key: 'thinking', value: { type: 'disabled' } },
    { options: { thinkingMode: 'enable-thinking' }, key: 'enable_thinking', value: true },
    { options: { thinkingMode: 'disable-thinking' }, key: 'enable_thinking', value: false },
    {
      options: { thinkingMode: 'reasoning-effort', reasoningEffort: 'none' },
      key: 'reasoning_effort',
      value: 'none',
    },
    {
      options: { thinkingMode: 'reasoning-effort', reasoningEffort: 'max' },
      key: 'reasoning_effort',
      value: 'max',
    },
    {
      options: { thinkingMode: 'reasoning-effort', reasoningEffort: 'custom-tier' },
      key: 'reasoning_effort',
      value: 'custom-tier',
    },
  ];
  for (const { options, key, value } of chatModes) {
    const { body, auth, path } = await probe(
      'openai-completions',
      { ...options, outputTokenField: 'max_completion_tokens' },
      '/v1/chat/completions',
    );
    assert.equal(path, '/v1/chat/completions');
    assert.equal(auth, 'Bearer ' + fixtureKey);
    assert.equal(body.max_completion_tokens, 2048);
    assert.equal(body.max_tokens, undefined);
    for (const field of ['thinking', 'enable_thinking', 'reasoning_effort']) {
      assert.deepEqual(body[field], key === field ? value : undefined);
    }
  }
  const responsesDefault = await probe('openai-responses', { thinkingMode: 'default' }, '/v1/responses');
  assert.equal(responsesDefault.path, '/v1/responses');
  assert.equal(responsesDefault.auth, 'Bearer ' + fixtureKey);
  assert.equal(responsesDefault.body.max_output_tokens, 2048);
  assert.equal(responsesDefault.body.reasoning, undefined);
  const responses = await probe(
    'openai-responses',
    { thinkingMode: 'reasoning-effort', reasoningEffort: 'max' },
    '/v1/responses',
  );
  assert.deepEqual(responses.body.reasoning, { effort: 'max', summary: 'auto' });
  const messagesDefault = await probe(
    'anthropic-messages',
    { thinkingMode: 'default' },
    '/anthropic/v1/messages',
  );
  assert.equal(messagesDefault.path, '/anthropic/v1/messages');
  assert.equal(messagesDefault.xApiKey, fixtureKey);
  assert.equal(messagesDefault.body.max_tokens, 2048);
  assert.equal(messagesDefault.body.thinking, undefined);
  const messages = await probe(
    'anthropic-messages',
    { thinkingMode: 'reasoning-effort', reasoningEffort: 'max' },
    '/anthropic/v1',
  );
  assert.deepEqual(messages.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(messages.body.output_config, { effort: 'max' });
  assert.equal(settings.get().profiles.length, 0);
});

test('custom request headers reach connection tests, listings and chat, and reject illegal names or values', async (t) => {
  const { settings, requests, origin, dir } = await setup(t);
  const request = {
    type: 'model' as const,
    provider: 'fixture',
    model: 'deepseek-alias',
    baseUrl: origin + '/v1',
    apiKey: fixtureKey,
    api: 'openai-completions' as const,
    ...baseOptions,
    headers: { 'X-Organization': 'friend-team', 'X-Trace': 'probe-1' },
  };
  await settings.act({ ...request, op: 'testDraft' });
  assert.equal(requests.at(-1)?.headers['x-organization'], 'friend-team');
  assert.equal(requests.at(-1)?.headers['x-trace'], 'probe-1');
  assert.equal(requests.at(-1)?.auth, 'Bearer ' + fixtureKey);
  for (const [api, suffix] of [
    ['openai-responses', '/v1/responses'],
    ['anthropic-messages', '/anthropic/v1/messages'],
  ] as const) {
    await settings.act({
      ...request,
      op: 'testDraft',
      api,
      baseUrl: origin + suffix,
      headers: { 'X-Protocol-Check': api },
    });
    assert.equal(requests.at(-1)?.headers['x-protocol-check'], api, 'custom header missing for ' + api);
  }

  const listing = await settings.act({ ...request, op: 'listModels' });
  assert.ok(listing.models?.includes('first'), 'listModels should still return models');
  assert.equal(requests.at(-1)?.headers['x-organization'], 'friend-team');

  const beforeInvalid = requests.length;
  await assert.rejects(
    settings.act({ ...request, op: 'testDraft', headers: { 'Bad Header': 'x' } }),
    /自定义请求头/,
  );
  await assert.rejects(
    settings.act({ ...request, op: 'testDraft', headers: { 'X-Test': 'line\nbreak' } }),
    /自定义请求头/,
  );
  assert.equal(requests.length, beforeInvalid, 'invalid headers must not reach the provider');

  await settings.act({ ...request, op: 'testAndSave' });
  const saved = settings.get().profiles[0];
  assert.match(readFileSync(join(dir, 'pi-settings', 'model-settings.json'), 'utf8'), /X-Organization/);
  assert.deepEqual(saved.headers, request.headers);
  assert.equal(requests.at(-1)?.headers['x-organization'], 'friend-team');
});

test('Google Generative AI protocol uses its native stream path, API key header and model list shape', async (t) => {
  const { settings, requests, origin, setPagedModels } = await setup(t);
  const request = {
    type: 'model' as const,
    provider: 'google',
    model: 'gemini-2.5-flash',
    baseUrl: origin + '/v1beta',
    apiKey: fixtureKey,
    api: 'google-generative-ai' as const,
    ...baseOptions,
    headers: { 'X-Organization': 'google-team' },
  };
  await settings.act({ ...request, op: 'testDraft' });
  const probe = requests.at(-1)!;
  assert.equal(probe.path, '/v1beta/models/gemini-2.5-flash:streamGenerateContent');
  assert.equal(probe.headers['x-goog-api-key'], fixtureKey);
  assert.equal(probe.headers.authorization, undefined);
  assert.equal(probe.headers['x-organization'], 'google-team');
  assert.equal(
    nativeBaseUrl({ baseUrl: 'https://generativelanguage.googleapis.com', api: 'google-generative-ai' }),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.equal(
    nativeBaseUrl({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
      api: 'google-generative-ai',
    }),
    'https://generativelanguage.googleapis.com/v1beta',
  );
  assert.throws(
    () =>
      nativeBaseUrl({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
        api: 'google-generative-ai',
      }),
    /不要包含 \/models/,
  );
  assert.throws(
    () =>
      validateModelConfig({
        ...request,
        thinkingMode: 'reasoning-effort',
        reasoningEffort: 'max',
      }),
    /Google Generative AI 推理档位/,
  );
  validateModelConfig({ ...request, thinkingMode: 'reasoning-effort', reasoningEffort: 'high' });
  assert.deepEqual(thinkingChoices({ api: 'google-generative-ai', thinkingMode: 'reasoning-effort' }), [
    'none',
    'low',
    'medium',
    'high',
  ]);
  assert.equal((probe.body.contents as { parts: { text: string }[] }[])[0].parts[0].text, 'Reply with OK.');

  const listing = await settings.act({ ...request, op: 'listModels' });
  assert.deepEqual(listing.models, ['first', 'second']);
  assert.equal(requests.at(-1)?.headers['x-goog-api-key'], fixtureKey);
  setPagedModels(true);
  const beforePages = requests.length;
  const paged = await settings.act({ ...request, op: 'listModels' });
  assert.ok(
    paged.models?.includes('third') && paged.models?.includes('fourth'),
    'second Gemini page missing',
  );
  assert.equal(paged.models?.length, 4);
  assert.equal(
    requests.slice(beforePages).filter((row) => row.path.endsWith('/models')).length,
    2,
    'Gemini model listing should fetch the next page token',
  );

  await settings.act({
    ...request,
    op: 'testDraft',
    thinkingMode: 'reasoning-effort',
    reasoningEffort: 'high',
  });
  const thinkingRequest = requests.at(-1)!;
  assert.equal(thinkingRequest.path, '/v1beta/models/gemini-2.5-flash:streamGenerateContent');
  assert.deepEqual((thinkingRequest.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig, {
    includeThoughts: true,
    thinkingBudget: 24576,
  });

  await settings.act({ ...request, op: 'testAndSave' });
  const saved = settings.get().profiles.find((profile) => profile.provider === 'google');
  assert.equal(saved?.api, 'google-generative-ai');
  assert.equal(saved?.status, 'passed');
  assert.equal(requests.at(-1)?.path, '/v1beta/models/gemini-2.5-flash:streamGenerateContent');
});

test('profile edits save only after success, preserve the default, and never reuse a credential across destinations', async (t) => {
  const { settings, requests, origin, dir, reject } = await setup(t);
  const baseUrl = origin + '/v1';
  const form = {
    type: 'model' as const,
    op: 'testAndSave' as const,
    provider: 'deepseek',
    api: 'openai-completions' as const,
    baseUrl,
    model: 'first',
    thinkingMode: 'reasoning-effort' as const,
    reasoningEffort: 'max',
    ...baseOptions,
  };
  await settings.act({ ...form, apiKey: fixtureKey });
  const [primary] = settings.get().profiles;
  assert.equal(primary.active, true);
  assert.equal(primary.status, 'passed');
  assert.equal(primary.provider, 'deepseek');
  assert.equal(primary.reasoningEffort, 'max');
  assert.equal(primary.supportsImages, false);
  const file = join(dir, 'pi-settings', 'model-settings.json');
  const baseline = readFileSync(file, 'utf8');
  await assert.rejects(settings.act({ ...form, profileId: primary.id, model: 'rejected' }), /HTTP 401/);
  assert.equal(readFileSync(file, 'utf8'), baseline);
  assert.equal(settings.model().model, 'first');
  assert.equal(settings.model().apiKey, fixtureKey);
  reject(true);
  await assert.rejects(settings.act({ type: 'model', op: 'test', profileId: primary.id }), /HTTP 401/);
  assert.equal(readFileSync(file, 'utf8'), baseline);
  assert.equal(settings.model().apiKey, fixtureKey);
  reject(false);
  const before = requests.length;
  for (const override of [
    { baseUrl: origin + '/other' },
    { provider: 'other' },
    { api: 'openai-responses' as const },
  ]) {
    await assert.rejects(
      settings.act({ ...form, model: 'second', reuseProfileId: primary.id, ...override }),
      /同一供应商、地址和接口协议/,
    );
  }
  await assert.rejects(
    settings.act({ ...form, profileId: primary.id, baseUrl: origin + '/other' }),
    /输入 API Key/,
  );
  assert.equal(requests.length, before);
  const listed = await settings.act({ ...form, op: 'listModels', model: '', reuseProfileId: primary.id });
  assert.deepEqual(listed.models, ['first', 'second']);
  assert.equal(requests.at(-1)?.path, '/v1/models');
  await settings.act({ ...form, reuseProfileId: primary.id, model: 'second' });
  const second = settings.get().profiles.find((profile) => profile.model === 'second')!;
  assert.equal(second.active, false);
  assert.equal(settings.model(second.id).apiKey, fixtureKey);
  await settings.act({
    ...form,
    profileId: primary.id,
    thinkingMode: 'thinking-disabled',
    reasoningEffort: undefined,
  });
  assert.equal(settings.model().modelProfileId, primary.id);
  assert.equal(settings.model().thinkingMode, 'thinking-disabled');
  assert.equal(settings.model().reasoningEffort, undefined);
  assert.ok(!JSON.stringify(settings.get()).includes(fixtureKey));
  assert.ok(!readFileSync(file, 'utf8').includes(fixtureKey));
});

test('real Pi session preserves native reasoning content for multi-turn tool requests while exposing the chosen control', async (t) => {
  const fixture = await setup(t);
  const dataDir = join(fixture.dir, 'conversation');
  mkdirSync(dataDir);
  const manager = SessionManager.create(fixture.dir, dataDir);
  const session = await connectSession(
    manager,
    {
      provider: 'deepseek',
      api: 'openai-completions',
      baseUrl: fixture.origin + '/v1/chat/completions',
      model: 'deepseek-fixture',
      apiKey: fixtureKey,
      ...baseOptions,
      thinkingMode: 'reasoning-effort',
      reasoningEffort: 'max',
    },
    [
      {
        name: 'fixture_tool',
        label: 'Fixture tool',
        description: 'Return a fixture',
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'tool-fixture-result' }], details: {} }),
      },
    ],
    () => 'Use the fixture tool.',
  );
  t.after(() => session.dispose());
  fixture.useTool();
  await session.prompt('Run the fixture');
  assert.equal(session.thinkingLevel, 'max');
  assert.equal(session.model?.api, 'openai-completions');
  assert.equal(session.model?.input.includes('image'), false);
  const turns = fixture.requests.filter((request) => request.method === 'POST');
  assert.equal(turns.length, 2);
  assert.ok(
    turns.every(
      ({ body, path }) =>
        path === '/v1/chat/completions' && body.reasoning_effort === 'max' && body.thinking === undefined,
    ),
  );
  const replay = (turns[1].body.messages as Array<Record<string, unknown>>).find(
    (message) => message.role === 'assistant' && message.tool_calls,
  );
  assert.equal(replay?.reasoning_content, 'native-thinking-replay');
  assert.match(JSON.stringify(turns[1].body.messages), /tool-fixture-result/);
});

test('real Pi sessions send the configured Responses and Anthropic Messages request formats', async (t) => {
  const fixture = await setup(t);
  for (const { api, suffix } of [
    { api: 'openai-responses' as const, suffix: '/v1/responses' },
    { api: 'anthropic-messages' as const, suffix: '/anthropic/v1/messages' },
  ]) {
    const dataDir = join(fixture.dir, api);
    mkdirSync(dataDir);
    const session = await connectSession(
      SessionManager.create(fixture.dir, dataDir),
      {
        provider: 'fixture',
        api,
        baseUrl: fixture.origin + suffix,
        model: 'native-protocol-model',
        apiKey: fixtureKey,
        ...baseOptions,
        thinkingMode: 'reasoning-effort',
        reasoningEffort: 'max',
      },
      [],
      () => undefined,
    );
    try {
      await session.prompt('Reply with OK');
      assert.equal(session.model?.api, api);
      assert.equal(session.thinkingLevel, 'max');
      const request = fixture.requests.at(-1)!;
      assert.equal(request.path, suffix);
      if (api === 'openai-responses') {
        assert.deepEqual(request.body.reasoning, { effort: 'max', summary: 'auto' });
        assert.equal(request.body.max_output_tokens, baseOptions.maxOutputTokens);
      } else {
        assert.deepEqual(request.body.output_config, { effort: 'max' });
        assert.equal(request.body.max_tokens, baseOptions.maxOutputTokens);
      }
    } finally {
      session.dispose();
    }
  }
});

test('a real Pi session completes using the Google Generative AI protocol', async (t) => {
  const fixture = await setup(t);
  const sessionDir = join(fixture.dir, 'gemini-session');
  mkdirSync(sessionDir);
  const session = await connectSession(
    SessionManager.create(fixture.dir, sessionDir),
    {
      provider: 'fixture',
      api: 'google-generative-ai',
      baseUrl: fixture.origin + '/v1beta',
      model: 'gemini-2.5-flash',
      apiKey: fixtureKey,
      ...baseOptions,
    },
    [],
    () => undefined,
  );
  try {
    await session.prompt('Reply with OK');
    assert.equal(session.model?.api, 'google-generative-ai');
    const request = fixture.requests.at(-1)!;
    assert.match(request.path, /^\/v1beta\/models\/gemini-2\.5-flash:streamGenerateContent$/);
    assert.equal(request.headers['x-goog-api-key'], fixtureKey);
    assert.equal(request.headers.authorization, undefined);
  } finally {
    session.dispose();
  }
});

test('explicit reasoning-effort range is persisted, enforced, and mapped to the provider wire values', async (t) => {
  const { settings, requests, origin, dir } = await setup(t);
  const form = {
    type: 'model' as const,
    op: 'testAndSave' as const,
    provider: 'fixture',
    api: 'openai-completions' as const,
    baseUrl: origin + '/v1',
    model: 'limited',
    apiKey: fixtureKey,
    thinkingMode: 'reasoning-effort' as const,
    reasoningEffort: 'custom-tier',
    reasoningEffortLevels: ['low', 'custom-tier'],
  };
  // A failed validation sends no HTTP request and stores no profile.
  for (const levels of [[], ['low'], ['custom-tier', 'custom-tier'], ['custom-tier', 'bad tier']]) {
    await assert.rejects(settings.act({ ...form, reasoningEffortLevels: levels }), /推理档位/);
  }
  await assert.rejects(
    settings.act({ ...form, thinkingMode: 'default', reasoningEffort: undefined }),
    /推理档位/,
  );
  assert.equal(requests.length, 0);
  assert.deepEqual(settings.get().profiles, []);
  await settings.act({ ...form, op: 'testDraft' });
  assert.equal(settings.get().profiles.length, 0);
  assert.equal(requests.at(-1)?.body.reasoning_effort, 'custom-tier');
  await settings.act(form);
  const [profile] = settings.get().profiles;
  assert.deepEqual(profile.reasoningEffortLevels, form.reasoningEffortLevels);
  assert.deepEqual(thinkingChoices(profile), form.reasoningEffortLevels);
  const disk = JSON.parse(readFileSync(join(dir, 'pi-settings', 'model-settings.json'), 'utf8'));
  assert.deepEqual(disk.profiles[0].options.reasoningEffortLevels, form.reasoningEffortLevels);
  const binding = settings.model(profile.id);
  assert.throws(() => sessionMode(binding, 'max'), /重新选择/);
  const sessionDir = join(dir, 'limited-session');
  mkdirSync(sessionDir);
  const session = await connectSession(
    SessionManager.create(dir, sessionDir),
    sessionMode(binding, 'low'),
    [],
    () => undefined,
  );
  try {
    await session.prompt('Reply OK');
    assert.equal(requests.at(-1)?.body.reasoning_effort, 'low');
  } finally {
    session.dispose();
  }
  await settings.act({ type: 'model', op: 'test', profileId: profile.id });
  assert.equal(requests.at(-1)?.body.reasoning_effort, 'custom-tier');
  await settings.act({
    type: 'model',
    op: 'testAndSave',
    profileId: profile.id,
    model: form.model,
    baseUrl: form.baseUrl,
    timeoutMs: 6000,
  });
  assert.deepEqual(settings.model(profile.id).reasoningEffortLevels, form.reasoningEffortLevels);
  await settings.act({ ...form, profileId: profile.id, reasoningEffortLevels: undefined });
  const legacy = settings.model(profile.id);
  assert.equal(legacy.reasoningEffortLevels, undefined);
  assert.ok(thinkingChoices(legacy).includes('max'));
  assert.ok(thinkingChoices(legacy).includes('custom-tier'));
  await settings.act({ ...form, profileId: profile.id });
  await settings.act({
    type: 'model',
    op: 'testAndSave',
    profileId: profile.id,
    model: form.model,
    baseUrl: form.baseUrl,
    apiKey: fixtureKey,
    api: 'openai-responses',
  });
  assert.equal(settings.model(profile.id).reasoningEffortLevels, undefined);
  assert.equal(settings.model(profile.id).reasoningEffort, undefined);
  assert.equal(requests.at(-1)?.body.reasoning, undefined);
  await settings.act({ type: 'model', op: 'remove', profileId: profile.id });
  assert.equal(settings.get().profiles.length, 0);
});

test('Anthropic ranges accept only its existing protocol levels, retain legacy options and send the selected effort', async (t) => {
  const { settings, origin, requests } = await setup(t);
  const form = {
    type: 'model' as const,
    op: 'testAndSave' as const,
    api: 'anthropic-messages' as const,
    baseUrl: origin + '/anthropic/v1',
    model: 'limited-anthropic',
    apiKey: fixtureKey,
    thinkingMode: 'reasoning-effort' as const,
    reasoningEffort: 'low',
  };
  for (const unsupported of ['minimal', 'custom-tier']) {
    await assert.rejects(settings.act({ ...form, reasoningEffortLevels: ['low', unsupported] }), /推理档位/);
  }
  assert.equal(requests.length, 0);
  await settings.act({ ...form, reasoningEffortLevels: ['low'] });
  const [profile] = settings.get().profiles;
  assert.deepEqual(thinkingChoices(profile), ['low']);
  assert.deepEqual(requests.at(-1)?.body.output_config, { effort: 'low' });
  assert.throws(() => sessionMode(profile, 'max'), /重新选择/);
  assert.deepEqual(thinkingChoices(form), ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
});
