import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { EnvHttpProxyAgent } from 'undici';
import { connectModelRuntime } from '../src/pi/engine-session';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import { withModelProxy, modelProxyBypasses } from '../src/pi/model-proxy';
import { normalizeModelProxy } from '../src/pi/model-proxy-url';
import type { CredentialStorage } from '../src/pi/model-profiles';
import { desktopDefaults, desktopPatch, desktopPrefs } from '../src/pi/preferences';
import { createPiSettings } from '../src/pi/settings';

type InitWithDispatcher = RequestInit & { dispatcher?: unknown };
const context = () =>
  normalizeContext({ messages: [{ role: 'user', content: 'proxy fixture request', timestamp: Date.now() }] });
const model = () =>
  nativeModel({
    baseUrl: 'http://model-proxy-target.invalid/v1',
    apiKey: 'fixture-key',
    model: 'fixture',
  }).model;

async function listen(server: Server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function close(server: Server) {
  server.closeAllConnections();
  server.close();
}

function nonLoopbackIPv4() {
  for (const addresses of Object.values(networkInterfaces()))
    for (const address of addresses ?? [])
      if (address.family === 'IPv4' && !address.internal) return address.address;
  return undefined;
}

function streamBody(content: string) {
  const chunk = {
    id: 'model-proxy-fixture',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fixture',
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

const fakeStorage: CredentialStorage = {
  isAsyncEncryptionAvailable: async () => false,
  encryptStringAsync: async () => Buffer.alloc(0),
  decryptStringAsync: async () => ({ result: '', shouldReEncrypt: false }),
};

test('normalizeModelProxy accepts only plain HTTP(S) proxies and normalizes URL hrefs', () => {
  assert.equal(normalizeModelProxy(''), '');
  assert.equal(normalizeModelProxy('   '), '');
  assert.equal(normalizeModelProxy('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(
    normalizeModelProxy('  HTTP://Proxy.Example.com:8080/  '),
    'http://proxy.example.com:8080',
  );
  assert.throws(() => normalizeModelProxy('https://proxy.example.com:8443/prefix///'), /路径/);
  assert.equal(normalizeModelProxy('http://[::1]:7890/'), 'http://[::1]:7890');

  for (const value of [
    'ftp://x',
    'socks5://127.0.0.1:7890',
    'ws://127.0.0.1:7890',
    'not a url',
    'http://',
    'http://user:pass@proxy.example.com:8080',
    'http://user@proxy.example.com:8080',
    'http://proxy.example.com:8080/prefix',
    'http://proxy.example.com:8080/?x=1',
    'http://proxy.example.com:8080/#fragment',
    'http://proxy.example.com:8080/a b',
    'http://proxy.example.com:8080/a\tb',
    'http://proxy.example.com:8080/a\nb',
    'http://proxy.example.com:8080/\u0000',
    `http://${'a'.repeat(2050)}.example.com`,
  ]) {
    assert.throws(() => normalizeModelProxy(value), /代理地址/, JSON.stringify(value));
  }
  assert.throws(() => normalizeModelProxy('ftp://x'), /http:\/\/ 或 https:\/\//);
  for (const value of [undefined, null, 123, {}, []])
    assert.throws(() => normalizeModelProxy(value), /代理地址/, String(value));
});

test('desktop modelProxy preference defaults empty and desktopPatch validates and normalizes it', () => {
  assert.equal(desktopDefaults.modelProxy, '');
  assert.equal(desktopPrefs().modelProxy, '');
  assert.deepEqual(desktopPatch({ modelProxy: '  http://127.0.0.1:7890/  ' }), {
    modelProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(desktopPatch({ modelProxy: '   ' }), { modelProxy: '' });
  assert.deepEqual(desktopPatch({ theme: 'dark', modelProxy: 'https://proxy.example.com/' }), {
    theme: 'dark',
    modelProxy: 'https://proxy.example.com',
  });
  for (const value of ['ftp://x', 'http://u:p@proxy.example.com', 'http://proxy.example.com/?q=1'])
    assert.throws(() => desktopPatch({ modelProxy: value }), /http:\/\/ 或 https:\/\/|代理地址/);
  assert.throws(() => desktopPatch({ modelProxy: 42 }), /代理地址/);
});

test('withModelProxy injects a cached EnvHttpProxyAgent dispatcher and leaves other init intact', async () => {
  const calls: { input: unknown; init?: InitWithDispatcher }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init: init as InitWithDispatcher | undefined });
    return new Response('stub');
  };

  assert.equal(withModelProxy(undefined, fetcher), fetcher);
  assert.equal(withModelProxy('', fetcher), fetcher);
  assert.equal(withModelProxy('   ', fetcher), fetcher);

  const init: RequestInit = { method: 'POST', headers: { 'x-fixture': '1' }, body: '{}' };
  await withModelProxy('http://127.0.0.1:17891/', fetcher)(
    'https://model-proxy-target.invalid/v1',
    init,
  );
  assert.ok(calls[0].init?.dispatcher instanceof EnvHttpProxyAgent);
  assert.equal(calls[0].init?.method, 'POST');
  assert.deepEqual(calls[0].init?.headers, { 'x-fixture': '1' });
  assert.equal(calls[0].init?.body, '{}');
  assert.equal((init as InitWithDispatcher).dispatcher, undefined, 'caller init must not be mutated');

  await withModelProxy('http://127.0.0.1:17891', fetcher)('https://model-proxy-target.invalid/v1');
  assert.equal(calls[1].init?.dispatcher, calls[0].init?.dispatcher, 'same proxy must reuse the dispatcher');

  await withModelProxy('http://127.0.0.1:17892', fetcher)('https://model-proxy-target.invalid/v1');
  assert.notEqual(calls[2].init?.dispatcher, calls[0].init?.dispatcher, 'different proxies need a new dispatcher');
});

test('withModelProxy keeps loopback targets direct even when the configured proxy is unavailable', async (t) => {
  const hits: string[] = [];
  const target = createServer((request, response) => {
    hits.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/plain' }).end('loopback-direct');
  });
  const port = await listen(target);
  t.after(() => close(target));

  const response = await withModelProxy('http://127.0.0.1:1', globalThis.fetch)(
    `http://127.0.0.1:${port}/direct`,
    { signal: AbortSignal.timeout(5000) },
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'loopback-direct');
  assert.deepEqual(hits, ['/direct']);
});

test('withModelProxy sends non-loopback model targets through the HTTP proxy and records the hit', async (t) => {
  const proxyHits: string[] = [];
  const proxy = createServer((request, response) => {
    proxyHits.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'text/plain' }).end('from-local-proxy');
  });
  const proxyPort = await listen(proxy);
  t.after(() => close(proxy));

  const targetUrl = `http://${nonLoopbackIPv4() ?? '192.0.2.10'}:43111/proxy-target`;
  const response = await withModelProxy(`http://127.0.0.1:${proxyPort}`, globalThis.fetch)(targetUrl, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'from-local-proxy');
  assert.deepEqual(proxyHits, [targetUrl]);
});

test('streamConfiguredModel uses its modelProxy argument for the streaming model request', async (t) => {
  const hits: { url: string; body: string }[] = [];
  const proxy = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    hits.push({ url: request.url ?? '', body });
    response
      .writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      .end(streamBody('streamed-through-proxy'));
  });
  const proxyPort = await listen(proxy);
  t.after(() => close(proxy));

  const stream = await streamConfiguredModel(
    model(),
    context(),
    { apiKey: 'fixture-key', maxRetries: 0, timeoutMs: 5000 },
    undefined,
    `http://127.0.0.1:${proxyPort}`,
  );
  const result = await stream.result();
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(result.content, [{ type: 'text', text: 'streamed-through-proxy' }]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, 'http://model-proxy-target.invalid/v1/chat/completions');
  assert.equal(JSON.parse(hits[0].body).stream, true);
});

