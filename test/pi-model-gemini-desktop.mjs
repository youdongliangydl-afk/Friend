// Isolated desktop acceptance for the native Google Generative AI (Gemini) protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-gemini');
mkdirSync(out, { recursive: true });
const findings = { passed: false, checks: [], errors: [] };
const key = 'friend-pi-gemini-desktop-key';
const provider = 'google';
const geminiModel = 'gemini-2.5-flash';
const listedModels = ['gemini-2.5-flash', 'gemini-2.5-pro'];

// The real Gemini API is not OpenAI compatible: it uses streamGenerateContent SSE and a
// models[] list. This server is intentionally independent of the OpenAI fixture endpoint.
const geminiRequests = [];
const geminiErrors = [];
const gemini = createServer(async (request, response) => {
  request.on('error', () => {});
  response.on('error', () => {});
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = new URL(request.url, 'http://127.0.0.1');
    const record = {
      method: request.method,
      url: request.url,
      path: url.pathname,
      query: url.search,
      headers: request.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined,
    };
    geminiRequests.push(record);
    if (
      request.method === 'POST' &&
      url.pathname === `/v1beta/models/${geminiModel}:streamGenerateContent`
    ) {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      response.end(
        'data: ' +
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' },
            ],
          }) +
          '\n\n',
      );
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1beta/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ models: listedModels.map((name) => ({ name: `models/${name}` })) }),
      );
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 404, message: 'unexpected request' } }));
  } catch (error) {
    geminiErrors.push(error instanceof Error ? error.stack ?? error.message : String(error));
    if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
    if (!response.writableEnded) response.end(JSON.stringify({ error: { message: 'fixture error' } }));
  }
});
gemini.listen(0, '127.0.0.1');
await once(gemini, 'listening');
const geminiOrigin = `http://127.0.0.1:${gemini.address().port}`;
const baseUrl = geminiOrigin + '/v1beta';

// Keep the ordinary OpenAI fixture only for the pre-existing environment profile so the
// app starts at the normal settings surface rather than onboarding.
const server = await fixture(() => '收到来自环境模型的回复');
const harness = await isolatedApp(server, process.argv[2]);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const settings = async () => {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await page.getByRole('heading', { name: '模型供应商' }).waitFor();
};
const screenshot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};

