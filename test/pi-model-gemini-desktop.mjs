// Isolated desktop acceptance for the native Google Generative AI (Gemini) protocol.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { eventually, fixture } from './pi-desktop-fixture.mjs';
import { addModelService, fillConnection, modelEditorClient, savedModelRow } from './pi-model-editor-fixture.mjs';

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
const harness = await modelEditorClient(server);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const screenshot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};

try {
  page = await harness.launch();
  page.on('pageerror', (error) => findings.errors.push(error.message));
  await button('设置').click();
  const form = await addModelService(page);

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

  await fillConnection(form, { baseUrl, apiKey: key, model: geminiModel });
  const trigger = form.getByRole('button', { name: '推理等级', exact: true });
  assert.equal(await trigger.innerText(), '服务商默认');
  await trigger.press('Enter');
  const menu = form.getByRole('dialog', { name: '选择推理等级' });
  await menu.waitFor();
  assert.deepEqual(
    await menu.getByRole('checkbox').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
    ['none', 'low', 'medium', 'high'],
  );
  assert.equal(await menu.getByRole('checkbox', { checked: true }).count(), 0);
  assert.equal(await menu.getByRole('textbox', { name: '自定义档位' }).count(), 0);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.equal(geminiRequests.length, 0, '选模板、配置和查看档位不应提前发送请求');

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
  const modelId = form.getByLabel('型号 ID', { exact: true });
  // Chromium renders native datalist suggestions outside the document. Check
  // the list actually bound to this input, then enter each returned value.
  const discovered = await modelId.evaluate(input => Array.from(input.list.options, option => option.value));
  assert.deepEqual(discovered, listedModels);
  assert.equal(await modelId.inputValue(), geminiModel);
  const listing = geminiRequests.find(
    (record) => record.method === 'GET' && record.path === '/v1beta/models',
  );
  assert.ok(listing, '获取型号列表未请求 /v1beta/models');
  assert.equal(listing.headers['x-goog-api-key'], key);
  assert.equal(listing.headers.authorization, undefined);
  assert.equal(listing.url.includes(key), false);
  const modelGroup = form.getByRole('button', { name: '模型', exact: true });
  for (const id of [discovered[1], discovered[0]]) {
    await modelId.fill(id);
    await modelGroup.click();
    assert.equal(await modelId.isVisible(), false);
    assert.ok((await modelGroup.innerText()).includes(id));
    await modelGroup.click();
    assert.equal(await modelId.inputValue(), id);
  }
  assert.deepEqual(geminiRequests.map(r => r.method), ['POST', 'GET']);
  findings.checks.push('型号输入框绑定完整 models[]，录入两个候选值后折叠与展开均保留相应型号');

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
  assert.equal(posts.length, 2, '保存模型前应再测试连接一次');
  assert.deepEqual(geminiRequests.map(r => r.method), ['POST', 'GET', 'POST']);
  assert.equal(posts.at(-1).path, `/v1beta/models/${geminiModel}:streamGenerateContent`);
  assert.equal(posts.at(-1).headers['x-goog-api-key'], key);
  assert.ok(!JSON.stringify(await state()).includes(key), 'snapshot 不应包含 API Key');
  findings.checks.push('保存后 snapshot.api=google-generative-ai、status=passed，且未暴露 API Key');

  const row = await savedModelRow(page, saved.id);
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
  assert.equal(await modelId.inputValue(), geminiModel);
  assert.equal(await trigger.innerText(), '服务商默认');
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
  const redact = text => text.replaceAll(key, '[已脱敏]');
  findings.errors = findings.errors.map(redact);
  findings.requests = geminiRequests.map((record) => ({
    method: record.method,
    path: redact(record.path),
    query: redact(record.query),
    googleApiKeyHeader: record.headers['x-goog-api-key'] === key,
    hasAuthorization: record.headers.authorization !== undefined,
    keyInUrl: record.url.includes(key),
  }));
  findings.geminiErrors = geminiErrors.map(redact);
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