test('connectModelRuntime carries config.modelProxy into the actual model request', async (t) => {
  const hits: string[] = [];
  const proxy = createServer(async (request, response) => {
    for await (const _ of request) {
      // Drain the request before sending the SSE fixture.
    }
    hits.push(request.url ?? '');
    response
      .writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      .end(streamBody('through-config-proxy'));
  });
  const proxyPort = await listen(proxy);
  t.after(() => close(proxy));

  const runtime = await connectModelRuntime({
    baseUrl: 'http://model-proxy-target.invalid/v1',
    apiKey: 'fixture-key',
    model: 'fixture',
    modelProxy: `http://127.0.0.1:${proxyPort}`,
  });
  try {
    const stream = runtime.modelRuntime.streamSimple(runtime.model, context(), {
      maxRetries: 0,
      timeoutMs: 5000,
    });
    const result = await stream.result();
    assert.equal(result.stopReason, 'stop');
    assert.deepEqual(result.content, [{ type: 'text', text: 'through-config-proxy' }]);
    assert.deepEqual(hits, ['http://model-proxy-target.invalid/v1/chat/completions']);
  } finally {
    await runtime.modelRuntime.dispose();
  }
});

test('settings.model copies the saved desktop modelProxy into the model config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-model-proxy-settings-'));
  const settings = createPiSettings(
    dir,
    () => {},
    {
      env: {
        FRIEND_BASE_URL: 'http://127.0.0.1:9/v1',
        FRIEND_MODEL: 'fixture',
        FRIEND_API_KEY: 'fixture-key',
      },
      safeStorage: fakeStorage,
    },
  );
  try {
    assert.equal(settings.model().modelProxy, undefined);
    await settings.act({
      type: 'settings',
      patch: { desktop: { modelProxy: ' http://127.0.0.1:7890/ ' } },
    });
    assert.equal(settings.get().desktop?.modelProxy, 'http://127.0.0.1:7890');
    assert.equal(settings.model().modelProxy, 'http://127.0.0.1:7890');

    await settings.act({ type: 'settings', patch: { desktop: { modelProxy: '' } } });
    assert.equal(settings.model().modelProxy, undefined);
  } finally {
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saved desktop modelProxy drives connection tests and model listing dispatchers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-model-proxy-settings-'));
  const settings = createPiSettings(dir, () => {}, { env: {}, safeStorage: fakeStorage });
  const realFetch = globalThis.fetch;
  const calls: { url: string; init?: InitWithDispatcher }[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init as InitWithDispatcher | undefined });
    if (url.endsWith('/models'))
      return new Response(JSON.stringify({ data: [{ id: 'listed-fixture' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    return new Response(streamBody('connection-test-ok'), {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  }) as typeof fetch;
  try {
    await settings.act({
      type: 'settings',
      patch: { desktop: { modelProxy: 'http://127.0.0.1:7890/' } },
    });
    const request = {
      provider: 'proxy-fixture',
      baseUrl: 'https://model-proxy-target.invalid/v1',
      apiKey: 'fixture-key',
    };
    await settings.act({
      ...request,
      type: 'model',
      op: 'testDraft',
      model: 'fixture',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://model-proxy-target.invalid/v1/chat/completions');
    assert.ok(calls[0].init?.dispatcher instanceof EnvHttpProxyAgent);

    const listed = await settings.act({
      ...request,
      type: 'model',
      op: 'listModels',
    });
    assert.deepEqual(listed.models, ['listed-fixture']);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://model-proxy-target.invalid/v1/models');
    assert.ok(calls[1].init?.dispatcher instanceof EnvHttpProxyAgent);
  } finally {
    globalThis.fetch = realFetch;
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused connection through a proxy reports the proxy failure instead of the model-server message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-model-proxy-failure-'));
  const settings = createPiSettings(dir, () => {}, { env: {}, safeStorage: fakeStorage });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
    throw Object.assign(new TypeError('fetch failed'), { cause });
  }) as typeof fetch;
  try {
    await settings.act({ type: 'settings', patch: { desktop: { modelProxy: 'http://127.0.0.1:7890' } } });
    await assert.rejects(
      settings.act({
        type: 'model',
        op: 'testDraft',
        provider: 'proxy-fixture',
        baseUrl: 'https://model-proxy-target.invalid/v1',
        model: 'fixture',
        apiKey: 'fixture-key',
      }),
      /模型请求代理连接失败/,
    );
  } finally {
    globalThis.fetch = realFetch;
    await settings.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modelProxyBypasses matches the exact hosts excluded by noProxy', () => {
  assert.equal(modelProxyBypasses('localhost'), true);
  assert.equal(modelProxyBypasses('foo.localhost'), true);
  assert.equal(modelProxyBypasses('127.0.0.1'), true);
  assert.equal(modelProxyBypasses('[::1]'), true);
  assert.equal(modelProxyBypasses('::1'), true);
  assert.equal(modelProxyBypasses('127.0.0.2'), false);
  assert.equal(modelProxyBypasses('model.example.com'), false);
});