try {
  ({ page } = await harness.launch());
  page.on('pageerror', (error) => findings.errors.push(error.message));
  await settings();
  await button('添加供应商').click();
  const form = page.locator('.pi-model-form');

  const template = form.getByLabel('选择供应商');
  const templateLabels = await template
    .locator('option')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ''));
  assert.ok(templateLabels.includes('Google Gemini'), '供应商模板缺少 Google Gemini');
  await template.selectOption('google');
  assert.equal(await form.getByLabel('API 协议').inputValue(), 'google-generative-ai');
  findings.checks.push('Google Gemini 模板可选，并设置 google-generative-ai 协议');

  const api = form.getByLabel('API 协议');
  const apiOptions = await api.locator('option').evaluateAll((nodes) =>
    nodes.map((node) => ({ value: node.value, label: node.textContent?.trim() ?? '' })),
  );
  assert.ok(
    apiOptions.some(
      (option) => option.value === 'google-generative-ai' && option.label === 'Google Generative AI',
    ),
    'API 协议下拉缺少 Google Generative AI',
  );
  await api.selectOption('google-generative-ai');
  assert.equal(await api.inputValue(), 'google-generative-ai');
  findings.checks.push('API 协议下拉包含 Google Generative AI 并可选择它');

  await form.getByLabel('服务地址').fill(baseUrl);
  await form.getByLabel('API Key', { exact: true }).fill(key);
  await form.getByLabel('型号 ID', { exact: true }).fill(geminiModel);

  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '连接测试通过' }).waitFor();
  const probe = await eventually(
    () =>
      geminiRequests.find(
        (record) =>
          record.method === 'POST' &&
          record.path === `/v1beta/models/${geminiModel}:streamGenerateContent`,
      ),
    'Gemini 连接测试未使用原生 streamGenerateContent 路径',
  );
  assert.equal(probe.headers['x-goog-api-key'], key);
  assert.equal(probe.headers.authorization, undefined);
  assert.equal(probe.url.includes(key), false);
  assert.equal(new URL(probe.url, geminiOrigin).searchParams.has('key'), false);
  assert.equal(probe.body.contents[0].parts[0].text, 'Reply with OK.');
  findings.checks.push(
    '测试连接请求命中 /v1beta/models/gemini-2.5-flash:streamGenerateContent，x-goog-api-key 正确且密钥不在 URL',
  );

  await form.getByRole('button', { name: '获取模型', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已获取 2 个型号' }).waitFor();
  const discovered = form.getByLabel('选择已发现模型');
  await discovered.waitFor();
  assert.deepEqual(
    await discovered.locator('option').evaluateAll((nodes) => nodes.map((node) => node.value)),
    ['', ...listedModels],
  );
  assert.equal(await discovered.inputValue(), geminiModel);
  const listing = geminiRequests.find(
    (record) => record.method === 'GET' && record.path === '/v1beta/models',
  );
  assert.ok(listing, '获取型号列表未请求 /v1beta/models');
  assert.equal(listing.headers['x-goog-api-key'], key);
  assert.equal(listing.headers.authorization, undefined);
  assert.equal(listing.url.includes(key), false);
  await discovered.selectOption('gemini-2.5-pro');
  assert.equal(await form.getByLabel('型号 ID', { exact: true }).inputValue(), 'gemini-2.5-pro');
  await discovered.selectOption(geminiModel);
  assert.equal(await form.getByLabel('型号 ID', { exact: true }).inputValue(), geminiModel);
  findings.checks.push('获取型号列表返回 models[] 并可选择，再切回 gemini-2.5-flash');

  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  const saved = await eventually(async () => {
    const candidate = (await state()).settings.profiles.find((item) => item.provider === provider);
    return candidate?.status === 'passed' ? candidate : undefined;
  }, 'Google 协议模型未保存为已通过');
  assert.equal(saved.api, 'google-generative-ai');
  assert.equal(saved.status, 'passed');
  assert.equal(saved.model, geminiModel);
  assert.equal(saved.baseUrl, baseUrl);
  const posts = geminiRequests.filter((record) => record.method === 'POST');
  assert.ok(posts.length >= 2, '保存模型前应再次测试连接');
  assert.equal(posts.at(-1).path, `/v1beta/models/${geminiModel}:streamGenerateContent`);
  assert.equal(posts.at(-1).headers['x-goog-api-key'], key);
  assert.ok(!JSON.stringify(await state()).includes(key), 'snapshot 不应包含 API Key');
  findings.checks.push('保存后 snapshot.api=google-generative-ai、status=passed，且未暴露 API Key');

  const row = page.locator(`[data-pref-anchor="model-${saved.id}"]`);
  await row.getByRole('button', { name: `模型详情 ${saved.model}` }).click();
  const detail = row.locator('dl.pi-model-detail');
  await detail.waitFor();
  await detail.getByText('接口协议', { exact: true }).waitFor();
  await detail.getByText('Google Generative AI', { exact: true }).waitFor();
  await screenshot('01-google-generative-ai');
  findings.checks.push('模型详情界面显示接口协议 Google Generative AI');

  await row.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('heading', { name: '编辑模型' }).waitFor();
  assert.equal(await form.getByLabel('API 协议').inputValue(), 'google-generative-ai');
  await form.getByRole('button', { name: '取消', exact: true }).click();
  findings.checks.push('编辑模型表单回显 Google Generative AI 协议');

  assert.deepEqual(findings.errors, []);
  assert.deepEqual(geminiErrors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  findings.passed = true;
  findings.profileId = saved.id;
  findings.provider = provider;
  findings.model = geminiModel;
  findings.baseUrl = baseUrl;
  process.exitCode = 0;
  console.log('PASS native Google Generative AI protocol in model settings and on the wire');
} catch (error) {
  findings.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
  if (page)
    await page
      .screenshot({ path: join(out, 'failure.png'), animations: 'disabled' })
      .catch(() => {});
  process.exitCode = 1;
} finally {
  findings.requests = geminiRequests.map((record) => ({
    method: record.method,
    path: record.path,
    query: record.query,
    googleApiKeyHeader: record.headers['x-goog-api-key'] === key,
    hasAuthorization: record.headers.authorization !== undefined,
    keyInUrl: record.url.includes(key),
  }));
  findings.geminiErrors = geminiErrors;
  writeFileSync(join(out, 'result.json'), JSON.stringify(findings, null, 2));
  try {
    await harness.close();
  } finally {
    try {
      await server.close();
    } finally {
      await new Promise((done) => {
        gemini.close(done);
        gemini.closeAllConnections?.();
      });
    }
  }
}
