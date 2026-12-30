// Build the Pi desktop first, then run node test/pi-companion-model-change-desktop.mjs.
import assert from 'node:assert/strict';
import { enterPersonal, expectDirectSelection, openModelList } from './pi-model-picker-fixture.mjs';
import { eventually, fixture, model } from './pi-desktop-fixture.mjs';
import { addModelService, fillConnection, modelEditorClient } from './pi-model-editor-fixture.mjs';

const otherModel = model + '-second';
const first = await fixture(() => 'first');
const second = await fixture(() => 'second', otherModel);
const client = await modelEditorClient(first);

try {
  const page = await client.launch();
  page.setDefaultTimeout(10_000);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const nav = await enterPersonal(page);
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
  await openScope();
  await edit(currentLabel(model, first));
  await allowChat();

  const form = await addModelService(page);
  await fillConnection(form, {
    baseUrl: second.origin + '/v1', model: otherModel, apiKey: 'friend-pi-desktop-fixture-key',
  });
  await button('保存模型', form).click();
  await form.waitFor({ state: 'hidden' });
  await page.getByText('连接测试通过，型号已保存', { exact: false }).first().waitFor();
  await button('关闭设置').click();
  await button('主对话', nav).click();
  const trigger = page.locator('.pi-model-button:visible');
  const choose = async (name, once) => {
    await openModelList(page, trigger);
    const option = page.locator('.pmp-option').filter({ has: page.getByText(name, { exact: true }) });
    await option.waitFor();
    if (once) await option.getByText('仅本轮授权 · 对话与引用', { exact: true }).waitFor();
    else assert.doesNotMatch(await option.innerText(), /仅本轮授权/);
    await option.click();
    await expectDirectSelection(page);
    await eventually(async () => page.evaluate(expected => {
      return window.friendPi.snapshot().then(snapshot =>
        snapshot.sessions.find(session => session.id === snapshot.assistantId)?.model === expected);
    }, name), '主对话模型切换失败');
  };
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  const draft = '切换服务前保留草稿';
  await input.fill(draft);
  await choose(otherModel, true);
  assert.equal(await input.inputValue(), draft);
  assert.equal(second.requests.length, 1, '仅授权下一轮，选择时不应发送');
  await choose(model, false);
  await openScope();
  await edit(currentLabel(otherModel, second));
  await page.getByText('已授权 0 类数据', { exact: true }).waitFor();
  await page.getByRole('switch', { name: '应用信息', exact: true }).click();
  await allowChat();
  await button('关闭设置').click();
  if (!await nav.isVisible()) await button('Personal Agent').click();
  await button('主对话', nav).click();

  for (const [name, endpoint, count] of [[otherModel, second, 2], [model, first, 1]]) {
    await choose(name, false);
    assert.equal(await input.inputValue(), draft);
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
  assert.deepEqual([...first.blocked, ...second.blocked], []);
  assert.equal(first.requests.length, 0);
  assert.equal(second.requests.length, 1); // The connection test only.
  console.log('Personal A → B → A retained the expected one / two / one data grants.');
} finally {
  await client.close();
  await Promise.all([first.close(), second.close()]);
}
