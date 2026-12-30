import assert from 'node:assert/strict';
import { expectDirectSelection, openModelList } from './pi-model-picker-fixture.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, lastUser, model } from './pi-desktop-fixture.mjs';
import { addModelService, fillConnection, modelEditorClient, savedModelRow } from './pi-model-editor-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-levels');
mkdirSync(out, { recursive: true });
const server = await fixture(() => '收到限定档位请求');
const harness = await modelEditorClient(server);
let page;
const errors = [];
const key = 'friend-pi-desktop-fixture-key';
const provider = 'restricted-fixture';
const levels = ['low', 'custom-tier'];
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const configured = async () =>
  (await state()).settings.profiles.find((profile) => profile.provider === provider);
const screenshot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};

try {
  page = await harness.launch();
  page.on('pageerror', (error) => errors.push(error.message));
  await button('设置').click();
  const active = (await state()).settings.profiles.find((profile) => profile.active);
  assert.equal(active.id, 'environment');
  const form = await addModelService(page);
  await fillConnection(form, { provider, baseUrl: server.origin + '/v1', apiKey: key, model });
  const images = form.getByRole('checkbox', { name: '允许发送图片输入' });
  assert.equal(await images.isChecked(), true);
  await images.uncheck();
  const trigger = form.getByRole('button', { name: '推理等级', exact: true });
  const menu = form.getByRole('dialog', { name: '选择推理等级' });
  const scope = menu.getByRole('group', { name: '可用推理档位' });
  const option = name => scope.getByRole('checkbox', { name, exact: true });
  const enabled = () => scope.getByRole('checkbox', { checked: true })
    .evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
  const tags = () => form.locator('.rl-tag').evaluateAll(nodes => nodes.map(node => node.dataset.level));
  const closeMenu = async () => {
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate(node => document.activeElement === node), true);
  };

  assert.equal(await trigger.innerText(), '服务商默认');
  assert.doesNotMatch(await form.innerText(), /思考模式|对象字段|布尔字段/);
  await trigger.press('Enter');
  await menu.waitFor();
  assert.deepEqual(await enabled(), []);
  await option('low').check();
  assert.equal(await option('low').isDisabled(), true);
  for (const effort of ['none', 'minimal', 'medium', 'high', 'xhigh', 'max']) {
    await option(effort).check();
    await option(effort).uncheck();
  }
  await menu.getByRole('button', { name: '设为默认 max', exact: true }).click();
  assert.deepEqual(await enabled(), ['low', 'max']);
  await closeMenu();
  assert.equal(await form.locator('.rl-tag[data-default]').getAttribute('data-level'), 'max');
  await form.getByRole('button', { name: '移除 max', exact: true }).click();
  assert.equal(await form.locator('.rl-tag[data-default]').getAttribute('data-level'), 'low');
  await trigger.press('Space');
  await menu.getByRole('textbox', { name: '自定义档位' }).fill('custom-tier');
  await menu.getByRole('button', { name: '添加档位' }).click();
  assert.equal(await option('custom-tier').isChecked(), true);
  assert.deepEqual(await enabled(), levels);
  await closeMenu();
  assert.deepEqual(await tags(), levels);
  assert.equal(await images.isChecked(), false);
  assert.equal(server.requests.length, 0, '配置档位时不应自动探测');
  await screenshot('01-defined-range');
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '连接测试通过' }).waitFor();
  assert.equal(server.requests.at(-1).body.reasoning_effort, 'low');
  assert.equal(await configured(), undefined);
  await form.getByRole('button', { name: '保存模型' }).click();
  await form.waitFor({ state: 'hidden' });
  await eventually(async () => (await configured())?.status === 'passed', '限定范围未保存');
  const profile = await configured();
  assert.deepEqual(profile.reasoningEffortLevels, levels);
  assert.equal(profile.reasoningEffort, 'low');
  assert.equal(profile.supportsImages, false);
  assert.deepEqual(server.requests.map(r => r.body.reasoning_effort), ['low', 'low']);
  assert.equal((await state()).settings.profiles.find((item) => item.active).id, active.id);
  const data = JSON.parse(readFileSync(join(harness.data, 'pi-settings', 'model-settings.json'), 'utf8'));
  const stored = data.profiles.find(item => item.id === profile.id).options;
  assert.deepEqual(stored.reasoningEffortLevels, levels);
  assert.equal(stored.reasoningEffort, 'low');
  assert.equal(stored.supportsImages, false);

  const row = await savedModelRow(page, profile.id);
  await row.getByRole('button', { name: '编辑' }).click();
  await form.getByRole('heading', { name: '编辑模型' }).waitFor();
  assert.deepEqual(await tags(), levels);
  assert.equal(await images.isChecked(), false);
  await images.check();
  await trigger.press('Enter');
  await menu.waitFor();
  assert.deepEqual(await enabled(), levels);
  assert.equal(await option('low').isDisabled(), true);
  assert.equal(await option('max').isChecked(), false);
  await closeMenu();
  await form.getByLabel('API 协议').selectOption('anthropic-messages');
  assert.equal(await trigger.innerText(), '服务商默认');
  assert.deepEqual(await tags(), []);
  await trigger.press('Enter');
  await menu.waitFor();
  assert.deepEqual(await enabled(), []);
  assert.deepEqual(
    await scope.getByRole('checkbox').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(await menu.getByRole('textbox', { name: '自定义档位' }).count(), 0);
  await closeMenu();
  await form.getByRole('button', { name: '取消' }).click();
  await form.waitFor({ state: 'hidden' });
  assert.deepEqual((await configured()).reasoningEffortLevels, levels);
  assert.equal((await configured()).supportsImages, false);
  assert.equal(server.requests.length, 2, '取消编辑不得发出请求');

  await button('关闭设置').click();
  const modelButton = page.locator('.pi-model-button:visible');
  await openModelList(page, modelButton);
  await page
    .getByRole('option')
    .and(page.locator(`[data-profile-id="${profile.id}"]`))
    .click();
  const slider = page.getByRole('slider', { name: '推理等级' });
  await eventually(
    async () => (await state()).sessions.some((s) => s.profileId === profile.id),
    '模型选择没有生效',
  );
  await expectDirectSelection(page);
  assert.equal(server.requests.length, 2, '切换模型不得自动发送');
  await modelButton.click();
  await slider.waitFor();
  assert.deepEqual(JSON.parse(await slider.getAttribute('data-levels')), levels);
  assert.equal(await slider.inputValue(), '0');
  await slider.press('End');
  await eventually(
    async () =>
      (await state()).sessions.some(
        (item) => item.profileId === profile.id && item.thinkingChoice === 'custom-tier',
      ),
    '会话未选择自定义档位',
  );
  await screenshot('02-session-range');
  await slider.press('Escape');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('验证限定范围自定义档位');
  await input.press('Enter');
  const sent = await server.waitFor(
    (body) => lastUser(body) === '验证限定范围自定义档位' && body.reasoning_effort === 'custom-tier',
    '模型未收到自定义档位',
  );
  await page.getByText('收到限定档位请求', { exact: true }).waitFor();
  assert.equal(
    server.requests.some((record) => record.body.reasoning_effort === 'max'),
    false,
  );
  assert.equal((await configured()).reasoningEffort, 'low');
  assert.equal((await state()).settings.profiles.find((item) => item.active).id, active.id);
  assert.ok(!JSON.stringify(await state()).includes(key));
  assert.deepEqual(errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  writeFileSync(
    join(out, 'result.json'),
    JSON.stringify(
      {
        passed: true,
        provider,
        configuredLevels: levels,
        defaultEffort: profile.reasoningEffort,
        supportsImages: profile.supportsImages,
        actualRequestEfforts: server.requests.map((record) => record.body.reasoning_effort),
        selectedSessionEffort: sent.body.reasoning_effort,
        defaultProfile: active.id,
      },
      null,
      2,
    ),
  );
  console.log(
    'PASS user-defined reasoning range, profile persistence, protocol reset, and session wire effort',
  );
} finally {
  await harness.close();
  await server.close();
}
