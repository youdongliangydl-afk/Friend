import { deferred, eventually, fixture, isolatedApp, lastUser, model } from './pi-desktop-fixture.mjs';
import { fillConnection, savedModelRow } from './pi-model-editor-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'onboarding');
mkdirSync(dir, { recursive: true });
const dummy = 'friend-pi-desktop-fixture-key';
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const expected = ['max', 'max', 'max', 'low', 'max'];
const releaseProbe = deferred();
const endpoint = await fixture((_, i) => {
  if (i === 0) return { httpError: 401 };
  if (i === 1) return { content: 'OK', hold: releaseProbe.promise };
  return ['UI connection verified', 'Low verified', 'Default verified'][i - 2];
});
const harness = await isolatedApp(endpoint, process.argv[2], { environmentModel: false, hidden: true });
const file = join(harness.data, 'pi-settings', 'model-settings.json');
let page, app;
let rendererErrors = 0;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const efforts = () => endpoint.requests.map(({ body }) => body.reasoning_effort);
const noUnlock = async () => {
  assert.equal(await page.getByRole('button', { name: /解锁/ }).count(), 0);
  assert.equal(await page.getByLabel(/启动时解锁/).count(), 0);
};
async function hidden() {
  assert.ok(await app.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    return windows.length > 0 && windows.every(w => !w.isVisible() && !w.isFocused());
  }), '首连验收仅允许隐藏、未聚焦的窗口');
}
async function launch() {
  ({ app, page } = await harness.launch());
  await hidden();
  page.on('pageerror', () => rendererErrors++);
}
async function shot(name) {
  await hidden();
  assert.equal(await page.evaluate(key => document.body.innerText.includes(key), dummy), false);
  await page.screenshot({
    path: join(dir, name + '.png'), scale: 'css', animations: 'disabled',
    mask: [page.locator('[name=apiKey], [name=headersText]')],
  });
}
function checkRequests(count) {
  assert.equal(endpoint.requests.length, count);
  assert.deepEqual(efforts(), expected.slice(0, count));
  assert.equal(endpoint.titles.length + endpoint.reviews.length + endpoint.visualReviews.length + endpoint.suggestions.length, 0);
}
function checkOptions(profile) {
  assert.equal(profile.api, 'openai-completions');
  assert.equal(profile.thinkingMode, 'reasoning-effort');
  assert.deepEqual(profile.reasoningEffortLevels, levels);
  assert.equal(profile.reasoningEffort, 'max');
  assert.equal(profile.contextWindow, 128000);
  assert.equal(profile.maxOutputTokens, 4096);
  assert.equal(profile.supportsImages, true);
}
async function checkSaved(id) {
  const snapshot = await state();
  const current = snapshot.settings.profiles.find(p => p.id === id && p.active);
  assert.ok(current && !current.locked && !current.unlocking);
  assert.equal(current.model, model);
  assert.equal(current.status, 'passed');
  checkOptions(current);
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes(dummy));
  checkOptions(JSON.parse(raw).profiles.find(p => p.id === id).options);
  assert.ok(!JSON.stringify(snapshot).includes(dummy));
  assert.equal(await page.evaluate(key => JSON.stringify([localStorage, sessionStorage]).includes(key), dummy), false);
}
async function restored(id) {
  await launch();
  await input().waitFor();
  assert.equal(await page.locator('.pi-connect').count(), 0);
  await noUnlock();
  await eventually(
    async () => (await state()).settings.profiles.some((p) => p.id === id && p.active && !p.locked && !p.unlocking),
    '重启后未自动恢复原配置',
  );
  await checkSaved(id);
}
try {
  await launch();
  await button('测试连接并开始').waitFor();
  assert.equal((await state()).settings.profiles.length, 0);
  await noUnlock();
  await shot('01-empty');
  assert.equal(await button('测试连接并开始').isDisabled(), true);
  await button('稍后设置').click();
  const box = input();
  await box.fill('第一份草稿');
  await box.press('Enter');
  await button('测试连接并开始').waitFor();
  checkRequests(0);

  const form = page.getByRole('form', { name: '连接第一个模型' });
  await fillConnection(form, { baseUrl: endpoint.origin + '/v1', apiKey: dummy, model });
  await form.locator('[name=contextWindow]').fill('128000');
  await form.locator('[name=maxOutputTokens]').fill('4096');
  const menu = form.getByRole('dialog', { name: '选择推理等级' });
  const trigger = form.getByRole('button', { name: '推理等级', exact: true });
  await trigger.press('Enter');
  await menu.waitFor();
  for (const level of levels) await menu.getByRole('checkbox', { name: level, exact: true }).check();
  await menu.getByRole('button', { name: '设为默认 max', exact: true }).click();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
  const checkTags = async () => {
    assert.deepEqual(await form.locator('.rl-tag').evaluateAll(tags => tags.map(t => t.dataset.level)), levels);
    assert.equal(await form.locator('.rl-tag[data-default]').getAttribute('data-level'), 'max');
  };
  await checkTags();
  await shot('01a-levels');
  checkRequests(0);
  await button('测试连接并开始').click();
  await page.getByRole('alert').filter({ hasText: 'HTTP 401' }).waitFor();
  checkRequests(1);
  assert.equal((await state()).settings.profiles.length, 0);
  assert.equal(await page.getByLabel('型号 ID', { exact: true }).inputValue(), model);
  assert.equal(existsSync(file), false);
  await checkTags();
  await shot('01b-retry');

  await button('测试连接并开始').click();
  await eventually(() => endpoint.requests.length === 2, '未收到重试请求');
  assert.ok(await button('稍后设置').isDisabled());
  assert.ok(await form.locator('[type=submit]').isDisabled());
  assert.equal((await state()).settings.profiles.length, 0);
  assert.equal(existsSync(file), false);
  checkRequests(2);
  releaseProbe.resolve();
  await box.waitFor();
  assert.equal(await box.inputValue(), '第一份草稿');
  const saved = await eventually(
    async () => (await state()).settings.profiles.find(p => p.active && !p.locked),
    '未自动选中测试成功的首个配置',
  );
  assert.ok(saved.id);
  await checkSaved(saved.id);
  checkRequests(2);
  await hidden();
  await harness.closeWindow();
  await restored(saved.id);
  await eventually(async () => (await input().inputValue()) === '第一份草稿', '首次连接后的草稿未恢复');
  checkRequests(2);
  await shot('01c-restored');

  // Keep optional reply suggestions out of the wire count. No model settings are injected.
  await page.evaluate(() => window.friendPi.act({
    type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } },
  }));
  const id = (await state()).sessions.find(s => s.kind === 'chat' && !s.parentId).id;
  const session = async () => (await state()).sessions.find(s => s.id === id);
  async function chat(prompt, reply, count) {
    await input().fill(prompt);
    await input().press('Enter');
    await endpoint.waitFor(body => lastUser(body) === prompt, '对话请求未到达回环模型');
    await page.getByText(reply, { exact: true }).waitFor();
    await eventually(async () => (await session()).status === 'idle', '会话未结束');
    checkRequests(count);
    await checkSaved(saved.id);
  }
  await chat('测试首次连接', 'UI connection verified', 3);
  await shot('02-chat');
  await page.keyboard.press('Meta+Comma');
  await page.getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型设置', exact: true }).click();
  const row = await savedModelRow(page, saved.id);
  await page.locator('.pi-model-profile').first().waitFor();
  await noUnlock();
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.locator('.pi-model-form');
  await editor.getByRole('heading', { name: '编辑模型' }).waitFor();
  assert.deepEqual(await editor.locator('.rl-tag').evaluateAll(tags => tags.map(t => t.dataset.level)), levels);
  assert.equal(await editor.locator('.rl-tag[data-default]').getAttribute('data-level'), 'max');
  assert.ok(await editor.getByLabel('API Key', { exact: true }).evaluate(el => el.type === 'password' && !el.value));
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await button('关闭设置').click();
  checkRequests(3);
  await hidden();
  await harness.closeWindow();
  await restored(saved.id);
  checkRequests(3);
  await page.getByText('UI connection verified', { exact: true }).waitFor();
  await shot('03-restored');

  const picker = page.locator('.pi-model-button:visible');
  const slider = page.getByRole('slider', { name: '推理等级', exact: true });
  async function openPicker(level) {
    await picker.click();
    await slider.waitFor();
    assert.deepEqual(JSON.parse(await slider.getAttribute('data-levels')), levels);
    assert.equal(await slider.inputValue(), String(levels.indexOf(level)));
  }
  async function closePicker(level) {
    await slider.press('Escape');
    await page.locator('.pmp-panel').waitFor({ state: 'hidden' });
    await eventually(async () => (await picker.locator('.pi-current-effort').innerText()).toLowerCase() === level,
      '输入区等级未同步');
  }
  await openPicker('max');
  await page.getByRole('group', { name: '主模型档位' }).getByRole('button', { name: 'Low', exact: true }).click();
  await eventually(async () => (await session()).thinkingChoice === 'low', '未切换为 low');
  await closePicker('low');
  checkRequests(3);
  await chat('核对低档', 'Low verified', 4);
  await openPicker('low');
  await button('恢复默认').click();
  await eventually(async () => (await session()).thinkingChoice === undefined, '未恢复默认档');
  await closePicker('max');
  checkRequests(4);
  await chat('核对默认档', 'Default verified', 5);
  await shot('04-default');
  await harness.closeWindow();
  checkRequests(5);
  assert.equal(rendererErrors, 0);
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  writeFileSync(join(dir, 'result.json'), JSON.stringify({
    passed: true, hiddenLaunches: 3, enabled: levels, defaultEffort: saved.reasoningEffort,
    probeEfforts: efforts().slice(0, 2), chatEfforts: efforts().slice(2), extraRequests: 0,
  }, null, 2));
  console.log('PASS first connection, draft, 401 retry, seven levels, mock Keychain, cold restore, chat history and raw max / low / max requests');
} catch (error) {
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  // Playwright errors can include the literal text passed to fill().
  throw new Error(String(error?.stack ?? error).replaceAll(dummy, '[已脱敏]'));
} finally {
  releaseProbe.resolve();
  await harness.close();
  await endpoint.close();
}
