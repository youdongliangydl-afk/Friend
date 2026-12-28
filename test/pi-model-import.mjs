import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture, isolatedApp, model, eventually } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-import');
mkdirSync(out, { recursive: true });
const server = await fixture((_, index) => (index === 0 ? { httpError: 401 } : 'Connected'));
const harness = await isolatedApp(server, process.argv[2]);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
try {
  ({ page } = await harness.launch());
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await button('保存到本机').click();
  assert.equal(await page.locator('.pi-model-import input[type=checkbox]').count(), 0);
  await button('测试并设为默认').click();
  await page.getByRole('alert').filter({ hasText: 'HTTP 401' }).waitFor();
  assert.equal((await state()).settings.profiles.length, 1);
  await button('测试并设为默认').click();
  await eventually(
    async () =>
      (await state()).settings.profiles.some(
        (p) => p.active && p.id !== 'environment' && p.model === model && !p.unlocking && !p.locked,
      ),
    '未保存本机默认模型',
  );
  await page.getByText('连接成功，已保存为默认模型', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0, '重试成功后旧错误应消失');
  assert.ok(
    !readFileSync(join(harness.data, 'pi-settings/model-settings.json'), 'utf8').includes(
      'friend-pi-desktop-fixture-key',
    ),
  );
  assert.equal(await button('保存到本机').count(), 0);
  await page.screenshot({ path: join(out, 'imported.png'), scale: 'css' });
  assert.equal(server.requests.length, 2);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.ok(!JSON.stringify(await state()).includes('friend-pi-desktop-fixture-key'));
  console.log(
    'PASS environment import, probe failure and retry, one encrypted default, no key in renderer snapshot',
  );
} finally {
  await harness.close();
  await server.close();
}
