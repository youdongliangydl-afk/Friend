import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'doro-mac');
mkdirSync(output, { recursive: true });
const builds = exe
  ? [resolve(dirname(exe), '../Resources/app/dist-pi'), resolve(dirname(exe), '../Resources/dist-pi')]
  : [join(repo, 'dist-pi')];
const build = builds.find((path) => existsSync(join(path, 'build-info.json'))) ?? builds[0];
const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  checks: [],
  screenshots: [],
};
// The model endpoint stays up only so the real app starts normally; this test never reaches the model.
const endpoint = await fixture(() => {
  throw new Error('本机 Mac 设置验收不应请求模型或触发 Mac 工具');
});
const client = await isolatedApp(endpoint, exe);
const OFF = { control: 'off', mail: 'off', calendar: false, watchCalendar: false, visual: false };
let page;
let app;
let id;

const state = () => page.evaluate(() => window.friendPi.snapshot());
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const button = (name) => page.getByRole('button', { name, exact: true }).first();
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screenshots.push(name + '.png');
};
const macButton = () => page.getByRole('button', { name: '本机 Mac', exact: true }).first();

async function start() {
  ({ page, app } = await client.launch());
  await input().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await button('Doro助理').click();
  await button('助理设置').waitFor();
  const snapshot = await state();
  assert.ok(snapshot.assistantId, '应存在 Doro 助理');
  if (id) assert.equal(snapshot.assistantId, id, '重启后助理身份保留');
  id = snapshot.assistantId;
}

/** Only exercises the settings entry and its state; never asks for Mac permission or runs a Mac tool. */
async function openMacSettings() {
  if (
    !(await macButton()
      .isVisible()
      .catch(() => false))
  ) {
    if (
      !(await page
        .locator('.pia-assistant-settings')
        .isVisible()
        .catch(() => false))
    ) {
      const toggle = button('助理设置');
      if (await toggle.isVisible().catch(() => false)) await toggle.click();
      await page.locator('.pia-assistant-settings').first().waitFor();
    }
    if (
      !(await macButton()
        .isVisible()
        .catch(() => false)) &&
      (await page
        .getByRole('button', { name: '通用', exact: true })
        .first()
        .isVisible()
        .catch(() => false))
    )
      await page.getByRole('button', { name: '通用', exact: true }).first().click();
  }
  await macButton().waitFor();
  const before = await page.locator('body').innerText();
  const dialogs = await page.locator('[role="dialog"]').count();
  await macButton().click();
  await eventually(
    async () =>
      (await page.locator('[role="dialog"]').count()) > dialogs ||
      (await page.locator('body').innerText()) !== before,
    '本机 Mac 设置未打开',
  );
}

function mac(ownerId, action, patch) {
  return page.evaluate(
    ({ ownerId, action, patch }) => {
      const request = { ownerId, action };
      if (patch !== undefined) request.patch = patch;
      return window.friendPi.doroMac(request);
    },
    { ownerId, action, patch },
  );
}

async function read(ownerId = id) {
  const value = await mac(ownerId, 'read');
  assert.ok(value && value.policy && !value.error, 'read 应返回策略: ' + JSON.stringify(value));
  assert.equal(typeof value.paused, 'boolean', 'paused 应为布尔值');
  return value;
}

async function mutate(action, patch) {
  const value = await mac(id, action, patch);
  assert.ok(value && value.policy && !value.error, action + ' 应成功: ' + JSON.stringify(value));
  assert.equal(typeof value.paused, 'boolean', 'paused 应为布尔值');
  return value;
}

async function expectReject(ownerId, action, patch, label) {
  const res = await page.evaluate(
    async ({ ownerId, action, patch }) => {
      try {
        const request = { ownerId, action };
        if (patch !== undefined) request.patch = patch;
        const value = await window.friendPi.doroMac(request);
        return { resolved: true, value };
      } catch (error) {
        return { resolved: false, error: String(error?.message ?? error) };
      }
    },
    { ownerId, action, patch },
  );
  assert.ok(
    !res.resolved || res.value?.error,
    label + ' 应被拒绝，实际返回: ' + JSON.stringify(res.value ?? res.error),
  );
}

