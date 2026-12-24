import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, model } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-levels');
mkdirSync(out, { recursive: true });
const server = await fixture(() => '收到限定档位请求');
const harness = await isolatedApp(server, process.argv[2]);
let page;
const errors = [];
const key = 'friend-pi-desktop-fixture-key';
const provider = 'restricted-fixture';
const levels = ['low', 'custom-tier'];
const button = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const configured = async () =>
  (await state()).settings.profiles.find((profile) => profile.provider === provider);
const settings = async () => {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
};
const screenshot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};

try {
  ({ page } = await harness.launch());
  page.on('pageerror', (error) => errors.push(error.message));
  await settings();
  const active = (await state()).settings.profiles.find((profile) => profile.active);
  assert.equal(active.id, 'environment');
  await button('添加供应商').click();
  const form = page.locator('.pi-model-form');
  await form.getByLabel('供应商标识').fill(provider);
  await form.getByLabel('服务地址').fill(server.origin + '/v1');
  await form.getByLabel('API Key', { exact: true }).fill(key);
  await form.getByLabel('型号 ID', { exact: true }).fill(model);
  await button('高级设置').click();
  await form.getByLabel('思考模式').selectOption('reasoning-effort');
  await form.getByPlaceholder('选择或填写服务商支持的档位').fill('low');
  await form.getByLabel('限定可用推理档位').check();
  const scope = form.getByRole('group', { name: '可用推理档位' });
  assert.equal(await scope.getByRole('checkbox', { name: 'low', exact: true }).isDisabled(), true);
  for (const effort of ['none', 'minimal', 'medium', 'high', 'xhigh', 'max']) {
    await scope.getByRole('checkbox', { name: effort, exact: true }).uncheck();
  }
  await form.getByRole('textbox', { name: '自定义档位' }).fill('custom-tier');
  await form.getByRole('button', { name: '添加档位' }).click();
  assert.equal(await scope.getByRole('checkbox', { name: 'custom-tier' }).isChecked(), true);
  assert.deepEqual(
    await form
      .getByLabel('推理档位', { exact: true })
      .locator('option')
      .evaluateAll((nodes) => nodes.map((node) => node.value)),
    ['', ...levels],
  );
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
  assert.equal((await state()).settings.profiles.find((item) => item.active).id, active.id);
  const data = JSON.parse(readFileSync(join(harness.data, 'pi-settings', 'model-settings.json'), 'utf8'));
  assert.deepEqual(
    data.profiles.find((item) => item.id === profile.id).options.reasoningEffortLevels,
    levels,
  );

  const row = page.locator('.pi-model-profile').filter({ has: button('编辑') });
  await row.getByRole('button', { name: '编辑' }).click();
  await form.getByRole('button', { name: '高级设置' }).click();
  assert.equal(await form.getByLabel('限定可用推理档位').isChecked(), true);
  assert.equal(await form.getByLabel('推理档位', { exact: true }).inputValue(), 'low');
  assert.equal(await scope.getByRole('checkbox', { name: 'max', exact: true }).isChecked(), false);
  await form.getByLabel('API 协议').selectOption('anthropic-messages');
  assert.equal(await form.getByLabel('思考模式').inputValue(), 'default');
  await form.getByLabel('思考模式').selectOption('reasoning-effort');
  assert.equal(await form.getByLabel('限定可用推理档位').isChecked(), false);
  assert.equal(await form.getByLabel('推理档位', { exact: true }).inputValue(), '');
  await form.getByRole('button', { name: '取消' }).click();
  assert.deepEqual((await configured()).reasoningEffortLevels, levels);

  await button('返回会话').click();
  const modelButton = page.locator('.pi-model-button').first();
  await modelButton.click();
  await page.locator('.pi-choose-profile').click();
  await page
    .getByRole('option')
    .and(page.locator(`[data-profile-id="${profile.id}"]`))
    .click();
  const slider = page.getByRole('slider', { name: '推理等级' });
  await eventually(
    async () => (await state()).sessions.some((s) => s.profileId === profile.id),
    '模型选择没有生效',
  );
  await slider.waitFor();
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
