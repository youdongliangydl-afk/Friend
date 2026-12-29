// Build the Pi desktop first, then run node test/pi-companion-model-change-desktop.mjs.
import assert from 'node:assert/strict';
import { eventually, fixture, isolatedApp, model } from './pi-desktop-fixture.mjs';

const otherModel = model + '-second';
const first = await fixture(() => 'first');
const second = await fixture(() => 'second', otherModel);
const client = await isolatedApp(first, undefined, { hidden: true });

try {
  const { app, page } = await client.launch();
  assert(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => !w.isVisible())));
  page.setDefaultTimeout(10_000);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const nav = page.getByRole('complementary', { name: '个人助理导航' });
  const settings = page.getByRole('navigation', { name: '设置导航' });
  const matrix = page.getByRole('table', {name:'各服务的五类数据授权'});
  const edit = label => matrix.getByRole('columnheader').filter({hasText:label}).getByRole('button').click();
  const currentLabel = (name, endpoint) => name + ' · ' + new URL(endpoint.origin).host;
  const openScope = async () => {
    await button('设置', nav).click();
    await button('数据授权', settings).click();
    await matrix.waitFor();
  };
  const allowChat = async () => {
    await page.getByRole('switch', { name: '对话与附件', exact: true }).click();
    await button('核对授权').click();
    await button('确认授权').click();
    await matrix.waitFor();
  };
  await button('Personal Agent').click();
  await button('跳过').click();
  await openScope();
  await edit(currentLabel(model, first));
  await allowChat();

  await button('模型设置', settings).click();
  await button('添加服务').click();
  await page.getByPlaceholder('填写服务地址').fill(second.origin + '/v1');
  await page.getByLabel('型号 ID', { exact: true }).fill(otherModel);
  await page.locator('input[type=password]').last().fill('friend-pi-desktop-fixture-key');
  await button('保存模型').click();
  await page.getByText('连接测试通过，型号已保存', { exact: false }).first().waitFor();
  await button('数据授权', settings).click();
  await edit(currentLabel(otherModel, second));
  await page.getByRole('switch', { name: '应用信息', exact: true }).click();
  await allowChat();
  await button('关闭设置').click();
  if (!await nav.isVisible()) await button('Personal Agent').click();
  await button('主对话', nav).click();

  for (const [name, endpoint, count] of [[otherModel, second, 2], [model, first, 1]]) {
    await page.locator('.pi-model-button:visible').click();
    if (!await page.locator('.pmp-options:visible').isVisible())
      await page.locator('.pi-choose-profile:visible').click();
    await page.locator('.pmp-option:visible').filter({ has: page.getByText(name, { exact: true }) }).click();
    await eventually(async () => page.evaluate(expected => {
      return window.friendPi.snapshot().then(snapshot =>
        snapshot.sessions.find(session => session.id === snapshot.assistantId)?.model === expected);
    }, name), '主对话模型切换失败');
    await openScope();
    const label = currentLabel(name, endpoint);
    await matrix.getByRole('columnheader').filter({hasText:label}).getByText('当前模型').waitFor();
    await edit(label);
    await page.getByText('已授权 ' + count + ' 类数据', { exact: true }).waitFor();
    const checked = page.getByRole('group', { name: label + '的数据用途' }).getByRole('switch', { checked: true });
    assert.equal(await checked.count(), count);
    await button('关闭设置').click();
  }
  assert.deepEqual([...first.errors, ...second.errors], []);
  assert.equal(first.requests.length, 0);
  assert.equal(second.requests.length, 1); // The connection test only.
  console.log('Personal A → B → A retained the expected one / two / one data grants.');
} finally {
  await client.close();
  await Promise.all([first.close(), second.close()]);
}
