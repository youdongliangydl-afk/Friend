// test/pi-account-directory.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelRoute } from '../src/pi/account-contract';
import { requestDirectory } from '../src/pi/account-directory';

const route: ModelRoute = {
  provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1',
  label: 'OpenAI', region: '',
};
const key = 'private-account-credential';
const headers = { 'X-Tenant': 'private-tenant-value', 'X-Auth': 'Bearer private-header-token' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function synthetic(...responses: Response[]) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, init: init ?? {} });
    const response = responses.shift();
    if (!response) throw new Error(`synthetic network failure: ${key}`);
    return response;
  };
  return { calls, fetcher };
}

function run(fetcher: typeof fetch, target = route, plan = false, signal = new AbortController().signal) {
  return requestDirectory(target, key, headers, signal, '', fetcher, plan);
}

test('普通目录只做 GET；凭据可以出站，但响应字段及模型文本不能回显凭据', async () => {
  const f = synthetic(json({ data: [
    { id: 'public-model', headers, api_key: key, access_token: 'unrelated-sensitive-field' },
    { id: `model-${key}` },
    { id: headers['X-Tenant'] },
    { id: 'prefix-private-header-token' },
  ] }));
  const reply = await run(f.fetcher);
  assert.deepEqual(reply.catalog?.map(m => m.id), ['public-model']);
  const serialized = JSON.stringify(reply);
  for (const forbidden of [key, headers['X-Tenant'], 'private-header-token', 'unrelated-sensitive-field', '"headers"'])
    assert.ok(!serialized.includes(forbidden));

  assert.equal(f.calls.length, 1);
  const call = f.calls[0]!;
  assert.equal(call.url.href, `${route.baseUrl}/models`);
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.body, undefined);
  assert.equal(call.init.redirect, 'manual');
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.equal(new Headers(call.init.headers).get('x-tenant'), headers['X-Tenant']);
});

test('套餐按原始路由精确匹配，不匹配时连一次 fetch 都不做', async () => {
  const f = synthetic();
  const invalid: ModelRoute[] = [
    { ...route, baseUrl: `${route.baseUrl}/` },
    { ...route, baseUrl: `${route.baseUrl}/responses` },
    { ...route, baseUrl: 'https://api.openai.com:443/v1' },
    { ...route, baseUrl: 'https://other.invalid/v1' },
    { ...route, api: 'openai-completions' },
  ];
  for (const target of invalid) {
    const reply = await run(f.fetcher, target, true);
    assert.deepEqual(reply.catalog, []);
    assert.ok(reply.message);
  }
  assert.equal(f.calls.length, 0);
});

test('套餐仅发送套餐凭据，仅接受明确 visibility=list 的 slug', async () => {
  const f = synthetic(json({ models: [
    { slug: 'listed', visibility: 'list', display_name: key, headers },
    { slug: 'implicit' }, { slug: 'hidden', visibility: 'hide' },
    { slug: 'wrong-case', visibility: 'LIST' }, { id: 'not-a-slug', visibility: 'list' },
    { slug: key, visibility: 'list' }, { slug: 'listed', visibility: 'list' },
  ] }));
  const reply = await requestDirectory(route, key, { ...headers, authorization: 'Bearer override' },
    new AbortController().signal, '', f.fetcher, true);
  assert.deepEqual(reply, { catalog: [{ id: 'listed' }] });
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0]!;
  assert.equal(url.origin + url.pathname, 'https://api.openai.com/v1/models');
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.credentials, 'omit');
  const sent: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => { sent[name] = value; });
  assert.deepEqual(sent, { authorization: `Bearer ${key}` });
});

