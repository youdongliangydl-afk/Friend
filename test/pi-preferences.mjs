import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture, isolatedApp, model, eventually, lastUser } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'preferences');
mkdirSync(out, { recursive: true });
const server = await fixture((body) => (lastUser(body).includes('风铃') ? '收到，风铃已响。' : '已连接'));
const app = await isolatedApp(server, process.argv[2]);
let page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const nav = (name) =>
  page.getByRole('navigation', { name: '设置导航' }).getByRole('button', { name, exact: true }).click();
const save = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};
const prefs = async (k, v) =>
  eventually(async () => (await state()).settings.desktop?.[k] === v, '设置未生效 ' + k);
const errors = [];
const start = async () => {
  const open = await app.launch();
  page = open.page;
  page.on('pageerror', (err) => errors.push(err.message));
  await input().waitFor();
  return open.app;
};
try {
  const running = await start();
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '模型', exact: true })
    .click();
  await button('添加供应商').click();
  const form = page.locator('.pi-model-form');
  const provider = form.getByLabel('选择供应商');
  await provider.selectOption('deepseek');
  await form.getByLabel('API Key', { exact: true }).fill('temp-DO-NOT-CARRY');
  await provider.selectOption('anthropic');
  assert.equal(await form.getByLabel('API Key', { exact: true }).inputValue(), '');
  assert.equal(await form.getByLabel('API 协议').inputValue(), 'anthropic-messages');
  await provider.selectOption('');
  await form.getByLabel('服务地址').fill(server.origin + '/v1');
  await form.getByLabel('API Key', { exact: true }).fill('friend-pi-desktop-fixture-key');
  await form.getByLabel('型号 ID', { exact: true }).fill(model);
  await button('高级设置').click();
  await form.getByLabel('上下文长度').fill('65536');
  await form.getByLabel('最大输出（Token）').fill('5000');
  await form.getByLabel('思考模式').selectOption('reasoning-effort');
  await form.getByPlaceholder('选择或填写服务商支持的档位').fill('max');
  await form.getByLabel('思考模式').scrollIntoViewIfNeeded();
  await save('01-model');
  await button('保存模型').click();
  await eventually(
    async () =>
      (await state()).settings.profiles.some((p) => p.reasoningEffort === 'max' && p.status === 'passed'),
    '模型未保存',
  );
  assert.equal(server.requests[0].body.reasoning_effort, 'max');
  assert.ok(!JSON.stringify(await state()).includes('friend-pi-desktop-fixture-key'));
  await page
    .locator('.pi-model-profile')
    .filter({ has: button('编辑') })
    .getByRole('button', { name: '设为默认' })
    .click();
  const unlock = page.getByLabel('启动时解锁此默认模型');
  assert.equal(await unlock.isChecked(), false);
  await unlock.click();
  await eventually(
    async () => (await state()).settings.profiles.some((p) => p.active && p.unlockOnStart),
    '启动解锁未启用',
  );
  await eventually(() => unlock.isChecked(), '启动解锁开关未反映已保存的设置');
  await nav('个性化');
  await page.getByLabel(/自定义指令/).fill('按条列出简短结论。');
  await page.getByLabel(/关于你/).fill('本机测试用户-062');
  await button('保存').click();
  await eventually(
    async () => (await state()).settings.personalization?.about === '本机测试用户-062',
    '个性化设置未保存',
  );
  await nav('通用');
  await button('日常工作').click();
  await prefs('displayMode', 'daily');
  await button('编程开发').click();
  await prefs('displayMode', 'development');
  await page.getByLabel('子 Agent 并发上限').selectOption('2');
  await prefs('childLimit', 2);
  await page.getByRole('switch', { name: '默认展开执行过程' }).click();
  await prefs('expandTools', true);
  await eventually(
    () => page.getByRole('switch', { name: '默认展开执行过程' }).isChecked(),
    '执行开关未回显',
  );
  // 通用 surfaces the same 输入框 / 文件预览 controls, rendered once.
  await page.getByRole('heading', { name: '输入框', exact: true }).waitFor();
  await page.getByRole('heading', { name: '文件预览', exact: true }).waitFor();
  assert.equal(await page.getByRole('switch', { name: '输入框使用纯文本模式' }).count(), 1);
  assert.equal(await page.getByRole('switch', { name: '文件预览自动换行' }).count(), 1);
  const followLabel = (mode) => (mode === 'steer' ? '立即发送' : '排队');
  const initialFollow = (await state()).settings.defaultMode;
  assert.ok(initialFollow === 'followUp' || initialFollow === 'steer', '跟进方式默认值异常');
  const nextFollow = initialFollow === 'followUp' ? 'steer' : 'followUp';
  await page.getByRole('radio', { name: followLabel(nextFollow), exact: true }).click();
  await eventually(async () => (await state()).settings.defaultMode === nextFollow, '通用页跟进方式未保存');
  await eventually(
    async () =>
      (await page.getByRole('radio', { name: followLabel(nextFollow), exact: true }).isChecked()) &&
      !(await page.getByRole('radio', { name: followLabel(initialFollow), exact: true }).isChecked()),
    '通用页跟进方式未回显',
  );
  const generalWrap = page.getByRole('switch', { name: '文件预览自动换行' });
  const initialWrap = await generalWrap.isChecked();
  await generalWrap.setChecked(!initialWrap);
  await prefs('wrapFiles', !initialWrap);
  await eventually(async () => (await generalWrap.isChecked()) === !initialWrap, '通用页换行开关未回显');
  await page.getByRole('heading', { name: '输入框', exact: true }).scrollIntoViewIfNeeded();
  await save('02-general-input-preview');
  // 管理快捷键 uses the shared history + anchor destination and lands on 启用应用快捷键.
  await button('管理快捷键').click();
  await page.getByRole('heading', { name: '输入与快捷键', exact: true }).waitFor();
  await page.locator('.pref-search-highlight[data-pref-anchor="启用应用快捷键"]').waitFor();
  assert.equal(await page.getByRole('heading', { name: '输入框', exact: true }).count(), 1);
  assert.equal(
    await page.getByRole('radio', { name: followLabel(nextFollow), exact: true }).isChecked(),
    true,
  );
  await save('02-general-shortcuts-jump');
  // The independent 输入与快捷键 page reflects the same state and can restore it.
  await page.getByRole('radio', { name: followLabel(initialFollow), exact: true }).click();
  await eventually(
    async () => (await state()).settings.defaultMode === initialFollow,
    '独立页未恢复跟进方式',
  );
  assert.equal(
    await page.getByRole('radio', { name: followLabel(initialFollow), exact: true }).isChecked(),
    true,
  );
  // The independent 文件预览 page reflects the same state and restores the original value.
  await nav('文件预览');
  await page.getByRole('heading', { name: '文件预览', exact: true }).waitFor();
  const independentWrap = page.getByRole('switch', { name: '文件预览自动换行' });
  assert.equal(await independentWrap.isChecked(), !initialWrap);
  await independentWrap.setChecked(initialWrap);
  await prefs('wrapFiles', initialWrap);
  await eventually(async () => (await independentWrap.isChecked()) === initialWrap, '独立页未恢复换行设置');
  await nav('通用');
  await page.getByRole('heading', { name: '通用', exact: true }).waitFor();
  assert.equal(await page.getByRole('switch', { name: '文件预览自动换行' }).isChecked(), initialWrap);
  assert.equal(
    await page.getByRole('radio', { name: followLabel(initialFollow), exact: true }).isChecked(),
    true,
  );
  await save('02-general');
  const settingsScroll = page.locator('.pref-scroll');
  await settingsScroll.evaluate((el) => {
    el.scrollTop = 180;
  });
  const generalScroll = await settingsScroll.evaluate((el) => el.scrollTop);
  assert.ok(generalScroll > 0);
  await nav('外观');
  await button('设置后退').click();
  await page.getByRole('heading', { name: '通用', exact: true }).waitFor();
  await eventually(
    async () => Math.abs((await settingsScroll.evaluate((el) => el.scrollTop)) - generalScroll) < 2,
    '设置后退未恢复滚动位置',
  );
  await page.keyboard.press('Alt+ArrowRight');
  await page.getByRole('heading', { name: '外观', exact: true }).waitFor();
  await button('深色模式').click();
  await prefs('theme', 'dark');
  await page.getByLabel('强调色', { exact: true }).fill('#326E55');
  await page.getByLabel('强调色', { exact: true }).press('Enter');
  await prefs('accentColor', '#326E55');
  const width = page.getByLabel('对话宽度');
  await eventually(() => width.isEnabled(), '对话宽度一直不可用');
  await width.press('End');
  await prefs('chatWidth', 'full');
  await save('03-dark');
  await running.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(850, 670));
  const findSetting = page.getByRole('combobox', { name: '搜索设置' });
  await findSetting.fill('换行');
  await page.getByRole('option', { name: '发送快捷键' }).waitFor();
  await page.getByRole('option', { name: '文件预览自动换行' }).click();
  await page.locator('.pref-search-highlight[data-pref-anchor="文件预览自动换行"]').waitFor();
  assert.equal(await findSetting.inputValue(), '换行');
  await save('04-locate-setting');
  await findSetting.press('Escape');
  assert.equal(await findSetting.inputValue(), '');
  assert.equal(await findSetting.getAttribute('aria-expanded'), 'false');
  await findSetting.click();
  await page.getByRole('option', { name: /文件预览自动换行/ }).waitFor();
  await save('04-recent-settings');
  await findSetting.press('Escape');
  assert.equal(await findSetting.getAttribute('aria-expanded'), 'false');
  await findSetting.blur();
  const backSetting = button('设置后退');
  const forwardSetting = button('设置前进');
  await backSetting.click();
  await page.getByRole('heading', { name: '外观', exact: true }).waitFor();
  await page.keyboard.press('Alt+ArrowRight');
  await page.getByRole('heading', { name: '文件预览', exact: true }).waitFor();
  await findSetting.focus();
  await page.getByRole('option', { name: /文件预览自动换行/ }).click();
  await page.locator('.pref-search-highlight[data-pref-anchor="文件预览自动换行"]').waitFor();
  await findSetting.blur();
  await backSetting.click();
  await page.getByRole('heading', { name: '外观', exact: true }).waitFor();
  await forwardSetting.click();
  await page.getByRole('heading', { name: '文件预览', exact: true }).waitFor();
  await save('04-settings-history');
  await nav('文件预览');
  await page.getByRole('switch', { name: '文件预览自动换行' }).uncheck();
  await prefs('wrapFiles', false);
  await save('04-narrow');
  await nav('输入与快捷键');
  await page.getByLabel('发送快捷键').selectOption('modEnter');
  await prefs('sendKey', 'modEnter');
  await button('返回会话').click();
  const previousChats = (await state()).sessions.map((s) => s.id);
  await page.keyboard.press('Meta+n');
  await eventually(
    async () => (await state()).sessions.some((s) => !previousChats.includes(s.id)),
    '新会话未建立',
  );
  await page.locator('.pi-model-button .pi-current-effort').filter({ hasText: 'max' }).waitFor();
  await input().fill('风铃');
  await input().press('Enter');
  assert.equal(await input().inputValue(), '风铃\n');
  assert.equal(server.requests.length, 1);
  await input().press('Meta+Enter');
  await page.getByText('收到，风铃已响。', { exact: true }).waitFor();
  assert.equal(server.requests.at(-1).body.reasoning_effort, 'max');
  await page.locator('.pi-metrics-inline .pi-context-meter').filter({ hasText: /%/ }).waitFor();
  await save('05-model-sent');
  assert.ok(
    server.requests
      .at(-1)
      .body.messages.some(
        (m) => m.role === 'system' && JSON.stringify(m.content).includes('本机测试用户-062'),
      ),
  );
  await page.locator('.pi-model-button').first().click();
  const strength = page.getByRole('slider', { name: '推理等级' });
  await strength.press('ArrowLeft');
  await eventually(
    async () => (await state()).sessions.some((s) => s.thinkingChoice === 'xhigh'),
    '滑杆第一档未生效',
  );
  await strength.press('ArrowLeft');
  await eventually(
    async () => (await state()).sessions.some((s) => s.thinkingChoice === 'high'),
    '会话级别设置未生效',
  );
  await page.keyboard.press('Escape');
  await input().fill('风铃再响一次');
  await input().press('Meta+Enter');
  await eventually(
    async () =>
      server.requests.some((r) => r.body.reasoning_effort === 'high' && lastUser(r.body) === '风铃再响一次'),
    '本轮请求未传 high',
  );
  await eventually(
    async () => (await state()).sessions.some((s) => s.thinkingChoice === 'high' && s.status === 'idle'),
    '切换后没有执行结束',
  );
  assert.equal((await state()).settings.profiles.find((p) => p.active).reasoningEffort, 'max');
  await app.closeWindow();
  await start();
  const fresh = (await state()).settings;
  assert.ok(fresh.profiles.some((p) => p.active && p.reasoningEffort === 'max' && !p.locked));
  assert.ok((await state()).sessions.some((s) => s.thinkingChoice === 'high'));
  assert.equal(fresh.desktop.sendKey, 'modEnter');
  assert.equal(fresh.desktop.childLimit, 2);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.deepEqual(errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  writeFileSync(
    join(out, 'result.json'),
    JSON.stringify(
      {
        passed: true,
        preferences: fresh.desktop,
        model: server.requests.at(-1).body.model,
        savedEffort: fresh.profiles.find((p) => p.active).reasoningEffort,
        effort: server.requests.at(-1).body.reasoning_effort,
        errors,
      },
      null,
      2,
    ),
  );
  console.log('PASS profile edit / probe / restart / Pi effort / theme / key bindings / narrow navigation');
} catch (error) {
  await save('failed').catch(() => {});
  throw error;
} finally {
  await app.close();
  await server.close();
}
