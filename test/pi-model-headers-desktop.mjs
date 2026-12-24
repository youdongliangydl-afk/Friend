// Isolated desktop acceptance for per-model custom request headers.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, model } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-headers');
mkdirSync(out, { recursive: true });
const findings = { passed: false, checks: [], errors: [] };
const fixtureKey = 'friend-pi-desktop-fixture-key';
const provider = 'headers-fixture';
const server = await fixture(() => '收到带自定义请求头的请求');
const harness = await isolatedApp(server, process.argv[2]);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const profile = async (id) =>
  (await state()).settings.profiles.find((candidate) => candidate.id === id);
const settings = async () => {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await page.getByRole('heading', { name: '模型供应商' }).waitFor();
};

try {
  ({ page } = await harness.launch());
  page.on('pageerror', (error) => findings.errors.push(error.message));
  await settings();
  await button('添加供应商').click();
  const form = page.locator('.pi-model-form');
  await form.getByLabel('供应商标识').fill(provider);
  await form.getByLabel('服务地址').fill(server.origin + '/v1');
  await form.getByLabel('API Key', { exact: true }).fill(fixtureKey);
  await form.getByLabel('型号 ID', { exact: true }).fill(model);
  await button('高级设置').click();
  const headers = form.getByLabel('自定义请求头');
  await headers.fill('X-Organization: friend-team\nX-Trace: alpha-1');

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
  assert.deepEqual(saved.headers, { 'X-Organization': 'friend-team', 'X-Trace': 'alpha-1' });
  const file = join(harness.data, 'pi-settings', 'model-settings.json');
  assert.match(readFileSync(file, 'utf8'), /X-Organization/);
  findings.checks.push('自定义请求头保存到该模型的设置中');

  const row = page.locator(`[data-pref-anchor="model-${saved.id}"]`);
  await row.getByRole('button', { name: '编辑' }).click();
  await page.getByRole('heading', { name: '编辑模型' }).waitFor();
  await form.getByRole('button', { name: '高级设置' }).click();
  assert.equal(
    await form.getByLabel('自定义请求头').inputValue(),
    'X-Organization: friend-team\nX-Trace: alpha-1',
  );

  await form.getByLabel('自定义请求头').fill('Bad Header: x');
  await form.getByRole('button', { name: '保存模型' }).click();
  await page.getByRole('alert').filter({ hasText: '自定义请求头名称无效' }).waitFor();
  findings.checks.push('无效请求头名称被拒绝并给出提示');

  await form.getByLabel('自定义请求头').fill('X-Trace: saved-2');
  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  await eventually(async () => (await profile(saved.id))?.headers?.['X-Trace'] === 'saved-2', '请求头修改未保存');
  assert.equal(server.requests.at(-1).headers['x-trace'], 'saved-2');
  assert.equal(server.requests.at(-1).headers['x-organization'], undefined);
  findings.checks.push('修改后的请求头用于下一次请求');

  await row.getByRole('button', { name: '编辑' }).click();
  await page.getByRole('heading', { name: '编辑模型' }).waitFor();
  await form.getByRole('button', { name: '高级设置' }).click();
  await form.getByLabel('自定义请求头').fill('');
  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  await eventually(async () => {
    const current = await profile(saved.id);
    return current && Object.keys(current.headers ?? {}).length === 0;
  }, '清空请求头未保存');
  assert.equal(server.requests.at(-1).headers['x-trace'], undefined);

  await page.screenshot({ path: join(out, '01-model-headers.png'), animations: 'disabled' });
  findings.passed = true;
} catch (error) {
  findings.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
  if (page) await page.screenshot({ path: join(out, 'failure.png'), animations: 'disabled' }).catch(() => {});
  process.exitCode = 1;
} finally {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(out, 'result.json'), JSON.stringify(findings, null, 2));
  await harness.close();
  await server.close();
}
