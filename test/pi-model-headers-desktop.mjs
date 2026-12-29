// Isolated desktop acceptance for per-model custom request headers.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, model } from './pi-desktop-fixture.mjs';
import { addModelService, fillConnection, modelEditorClient, savedModelRow } from './pi-model-editor-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-headers');
mkdirSync(out, { recursive: true });
const findings = { passed: false, checks: [], errors: [] };
const fixtureKey = 'friend-pi-desktop-fixture-key';
const provider = 'headers-fixture';
const initialHeaders = { 'X-Organization': 'friend-team', 'X-Trace': 'alpha-1' };
const initialText = Object.entries(initialHeaders).map(([name, value]) => name + ': ' + value).join('\n');
function redact(message) {
  let result = String(message);
  for (const secret of [fixtureKey, ...Object.values(initialHeaders), 'saved-2'])
    result = result.replaceAll(secret, '[已脱敏]');
  return result;
}
const server = await fixture(() => '收到带自定义请求头的请求');
const harness = await modelEditorClient(server);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const profile = async (id) =>
  (await state()).settings.profiles.find((candidate) => candidate.id === id);

try {
  page = await harness.launch();
  page.on('pageerror', (error) => findings.errors.push(redact(error.message)));
  await button('设置').click();
  const form = await addModelService(page);
  await fillConnection(form, { provider, baseUrl: server.origin + '/v1', apiKey: fixtureKey, model });
  const providerName = form.getByRole('textbox', { name: '供应商名称', exact: true });
  const toggle = form.getByRole('button', { name: '自定义请求头', exact: true });
  const headers = form.getByRole('textbox', { name: '自定义请求头', exact: true });
  await toggle.click();
  await headers.fill(initialText);
  const keyInput = form.getByLabel('API Key', { exact: true });
  const address = form.getByLabel('服务地址', { exact: true });
  await providerName.fill('回环服务甲');
  assert.equal(await headers.inputValue(), initialText);
  assert.equal(await keyInput.inputValue(), fixtureKey);
  await address.fill(server.origin + '/other');
  assert.equal(await headers.inputValue(), '');
  assert.equal(await keyInput.inputValue(), '');
  assert.equal(await form.getByRole('button', { name: '保存模型' }).isDisabled(), true);
  await address.fill(server.origin + '/v1');
  await keyInput.fill(fixtureKey);
  await headers.fill(initialText);
  await toggle.click();
  assert.equal(await headers.isVisible(), false);
  findings.checks.push('只改显示名保留草稿，改地址清空密钥与自定义请求头');
  assert.equal(server.requests.length, 0);
  await form.getByRole('button', { name: '测试连接' }).click();
  await page.getByRole('status').filter({ hasText: '连接测试通过' }).waitFor();
  assert.equal(server.requests.at(-1).headers['x-organization'], 'friend-team');
  assert.equal(server.requests.at(-1).headers['x-trace'], 'alpha-1');
  assert.equal(server.requests.at(-1).headers.authorization, 'Bearer ' + fixtureKey);
  findings.checks.push('连接测试请求携带自定义请求头');

  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  const saved = await eventually(async () => {
    const candidate = (await state()).settings.profiles.find((item) => item.provider === provider);
    return candidate?.status === 'passed' ? candidate : undefined;
  }, '带自定义请求头的模型未保存');
  assert.deepEqual(saved.headers, initialHeaders);
  assert.equal(saved.providerName, '回环服务甲');
  assert.equal(server.requests.length, 2);
  assert.ok(!JSON.stringify(await state()).includes(fixtureKey));
  const file = join(harness.data, 'pi-settings', 'model-settings.json');
  const savedText = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(savedText).profiles.find(item => item.id === saved.id).options.headers, initialHeaders);
  assert.ok(!savedText.includes(fixtureKey));
  findings.checks.push('自定义请求头保存到该模型的设置中');

  const row = await savedModelRow(page, saved.id);
  await row.getByRole('button', { name: '编辑' }).click();
  await page.getByRole('heading', { name: '编辑模型' }).waitFor();
  await toggle.click();
  assert.equal(await headers.inputValue(), initialText);
  assert.equal(await keyInput.inputValue(), '');
  assert.equal(await providerName.inputValue(), '回环服务甲');
  await headers.fill('Bad Header: x');
  await form.getByRole('button', { name: '保存模型' }).click();
  await page.getByRole('alert').filter({ hasText: '自定义请求头名称无效' }).waitFor();
  assert.equal(server.requests.length, 2);
  assert.deepEqual((await profile(saved.id)).headers, initialHeaders);
  findings.checks.push('无效请求头名称被拒绝并给出提示，未发送且旧配置不变');

  await headers.fill('X-Trace: saved-2');
  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  await eventually(async () => (await profile(saved.id))?.headers?.['X-Trace'] === 'saved-2', '请求头修改未保存');
  assert.equal(server.requests.at(-1).headers['x-trace'], 'saved-2');
  assert.equal(server.requests.at(-1).headers['x-organization'], undefined);
  findings.checks.push('修改后的请求头用于下一次请求');

  await row.getByRole('button', { name: '编辑' }).click();
  await page.getByRole('heading', { name: '编辑模型' }).waitFor();
  await toggle.click();
  assert.equal(await headers.inputValue(), 'X-Trace: saved-2');
  await headers.fill('');
  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  await eventually(async () => {
    const current = await profile(saved.id);
    return current && Object.keys(current.headers ?? {}).length === 0;
  }, '清空请求头未保存');
  assert.equal(server.requests.at(-1).headers['x-trace'], undefined);

  assert.equal(server.requests.length, 4);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(findings.errors, []);
  findings.checks.push('清空后本地配置与实际请求均无自定义请求头');
  await page.screenshot({ path: join(out, '01-model-headers.png'), animations: 'disabled' });
  findings.passed = true;
} catch (error) {
  findings.errors.push(redact(error instanceof Error ? error.stack ?? error.message : error));
  if (page) await page.screenshot({
    path: join(out, 'failure.png'), animations: 'disabled',
    mask: [page.locator('[name=apiKey], [name=headersText], [role=alert]')],
  }).catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(findings, null, 2));
  await harness.close();
  await server.close();
}