test('Google 用原目录 URL 翻页；令牌不作为 URL，型号跨页去重', async () => {
  const target: ModelRoute = { ...route, api: 'google-generative-ai', baseUrl: 'https://google.invalid/v1beta' };
  const token = 'next/part?x=1&y=2';
  const model = (name: string) => ({ name: `models/${name}`, supportedGenerationMethods: ['generateContent'] });
  const f = synthetic(
    json({ models: [model('gemini-a')], nextPageToken: token }),
    json({ models: [model('gemini-a'), model('gemini-b')] }),
  );
  const reply = await run(f.fetcher, target);
  assert.deepEqual(reply.catalog?.map(m => m.id), ['gemini-a', 'gemini-b']);
  assert.equal(f.calls.length, 2);
  for (const { url, init } of f.calls) {
    assert.equal(url.origin + url.pathname, `${target.baseUrl}/models`);
    assert.equal(url.searchParams.get('pageSize'), '1000');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), key);
    assert.ok(!url.href.includes(key));
  }
  assert.equal(f.calls[0]!.url.searchParams.get('pageToken'), null);
  assert.equal(f.calls[1]!.url.searchParams.get('pageToken'), token);
  assert.equal(f.calls[0]!.init.signal, f.calls[1]!.init.signal);
});

test('重复分页令牌不导致循环，也不把不完整目录报为空目录成功', async () => {
  const target: ModelRoute = { ...route, api: 'google-generative-ai', baseUrl: 'https://google.invalid/v1beta' };
  const page = { models: [], nextPageToken: 'repeat' };
  const f = synthetic(json(page), json(page));
  const reply = await run(f.fetcher, target);
  assert.deepEqual(reply.catalog, []);
  assert.ok(reply.message);
  assert.equal(reply.state, undefined);
  assert.equal(f.calls.length, 2);
});

test('HTTP 与 HTTP 200 内的业务错误均分类；403/404 不判断账号状态', async () => {
  for (const [status, state] of [[401, 'expired'], [403, undefined], [404, undefined], [429, 'limited']] as const) {
    for (const response of [
      json({ message: key }, status),
      json({ data: [], error: { code: status, message: key, headers } }),
    ]) {
      const reply = await run(synthetic(response).fetcher);
      assert.deepEqual(reply.catalog, []);
      assert.equal(reply.state, state);
      assert.ok(reply.message);
      assert.ok(!JSON.stringify(reply).includes(key));
      assert.ok(!JSON.stringify(reply).includes(headers['X-Tenant']));
    }
  }
  const reply = await run(synthetic(json({ data: [], success: false, message: key })).fetcher);
  assert.ok(reply.message);
  assert.notEqual(reply.state, 'empty');
  assert.ok(!JSON.stringify(reply).includes(key));
});

test('重定向不跟随，Location 不进入回复', async () => {
  const f = synthetic(new Response(null, { status: 307, headers: { Location: `https://other.invalid/${key}` } }));
  const reply = await run(f.fetcher);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.init.redirect, 'manual');
  assert.deepEqual(reply.catalog, []);
  assert.ok(reply.message);
  assert.ok(!JSON.stringify(reply).includes(key));
});

test('正常空目录、坏响应、断网与主动取消互相区分', async () => {
  assert.deepEqual(await run(synthetic(json({ data: [] })).fetcher), { catalog: [], state: 'empty' });
  for (const response of [json({}), new Response('{')]) {
    const reply = await run(synthetic(response).fetcher);
    assert.ok(reply.message);
    assert.notEqual(reply.state, 'empty');
  }
  const offline = await run(synthetic().fetcher);
  assert.equal(offline.state, 'offline');
  assert.ok(!JSON.stringify(offline).includes(key));

  const f = synthetic();
  const controller = new AbortController();
  controller.abort(key);
  assert.deepEqual(await run(f.fetcher, route, false, controller.signal), { catalog: [], state: 'cancelled' });
  assert.equal(f.calls.length, 0);
});

test('无 Content-Length 的合法 JSON 仍受实际读取大小限制', async () => {
  const response = json({ padding: 'x'.repeat(2 * 1024 * 1024), data: [{ id: 'too-late' }] });
  assert.equal(response.headers.get('content-length'), null);
  const reply = await run(synthetic(response).fetcher);
  assert.deepEqual(reply.catalog, []);
  assert.ok(reply.message);
  assert.notEqual(reply.state, 'empty');
});
