import { fixture, isolatedApp, model, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'onboarding');
mkdirSync(dir, { recursive: true });
const endpoint = await fixture((_, i) => (i === 0 ? { httpError: 401 } : 'UI connection verified'));
const harness = await isolatedApp(endpoint, process.argv[2], { environmentModel: false });
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const noUnlock = async () => {
  assert.equal(await page.getByRole('button', { name: /解锁/ }).count(), 0);
  assert.equal(await page.getByLabel(/启动时解锁/).count(), 0);
};
async function restored(id) {
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
  assert.equal(await page.locator('.pi-connect').count(), 0);
  await noUnlock();
  await eventually(
    async () => (await state()).settings.profiles.some((p) => p.id === id && p.active && !p.locked && !p.unlocking),
    '重启后未自动恢复原配置',
  );
}
try {
  ({ page } = await harness.launch());
  await button('测试连接并开始').waitFor();
  assert.equal((await state()).settings.profiles.length, 0);
  await noUnlock();
  await page.screenshot({ path: join(dir, '01-empty.png') });
  assert.equal(await button('测试连接并开始').isDisabled(), true);
  await button('稍后设置').click();
  const box = page.getByRole('textbox', { name: '输入消息', exact: true });
  await box.fill('第一份草稿');
  await box.press('Enter');
  await button('测试连接并开始').waitFor();
  assert.equal(endpoint.requests.length, 0);
  await page.getByLabel('型号 ID', { exact: true }).fill(model);
  await page.getByLabel('服务地址', { exact: true }).fill(endpoint.origin + '/v1');
  const dummy = 'friend-pi-desktop-fixture-key';
  await page.getByLabel('API Key', { exact: true }).fill(dummy);
  await button('测试连接并开始').click();
  await page.getByRole('alert').filter({ hasText: 'HTTP 401' }).waitFor();
  assert.equal((await state()).settings.profiles.length, 0);
  assert.equal(await page.getByLabel('型号 ID', { exact: true }).inputValue(), model);
  const file = join(harness.data, 'pi-settings', 'model-settings.json');
  assert.equal(existsSync(file), false);
  await page.screenshot({ path: join(dir, '01b-retry.png') });
  await button('测试连接并开始').click();
  await box.waitFor();
  assert.equal(await box.inputValue(), '第一份草稿');
  assert.ok(!readFileSync(file, 'utf8').includes(dummy));
  await eventually(
    async () => (await state()).settings.profiles.some((p) => p.active && !p.locked),
    '未自动选中测试成功的首个配置',
  );
  assert.equal(endpoint.requests.length, 2);
  const saved = (await state()).settings.profiles.find((p) => p.active);
  assert.ok(saved?.id);
  assert.equal(
    await page.evaluate((key) => JSON.stringify([localStorage, sessionStorage]).includes(key), dummy),
    false,
  );
  await harness.closeWindow();
  ({ page } = await harness.launch());
  await restored(saved.id);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await eventually(async () => (await input.inputValue()) === '第一份草稿', '首次连接后的草稿未恢复');
  assert.equal(endpoint.requests.length, 2, '启动恢复不应发起模型请求');
  await page.screenshot({ path: join(dir, '01c-restored.png') });

  await input.fill('测试首次连接');
  await input.press('Enter');
  await page.getByText('UI connection verified', { exact: true }).waitFor();
  await page.screenshot({ path: join(dir, '02-chat.png') });
  assert.equal(endpoint.requests.length, 3);
  await page.keyboard.press('Meta+Comma');
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await page.locator('.pi-model-profile').first().waitFor();
  await noUnlock();
  await harness.closeWindow();
  ({ page } = await harness.launch());
  await restored(saved.id);
  assert.equal(endpoint.requests.length, 3, '再次启动不应发起模型请求');
  await page.getByText('UI connection verified', { exact: true }).waitFor();
  await page.screenshot({ path: join(dir, '03-restored.png') });
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  console.log(
    'PASS first connection, draft retention, failed probe without saving, mock Keychain, automatic cold restore, chat, and preserved history without startup traffic',
  );
} catch (error) {
  await page?.screenshot({ path: join(dir, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await harness.close();
  await endpoint.close();
}
