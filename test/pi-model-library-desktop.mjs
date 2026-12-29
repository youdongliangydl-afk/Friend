import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'model-library');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  packaged: !!exe,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  checks: [],
  screenshots: [],
  errors: [],
};
const base = await fixture(() => '环境模型已连接');
const customModel = 'ep-fixture-long-model-20261222';
const peerModel = 'Friend-Library-Peer';
const defaultModel = 'Friend-Library-Default';
const custom = await fixture(() => '使用绑定型号成功。', customModel);
const peer = await fixture(() => '同供应商模型已连接。', peerModel);
const primary = await fixture(() => '默认模型已连接', defaultModel);
// Expose two deterministic fixtures at one provider address; each still verifies its own wire model.
const routingErrors = [];
const groupServer = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const target = new Map([
      [customModel, custom],
      [peerModel, peer],
    ]).get(JSON.parse(body).model);
    assert.ok(target, '同供应商 fixture 收到未知型号');
    const upstream = await fetch(target.origin + '/v1/chat/completions', {
      method: 'POST',
      body,
      headers: { authorization: request.headers.authorization, 'content-type': 'application/json' },
    });
    response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') });
    for await (const chunk of upstream.body) response.write(chunk);
    response.end();
  } catch (error) {
    routingErrors.push(String(error));
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});
groupServer.listen(0, '127.0.0.1');
await once(groupServer, 'listening');
const groupEndpoint = { origin: `http://127.0.0.1:${groupServer.address().port}` };
const client = await isolatedApp(base, exe);
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const button = (name) => page.getByRole('button', { name, exact: true });
const sessionInput = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const modelButton = () => page.locator('.pi-model-button').first();
const row = (id) => page.locator(`[data-pref-anchor="model-${id}"]`);
const handle = (id) => row(id).locator('.pi-model-drag-handle');
const groupOrder = async (id) =>
  row(id)
    .locator('..')
    .locator('.pi-model-profile')
    .evaluateAll((rows) => rows.map((item) => item.dataset.prefAnchor.slice(6)));
const visibility = (id) => row(id).getByRole('switch', { name: '在模型菜单中显示' });
const search = () => page.getByRole('searchbox', { name: '搜索模型或供应商' });
const option = (id) => page.locator(`[role=option][data-profile-id="${id}"]`);
const pickerSearch = () => page.getByRole('combobox', { name: '搜索模型或供应商' });
const requests = () => [base, custom, peer, primary].map((endpoint) => endpoint.requests.length);
const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name);
};
async function launch() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await sessionInput().waitFor();
}
async function settings() {
  await page.keyboard.press('Meta+,');
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await page.getByRole('heading', { name: '模型供应商' }).waitFor();
}
async function openPicker(trigger) {
  await trigger.click();
  await page.locator('.pmp-panel').waitFor();
  const quick = page.locator('.pi-choose-profile');
  if (await quick.isVisible()) await quick.click();
  await pickerSearch().waitFor();
}
async function closePicker() {
  await page.keyboard.press('Escape');
  if (await page.locator('.pmp-panel').isVisible()) await page.keyboard.press('Escape');
  await page.locator('.pmp-panel').waitFor({ state: 'hidden' });
}
async function setAlias(id, name) {
  await row(id).getByRole('button', { name: '设置显示别名' }).click();
  const field = row(id).getByRole('textbox', { name: '模型显示别名' });
  await field.fill(name);
  await field.press('Enter');
  await field.waitFor({ state: 'hidden' });
}