try {
  await start();
  await openMacSettings();
  const initial = await read();
  assert.deepEqual(initial.policy, OFF, '默认策略应全部关闭');
  assert.equal(initial.paused, false, '默认不应暂停');
  result.checks.push('本机 Mac 设置入口存在可打开，默认控制/邮件/日历/日历监听全部关闭且未暂停');
  await shot('01-mac-settings-default');

  const invalidPatches = [
    [{ control: 'full' }, 'control=full'],
    [{ control: 'access' }, 'control=access'],
    [{ mail: 'send' }, 'mail=send'],
    [{ calendar: 'yes' }, 'calendar 非布尔'],
    [{ watchCalendar: 1 }, 'watchCalendar 非布尔'],
  ];
  for (const [patch, label] of invalidPatches) {
    await expectReject(id, 'save', patch, '非法 patch ' + label);
    assert.deepEqual((await read()).policy, OFF, label + ' 不应修改策略');
  }
  result.checks.push('非法策略 patch 全部拒绝且状态保持全关');
  await shot('02-invalid-rejected');

  const other = (await state()).sessions.find((session) => session.id !== id)?.id;
  await expectReject('assistant-unknown', 'read', undefined, '未知 owner read');
  await expectReject('assistant-unknown', 'save', { control: 'interact' }, '未知 owner save');
  if (other) {
    await expectReject(other, 'read', undefined, '非助理 owner read');
    await expectReject(other, 'save', { mail: 'draft', calendar: true }, '非助理 owner save');
  }
  assert.deepEqual((await read()).policy, OFF, '错误 owner 不应修改策略');
  result.checks.push('错误 ownerId 的读取与保存均被拒绝');

  const saved = await mutate('save', { control: 'read' });
  assert.deepEqual(saved.policy, { ...OFF, control: 'read' }, '保存 control:read 应只改控制项');
  assert.equal(saved.paused, false);
  assert.deepEqual((await read()).policy, { ...OFF, control: 'read' });
  await shot('03-control-read');

  await client.closeWindow();
  await start();
  await openMacSettings();
  const persisted = await read();
  assert.deepEqual(persisted.policy, { ...OFF, control: 'read' }, '重启后 control:read 应保留');
  assert.equal(persisted.paused, false);
  result.checks.push('保存 control:read 后真实重启仍持久');
  await shot('04-restart-persisted');

  await button('暂停电脑操作').click();
  await button('恢复电脑操作').waitFor();
  const halted = await read();
  assert.equal(halted.paused, true, 'halt 应进入暂停');
  assert.equal((await read()).paused, true);
  await shot('05-paused');
  assert.equal((await mutate('save', { control: 'read' })).paused, true, '修改设置不能意外恢复电脑操作');
  await button('恢复电脑操作').click();
  await button('暂停电脑操作').waitFor();
  assert.equal((await read()).paused, false, '恢复后 paused 应为 false');
  const off = await mutate('save', OFF);
  assert.deepEqual(off.policy, OFF, '恢复后应能再次全部关闭');
  assert.equal(off.paused, false);
  assert.deepEqual((await read()).policy, OFF);
  await shot('06-resumed-off');
  result.checks.push('暂停后可恢复，并能再次全部关闭');

  await client.closeWindow();
  await start();
  await openMacSettings();
  const final = await read();
  assert.deepEqual(final.policy, OFF, '关闭后重启应保持全关');
  assert.equal(final.paused, false);
  result.checks.push('全关后再次重启仍保持关闭');
  await shot('07-restart-off');

  assert.equal(endpoint.requests.length, 0, '不得触发模型或 Mac 工具');
  assert.deepEqual(endpoint.errors, [], '测试端不应有模型错误');
  assert.deepEqual(endpoint.blocked, [], '不应出现被拦截的外部请求');
  result.checks.push('未请求 action:access，未触发任何模型或 Mac 工具');
  result.passed = true;
  console.log('PASS Doro Mac', result.checks);
} catch (error) {
  result.error = error.name;
  result.line = error.stack
    ?.split('\n')
    .find((line) => line.includes('pi-doro-mac-desktop.mjs:'))
    ?.split('mjs:')
    .at(-1);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await endpoint.close();
}