try {
  await launch();
  for (const [endpoint, model, provider] of [
    [groupEndpoint, customModel, 'library-custom'],
    [groupEndpoint, peerModel, 'library-custom'],
    [primary, defaultModel, 'library-default'],
  ]) {
    await act({
      type: 'model',
      op: 'testAndSave',
      model,
      provider,
      api: 'openai-completions',
      baseUrl: endpoint.origin + '/v1',
      apiKey: 'friend-pi-desktop-fixture-key',
    });
  }
  const profiles = (await state()).settings.profiles;
  const customId = profiles.find((profile) => profile.model === customModel).id;
  const peerId = profiles.find((profile) => profile.model === peerModel).id;
  const primaryId = profiles.find((profile) => profile.model === defaultModel).id;
  const pickerOrder = async () =>
    page
      .locator('.pmp-option')
      .evaluateAll(
        (items, ids) => items.map((item) => item.dataset.profileId).filter((id) => ids.includes(id)),
        [customId, peerId],
      );
  await act({ type: 'model', op: 'select', profileId: primaryId });
  const chatId = (await state()).sessions.find((session) => session.kind === 'chat').id;
  const chat = async () => (await state()).sessions.find((session) => session.id === chatId);
  await openPicker(modelButton());
  await option(customId).click();
  await eventually(async () => (await chat()).profileId === customId, '会话未绑定自定义模型');
  await page.locator('.pmp-quick').waitFor();
  await closePicker();
  const before = (await state()).settings.profiles;
  const beforeRequests = requests();

  await settings();
  const initialOrder = await groupOrder(customId);
  assert.ok(initialOrder.includes(customId) && initialOrder.includes(peerId));
  assert.equal(initialOrder.length, 2);
  const [firstId, secondId] = initialOrder;
  const sortedOrder = [secondId, firstId];
  assert.equal(await handle(primaryId).count(), 0);
  assert.equal(await handle('environment').count(), 0);
  await handle(firstId).dragTo(row(secondId));
  await eventually(
    async () => JSON.stringify(await groupOrder(customId)) === JSON.stringify(sortedOrder),
    '同组拖动排序未生效',
  );
  await handle(firstId).press('ArrowUp');
  assert.deepEqual(await groupOrder(customId), initialOrder);
  await handle(firstId).press('ArrowDown');
  assert.deepEqual(await groupOrder(customId), sortedOrder);
  await shot('00-model-order');
  proof.checks.push('同供应商模型真实拖动、键盘上下移动、单模型组隐藏排序手柄');
  assert.equal(await visibility('environment').isDisabled(), true);
  assert.equal(await visibility('environment').isChecked(), true);
  assert.equal(await visibility(primaryId).isDisabled(), true);
  assert.equal(await visibility(primaryId).isChecked(), true);
  assert.equal(await visibility(customId).isChecked(), true);
  await setAlias(customId, '我的测试模型');
  await row(customId).getByText('我的测试模型', { exact: true }).waitFor();
  await row(customId).getByText(customModel, { exact: true }).waitFor();
  await visibility(customId).click();
  assert.equal(await visibility(customId).isChecked(), false);
  assert.deepEqual((await state()).settings.profiles, before);
  assert.deepEqual(requests(), beforeRequests);
  assert.equal((await chat()).profileId, customId);
  await shot('01-library-hidden');
  proof.checks.push('独立显示开关、默认和环境保护、显示别名与真实 ID，保留配置、绑定及测试请求数');

  const group = row(customId).locator('..').locator('.pi-model-provider-toggle');
  await group.click();
  await row(customId).waitFor({ state: 'hidden' });
  await search().fill('我的测试模型');
  await row(customId).waitFor();
  assert.equal(await handle(customId).count(), 0);
  assert.equal(await row(primaryId).count(), 0);
  await search().fill(customModel);
  await row(customId).waitFor();
  await search().fill('无匹配型号');
  await page.getByText('没有匹配的模型', { exact: true }).waitFor();
  await search().press('Escape');
  assert.equal(await search().inputValue(), '');
  await row(customId).waitFor({ state: 'hidden' });
  await page.locator('.pi-model-provider-toggle').filter({ hasText: 'library-custom' }).click();
  await row(customId).waitFor();
  await row(customId).getByRole('button', { name: '设置显示别名' }).click();
  const alias = row(customId).getByRole('textbox', { name: '模型显示别名' });
  await alias.fill('取消此修改');
  await alias.press('Escape');
  await alias.waitFor({ state: 'hidden' });
  await row(customId).getByText('我的测试模型', { exact: true }).waitFor();
  proof.checks.push('别名及真实 ID 搜索、空态、分组折叠、Esc 清空与取消编辑');

  await button('返回会话').click();
  assert.match(await modelButton().getAttribute('title'), /我的测试模型/);
  await openPicker(modelButton());
  assert.equal(await option(customId).getAttribute('aria-selected'), 'true');
  assert.deepEqual(await pickerOrder(), [customId, peerId], '当前或最近使用的型号应先于服务内排序');
  await option(customId).getByText('我的测试模型', { exact: true }).waitFor();
  await shot('02-bound-hidden-model');
  await closePicker();
  await sessionInput().fill('核验隐藏型号实际请求');
  await sessionInput().press('Enter');
  const request = await custom.waitFor(
    (body) => lastUser(body) === '核验隐藏型号实际请求',
    '绑定模型没有收到实际请求',
  );
  assert.equal(request.body.model, customModel);
  await eventually(async () => (await chat()).status === 'idle', '会话未完成');
  await openPicker(modelButton());
  await option(primaryId).click();
  await button('确认切换').click();
  await eventually(async () => (await chat()).profileId === primaryId, '会话未切换型号');
  await closePicker();
  await openPicker(modelButton());
  await pickerSearch().fill(customModel);
  await page.getByText('没有匹配的模型', { exact: true }).waitFor();
  assert.equal(await option(customId).count(), 0);
  await pickerSearch().press('Escape');
  await option(primaryId).waitFor();
  await option('environment').waitFor();
  await shot('03-normal-picker');
  await closePicker();
  proof.checks.push('普通会话保留已绑定隐藏模型并真实执行，切换后隐藏模型退出可选列表');

  await button('个人助理').click();
  await button('助理设置').click();
  await openPicker(button('助理模型'));
  await option(primaryId).waitFor();
  await option('environment').waitFor();
  assert.equal(await option(customId).count(), 0);
  await shot('04-assistant-picker');
  await closePicker();
  await page.getByRole('combobox', { name: '模型模式' }).selectOption('custom');
  await openPicker(button('任务模型'));
  assert.equal(await option(customId).count(), 0);
  await option(primaryId).waitFor();
  await closePicker();
  await button('关闭助理设置').click();
  proof.checks.push('助理模型与任务模型选择器尊重本机菜单偏好');

  await client.closeWindow();
  await launch();
  await eventually(async () => {
    const { profiles } = (await state()).settings;
    return [customId, peerId, primaryId].every(id =>
      profiles.some(profile => profile.id === id && !profile.locked && !profile.unlocking));
  }, '重启后没有自动恢复已保存的模型');
  await settings();
  assert.deepEqual(await groupOrder(customId), sortedOrder);
  assert.equal(await visibility(customId).isChecked(), false);
  await row(customId).getByText('我的测试模型', { exact: true }).waitFor();
  assert.equal(await visibility(primaryId).isDisabled(), true);
  assert.equal(await visibility('environment').isDisabled(), true);
  assert.equal((await state()).settings.profiles.find((profile) => profile.active).id, primaryId);
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(760, 580));
  assert.ok(
    await page.locator('.pref-scroll').evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    '窄窗设置横向溢出',
  );
  await row(customId).scrollIntoViewIfNeeded();
  await shot('05-restarted-narrow-dark');
  await visibility(customId).click();
  assert.equal(await visibility(customId).isChecked(), true);
  await setAlias(customId, '');
  await row(customId).getByText(customModel, { exact: true }).waitFor();
  await button('返回会话').click();
  await openPicker(modelButton());
  assert.deepEqual(await pickerOrder(), [customId, peerId], '当前或最近使用的型号应先于服务内排序');
  await pickerSearch().fill(customModel);
  await option(customId).getByText(customModel, { exact: true }).waitFor();
  await shot('06-restored');
  await pickerSearch().press('Escape');
  await closePicker();
  proof.checks.push('重启保留隐藏、别名及同组顺序，窄窗深色布局，重新显示并恢复原型号 ID，选择器置顶最近使用');

  for (const endpoint of [base, custom, peer, primary]) {
    assert.deepEqual(endpoint.errors, []);
    assert.deepEqual(endpoint.blocked, []);
  }
  assert.deepEqual(routingErrors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await new Promise((done) => {
    groupServer.close(done);
    groupServer.closeAllConnections();
  });
  await Promise.all([base, custom, peer, primary].map((endpoint) => endpoint.close()));
}
