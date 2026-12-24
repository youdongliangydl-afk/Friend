#!/usr/bin/env node
// Run after building. Optional argument: absolute packaged executable path.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
if (process.argv.length > 3) throw Error('用法：node test/pi-shortcut-desktop.mjs [App 可执行文件绝对路径]');
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright/pi-shortcuts')),
  new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid,
);
mkdirSync(output, { recursive: true });
const proofs = [];
const outcome = {
  started: new Date().toISOString(),
  executable: executable ?? 'dist-pi/main.cjs',
  steps: [],
  proofs,
  output,
};
const errors = [];
const actionIds = [
  'newTask',
  'search',
  'conversationSearch',
  'project',
  'back',
  'forward',
  'previousTask',
  'nextTask',
  'sideChat',
  'assistant',
  'find',
  'settings',
  'shortcuts',
  'leftPanel',
  'rightPanel',
  'openFile',
  'browser',
  'terminal',
  'pin',
  'rename',
  'archive',
  'copyId',
  'copyPath',
];
let page;
let app;
let harness;
let endpoint;
const button = (name) => page.getByRole('button', { name, exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const prefs = async () => (await snapshot()).settings.desktop ?? {};
const settings = () => page.getByRole('main', { name: '设置', exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const search = () => page.getByRole('combobox', { name: '搜索设置', exact: true });
async function openApp() {
  ({ app, page } = await harness.launch());
  page.on('pageerror', (error) => errors.push(error.message));
  await input().waitFor();
  await button('新建会话').waitFor();
}
async function keys() {
  await page.keyboard.press('Meta+Slash');
  await page.getByRole('heading', { name: '输入与快捷键', exact: true }).waitFor();
}
async function leave() {
  await button('返回会话').click();
  await settings().waitFor({ state: 'hidden' });
  await input().waitFor();
}
async function step(title, run) {
  const item = { title, started: new Date().toISOString() };
  outcome.steps.push(item);
  try {
    await run();
    item.result = 'PASS';
  } catch (error) {
    item.result = 'FAIL';
    item.error = error.message;
    throw error;
  } finally {
    item.ended = new Date().toISOString();
  }
}
async function proof(name, file, details = {}) {
  const path = join(output, file);
  await page.screenshot({ path });
  const item = { name, screenshot: path, at: new Date().toISOString(), ...details, result: 'PASS' };
  proofs.push(item);
  return item;
}

try {
  endpoint = await fixture(() => '本地快捷键测试发送成功。');
  harness = await isolatedApp(endpoint, executable);
  await openApp();
  await step('默认快捷键、设置检索和冲突录制', async () => {
    await keys();
    await search().fill('⌘ B');
    await page.getByRole('option', { name: '切换左侧栏', exact: true }).click();
    await search().fill('');
    await button('录制打开设置第 1 个快捷键').click();
    const before = (await snapshot()).sessions.length;
    await page.keyboard.press('Meta+KeyN');
    await page.getByRole('alert').filter({ hasText: '已被「新建任务」使用' }).waitFor();
    assert.equal((await snapshot()).sessions.length, before, '录制冲突时不得实际执行新建任务');
    assert.equal((await prefs()).shortcuts?.settings, undefined);
    await page.keyboard.press('Meta+KeyC');
    await page.getByRole('alert').filter({ hasText: '保留快捷键' }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.pi-shortcut-recording').waitFor({ state: 'hidden' });
    assert.equal(await settings().isVisible(), true, '录制 Esc 只取消录制');
    assert.equal((await prefs()).shortcuts?.settings, undefined);
  });
  await step('新增第二绑定与 IME，重映射立即生效', async () => {
    await button('添加打开设置快捷键').click();
    await page.locator('.pi-shortcut-recording').evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: '中',
          code: 'KeyL',
          metaKey: true,
          isComposing: true,
        }),
      ),
    );
    assert.equal((await prefs()).shortcuts?.settings, undefined);
    await page.keyboard.press('Meta+Shift+KeyL');
    await eventually(
      async () => (await prefs()).shortcuts?.settings?.join(',') === 'Mod+Comma,Mod+Shift+KeyL',
      '第二绑定未持久化',
    );
    await search().fill('⌘⇧L');
    await page.getByRole('option', { name: '打开设置', exact: true }).waitFor();
    await search().fill('');
    await page.screenshot({ path: join(output, '01-shortcuts.png') });
    await leave();
    await page.keyboard.press('Meta+Shift+KeyL');
    await settings().waitFor();
    await button('输入与快捷键').click();
    await button('清除打开设置第 1 个快捷键').click();
    await eventually(
      async () => (await prefs()).shortcuts?.settings?.join(',') === 'Mod+Shift+KeyL',
      '清除第一绑定未生效',
    );
    await leave();
    await page.keyboard.press('Meta+Comma');
    assert.equal(await settings().isVisible(), false, '已清除的默认键仍打开设置');
    await page.keyboard.press('Meta+Shift+KeyL');
    await settings().waitFor();
    await leave();
  });
  await step('重启持久化，关闭与重新启用', async () => {
    await harness.closeWindow();
    await openApp();
    assert.deepEqual((await prefs()).shortcuts.settings, ['Mod+Shift+KeyL']);
    await page.keyboard.press('Meta+Shift+KeyL');
    await settings().waitFor();
    await button('输入与快捷键').click();
    const toggle = page.getByRole('switch', { name: '启用应用快捷键' });
    await toggle.uncheck();
    await eventually(async () => (await prefs()).shortcutsEnabled === false, '禁用未持久化');
    await leave();
    await page.keyboard.press('Meta+Shift+KeyL');
    assert.equal(await settings().isVisible(), false);
    await button('设置').click();
    await button('输入与快捷键').click();
    await toggle.check();
    await eventually(async () => (await prefs()).shortcutsEnabled === true, '重新启用未持久化');
    await leave();
    await page.keyboard.press('Meta+Shift+KeyL');
    await settings().waitFor();
    await button('输入与快捷键').click();
    await button('恢复打开设置默认快捷键').click();
    await eventually(async () => !Object.hasOwn((await prefs()).shortcuts, 'settings'), '单项恢复未持久化');
    await leave();
    await page.keyboard.press('Meta+Comma');
    await settings().waitFor();
    await leave();
  });
  await step('本地搜索快捷键、仅看自定义与空结果', async () => {
    await keys();
    const shortcutSearch = () => page.getByRole('searchbox', { name: '搜索快捷键', exact: true });
    const customToggle = button('仅看自定义');
    const rows = page.locator('.pi-shortcut-row');
    const count = async () => ((await page.locator('.pi-shortcut-count').textContent()) ?? '').trim();
    await eventually(async () => (await count()) === '23 项', '初始快捷键数量显示不符');
    await shortcutSearch().fill('cmd+k');
    await page.locator('[data-pref-anchor="全局搜索"]').waitFor();
    await eventually(async () => (await rows.count()) === 1, 'cmd+k 应只匹配全局搜索');
    await eventually(async () => (await count()) === '1 项', '筛选后的数量显示不符');
    await page.screenshot({ path: join(output, '03-shortcut-search-cmd-k.png') });
    await shortcutSearch().fill('cmd+f');
    await page.locator('[data-pref-anchor="在当前会话中查找"]').waitFor();
    assert.equal(await rows.count(), 1, 'cmd+f 应只匹配在当前会话中查找');
    await shortcutSearch().fill('Command + K');
    await page.locator('[data-pref-anchor="全局搜索"]').waitFor();
    assert.equal(await rows.count(), 1, 'command+k 写法应与 cmd+k 等价');
    await shortcutSearch().fill('cmd+f');
    await page.locator('[data-pref-anchor="在当前会话中查找"]').waitFor();
    await shortcutSearch().fill('⌘K');
    await page.locator('[data-pref-anchor="全局搜索"]').waitFor();
    assert.equal(await rows.count(), 1, '⌘K 渲染写法应匹配全局搜索');
    await shortcutSearch().fill('归档');
    await page.locator('[data-pref-anchor="归档任务"]').waitFor();
    assert.equal(await rows.count(), 1, '中文操作名过滤应只匹配归档任务');
    await page.screenshot({ path: join(output, '04-shortcut-search-chinese.png') });
    await shortcutSearch().fill('工作目录');
    await page.locator('[data-pref-anchor="复制工作目录"]').waitFor();
    assert.equal(await rows.count(), 1, '中文 hint 过滤应匹配复制工作目录');
    await shortcutSearch().fill('应用与工作台');
    await eventually(async () => (await rows.count()) > 1, '分组过滤未返回结果');
    assert.equal(
      await page.getByRole('heading', { name: '任务与导航', exact: true }).count(),
      0,
      '无匹配项的分组应隐藏',
    );
    await shortcutSearch().fill('zzz-no-such-shortcut');
    await eventually(async () => (await rows.count()) === 0, '空结果未隐藏全部快捷键行');
    await page.locator('.pi-shortcut-no-results').waitFor();
    assert.equal(await count(), '0 项', '空结果数量显示不符');
    await page.screenshot({ path: join(output, '05-shortcut-search-empty.png') });
    await button('重置筛选').click();
    await eventually(async () => (await rows.count()) === 23, '空结果重置未恢复全部快捷键');
    assert.equal(await shortcutSearch().inputValue(), '');
    await shortcutSearch().fill('cmd+f');
    await button('清空搜索').waitFor();
    await button('清空搜索').click();
    await eventually(async () => (await shortcutSearch().inputValue()) === '', '清空搜索未清空输入');
    assert.equal(await rows.count(), 23, '清空搜索后应显示全部快捷键');
    await shortcutSearch().fill('cmd+k');
    await shortcutSearch().press('Escape');
    await eventually(async () => (await shortcutSearch().inputValue()) === '', 'Esc 未清空搜索');
    assert.equal(await settings().isVisible(), true, 'Esc 清空搜索时不得退出设置');
    assert.equal(await rows.count(), 23, 'Esc 清空搜索后应显示全部快捷键');
    await button('清除打开网页第 1 个快捷键').click();
    await eventually(
      async () => JSON.stringify((await prefs()).shortcuts?.browser) === '[]',
      '手动解绑未保存',
    );
    await shortcutSearch().fill('打开网页');
    await page.locator('[data-pref-anchor="打开网页"] .pi-shortcut-empty').waitFor();
    await customToggle.click();
    await eventually(
      async () => (await rows.count()) === 1 && (await count()) === '1 项',
      '仅看自定义未包含手动解绑项',
    );
    await customToggle.click();
    await eventually(
      async () => (await customToggle.getAttribute('aria-pressed')) === 'false',
      '取消仅看自定义失败',
    );
    await shortcutSearch().fill('');
    await eventually(async () => (await rows.count()) === 23, '清空后应恢复全部快捷键');
    await button('恢复打开网页默认快捷键').click();
    await eventually(
      async () => !Object.hasOwn((await prefs()).shortcuts ?? {}, 'browser'),
      '恢复打开网页默认未保存',
    );
    await button('录制打开设置第 1 个快捷键').click();
    await page.keyboard.press('Meta+Shift+KeyK');
    await eventually(
      async () => (await prefs()).shortcuts?.settings?.[0] === 'Mod+Shift+KeyK',
      '自定义绑定未保存',
    );
    assert.equal(await customToggle.getAttribute('aria-pressed'), 'false');
    await customToggle.click();
    await eventually(
      async () => (await customToggle.getAttribute('aria-pressed')) === 'true',
      '仅看自定义 aria-pressed 未更新',
    );
    await eventually(async () => (await rows.count()) === 1, '仅看自定义应只显示自定义项');
    await page.locator('[data-pref-anchor="打开设置"]').waitFor();
    assert.equal(await count(), '1 项', '仅看自定义数量显示不符');
    await page.screenshot({ path: join(output, '06-shortcut-custom-only.png') });
    await shortcutSearch().fill('新建任务');
    await eventually(async () => (await rows.count()) === 0, '仅看自定义与搜索未组合过滤');
    await button('重置筛选').click();
    await eventually(
      async () =>
        (await rows.count()) === 23 &&
        (await shortcutSearch().inputValue()) === '' &&
        (await customToggle.getAttribute('aria-pressed')) === 'false',
      '重置筛选未恢复搜索与全部快捷键',
    );
    await button('恢复打开设置默认快捷键').click();
    await eventually(
      async () => !Object.hasOwn((await prefs()).shortcuts ?? {}, 'settings'),
      '恢复默认未保存',
    );
    await leave();
  });
  await step('防误触重置、主题与窄屏布局', async () => {
    await keys();
    await button('添加打开Doro助理快捷键').click();
    await page.locator('.pi-shortcut-recording').evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: '¬',
          code: 'KeyL',
          metaKey: true,
          altKey: true,
        }),
      ),
    );
    await eventually(
      async () => (await prefs()).shortcuts?.assistant?.[0] === 'Mod+Alt+KeyL',
      'Option 特殊字符录制失败',
    );
    await button('重置').click();
    await button('确认重置').waitFor();
    assert.deepEqual((await prefs()).shortcuts?.assistant, ['Mod+Alt+KeyL'], '首次点击不得重置');
    await button('确认重置').click();
    await eventually(async () => JSON.stringify((await prefs()).shortcuts) === '{}', '重置未恢复默认');
    await page.evaluate(() =>
      window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark' } } }),
    );
    await eventually(async () => (await prefs()).theme === 'dark', '深色主题未保存');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(720, 680));
    await page.locator('[data-pref-anchor="打开Doro助理"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, '02-shortcut-narrow-dark.png') });
    assert.equal(
      await page
        .locator('.pref-scroll')
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      true,
    );
    const narrowSearch = page.getByRole('searchbox', { name: '搜索快捷键', exact: true });
    await narrowSearch.scrollIntoViewIfNeeded();
    await narrowSearch.fill('cmd+k');
    await page.locator('[data-pref-anchor="全局搜索"]').waitFor();
    await page.screenshot({ path: join(output, '07-shortcut-search-narrow-dark.png') });
    assert.equal(
      await page
        .locator('.pref-scroll')
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      true,
      '筛选状态下窄屏不得横向溢出',
    );
    await narrowSearch.press('Escape');
    await eventually(async () => (await narrowSearch.inputValue()) === '', '窄屏 Esc 未清空搜索');
    assert.equal(await settings().isVisible(), true, '窄屏 Esc 清空搜索不得退出设置');
  });
  await step('清除所有快捷键确认、取消、未绑定筛选与撤销', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 860));
    const shortcutSearch = () => page.getByRole('searchbox', { name: '搜索快捷键', exact: true });
    const rows = page.locator('.pi-shortcut-row');
    const count = async () => ((await page.locator('.pi-shortcut-count').textContent()) ?? '').trim();
    const allUnbound = async () => {
      const value = (await prefs()).shortcuts ?? {};
      return (
        Object.keys(value).length === actionIds.length &&
        actionIds.every((id) => Array.isArray(value[id]) && value[id].length === 0)
      );
    };
    await button('录制打开设置第 1 个快捷键').click();
    await page.keyboard.press('Meta+Shift+KeyK');
    await eventually(
      async () => (await prefs()).shortcuts?.settings?.[0] === 'Mod+Shift+KeyK',
      '清除前自定义绑定未保存',
    );
    await button('清除打开网页第 1 个快捷键').click();
    await eventually(
      async () => JSON.stringify((await prefs()).shortcuts?.browser) === '[]',
      '清除前手动解绑未保存',
    );
    const before = JSON.parse(JSON.stringify((await prefs()).shortcuts));
    assert.equal((await prefs()).shortcutsEnabled, true, '清除前总开关应为开启');
    assert.deepEqual(Object.keys(before).sort(), ['browser', 'settings'], '清除前应只有自定义与手动解绑覆写');
    await button('仅显示未绑定').click();
    await eventually(async () => {
      const shown = await rows.count();
      return shown > 0 && shown < 23;
    }, '仅显示未绑定未过滤掉已绑定动作');
    await page.locator('[data-pref-anchor="打开网页"]').waitFor();
    assert.equal(
      await page.locator('[data-pref-anchor="打开设置"]').count(),
      0,
      '已绑定动作不应出现在未绑定筛选中',
    );
    await eventually(
      async () => (await count()) === `${await rows.count()} 项`,
      '未绑定筛选后的数量显示不符',
    );
    await proof('仅显示未绑定筛选', '08-shortcut-unbound-filter.png', {
      rows: await rows.count(),
      count: await count(),
    });
    await button('仅显示未绑定').click();
    await eventually(async () => (await rows.count()) === 23, '关闭未绑定筛选未恢复全部快捷键');
    await shortcutSearch().fill('cmd+k');
    await eventually(async () => (await rows.count()) === 1, '清除前搜索应只剩 1 项');
    await button('清除所有快捷键').click();
    await button('确认清除').waitFor();
    await button('取消清除').waitFor();
    assert.deepEqual((await prefs()).shortcuts, before, '发起清除不得直接改数据');
    assert.equal((await prefs()).shortcutsEnabled, true, '发起清除不得改变总开关');
    assert.equal(await settings().isVisible(), true, '发起清除不得离开设置');
    await proof('有限搜索下清除所有快捷键确认', '09-shortcut-clear-confirm.png', {
      search: await shortcutSearch().inputValue(),
      rows: await rows.count(),
      shortcuts: (await prefs()).shortcuts,
      shortcutsEnabled: (await prefs()).shortcutsEnabled,
    });
    await page.keyboard.press('Escape');
    await button('确认清除').waitFor({ state: 'hidden' });
    assert.equal(await shortcutSearch().inputValue(), 'cmd+k', '首次 Esc 取消清除后搜索词应保留');
    assert.equal(await rows.count(), 1, '首次 Esc 取消清除后搜索结果应保留');
    assert.equal(await settings().isVisible(), true, 'Esc 取消清除不得退出设置');
    assert.deepEqual((await prefs()).shortcuts, before, 'Esc 取消清除不得改数据');
    assert.equal((await prefs()).shortcutsEnabled, true, 'Esc 取消清除不得改变总开关');
    await button('清除所有快捷键').click();
    await button('取消清除').click();
    await button('确认清除').waitFor({ state: 'hidden' });
    assert.equal(await shortcutSearch().inputValue(), 'cmd+k', '点击取消清除不应清空搜索词');
    assert.equal(await rows.count(), 1, '点击取消清除后搜索结果应保留');
    assert.deepEqual((await prefs()).shortcuts, before, '点击取消清除不得改数据');
    assert.equal((await prefs()).shortcutsEnabled, true, '点击取消清除不得改变总开关');
    await button('清除所有快捷键').click();
    await button('确认清除').click();
    await button('撤销清除').waitFor();
    await eventually(allUnbound, '确认清除后所有可配置动作应为空数组');
    assert.equal((await prefs()).shortcutsEnabled, true, '确认清除不得改变总开关状态');
    assert.deepEqual(
      Object.keys((await prefs()).shortcuts).sort(),
      [...actionIds].sort(),
      '所有可配置动作（含被搜索隐藏）都应写入空数组',
    );
    for (const id of actionIds) assert.deepEqual((await prefs()).shortcuts[id], [], `${id} 应为空数组`);
    await shortcutSearch().fill('');
    await eventually(async () => (await rows.count()) === 23, '清除后应能查看全部动作');
    await page.locator('.pi-shortcut-empty').first().waitFor();
    await button('仅显示未绑定').click();
    await eventually(
      async () => (await rows.count()) === 23 && (await count()) === '23 项',
      '清除后仅显示未绑定应显示全部动作',
    );
    await proof('确认清除后全部动作未绑定', '10-shortcut-cleared.png', {
      rows: await rows.count(),
      count: await count(),
      shortcuts: (await prefs()).shortcuts,
    });
    await button('仅显示未绑定').click();
    await button('撤销清除').click();
    await eventually(
      async () => JSON.stringify((await prefs()).shortcuts) === JSON.stringify(before),
      '撤销清除未完整恢复到清除前',
    );
    assert.deepEqual((await prefs()).shortcuts, before, '撤销清除应完整回到清除前');
    assert.equal((await prefs()).shortcutsEnabled, true, '撤销清除不得改变总开关');
    await leave();
    await page.keyboard.press('Meta+Shift+KeyK');
    await settings().waitFor();
    await button('输入与快捷键').click();
    await eventually(async () => (await rows.count()) === 23, '撤销清除后应恢复全部快捷键');
    await page.locator('[data-pref-anchor="打开网页"] .pi-shortcut-empty').waitFor();
    assert.equal(
      (await button('录制打开设置第 1 个快捷键').textContent())?.trim(),
      '⌘⇧K',
      '撤销清除后自定义绑定应恢复显示',
    );
    await proof('撤销清除后恢复自定义与解绑', '11-shortcut-undo-restored.png', {
      settings: (await prefs()).shortcuts?.settings,
      browser: (await prefs()).shortcuts?.browser,
    });
  });
  await step('重新清除、重启与重置默认恢复', async () => {
    const toggle = page.getByRole('switch', { name: '启用应用快捷键' });
    await toggle.uncheck();
    await eventually(async () => (await prefs()).shortcutsEnabled === false, '禁用未持久化');
    await button('清除所有快捷键').click();
    await button('确认清除').click();
    await eventually(async () => {
      const value = (await prefs()).shortcuts ?? {};
      return (
        Object.keys(value).length === actionIds.length &&
        actionIds.every((id) => Array.isArray(value[id]) && value[id].length === 0)
      );
    }, '禁用状态下重新清除后所有动作应为空数组');
    assert.equal((await prefs()).shortcutsEnabled, false, '清除所有快捷键不得重新启用总开关');
    assert.equal(await toggle.isChecked(), false, '总开关界面状态不应改变');
    await proof('禁用状态下清除全部快捷键', '12-shortcut-cleared-disabled.png', {
      shortcutsEnabled: (await prefs()).shortcutsEnabled,
      cleared: Object.keys((await prefs()).shortcuts ?? {}).length,
    });
    await harness.closeWindow();
    await openApp();
    const restarted = await prefs();
    assert.equal(restarted.shortcutsEnabled, false, '重启后总开关状态应保持');
    assert.deepEqual(
      Object.keys(restarted.shortcuts ?? {}).sort(),
      [...actionIds].sort(),
      '重启后应保留清除结果',
    );
    for (const id of actionIds) assert.deepEqual(restarted.shortcuts?.[id], [], `重启后 ${id} 应保持空数组`);
    await button('设置').click();
    await settings().waitFor();
    await button('输入与快捷键').click();
    await eventually(
      async () => (await page.locator('.pi-shortcut-row').count()) === 23,
      '重启后从设置按钮进入应显示全部动作',
    );
    const restartToggle = page.getByRole('switch', { name: '启用应用快捷键' });
    await eventually(async () => (await restartToggle.isChecked()) === false, '重启后总开关界面应保持关闭');
    await proof('重启后从设置按钮进入已清空的快捷键页', '13-shortcut-restart-settings.png', {
      shortcutsEnabled: (await prefs()).shortcutsEnabled,
      rows: await page.locator('.pi-shortcut-row').count(),
    });
    await button('重置').click();
    await button('确认重置').click();
    await eventually(
      async () =>
        JSON.stringify((await prefs()).shortcuts) === '{}' && (await prefs()).shortcutsEnabled === true,
      '重置默认未恢复快捷键并重新启用',
    );
    await proof('重置默认后快捷键重新启用', '14-shortcut-reset-defaults.png', {
      shortcuts: (await prefs()).shortcuts,
      shortcutsEnabled: (await prefs()).shortcutsEnabled,
    });
    await leave();
    await page.keyboard.press('Meta+Comma');
    await settings().waitFor();
    assert.equal(await settings().isVisible(), true, '重置默认后打开设置快捷键应重新有效');
    await leave();
    await keys();
  });
  await step('普通输入、发送键和只读说明仍有效', async () => {
    const send = page.getByRole('combobox', { name: '发送快捷键', exact: true });
    await send.selectOption('modEnter');
    await eventually(async () => (await prefs()).sendKey === 'modEnter', '输入发送键未更新');
    await search().fill('换行');
    await page.getByRole('option', { name: '发送快捷键', exact: true }).waitFor();
    await page.locator('[data-pref-anchor="换行"] kbd').filter({ hasText: 'Enter' }).waitFor();
    await search().fill('');
    await button('返回会话').click();
    await input().fill('快捷键输入回归');
    await input().press('End');
    await input().press('Enter');
    await input().press('KeyL');
    assert.match(await input().inputValue(), /\nl$/, '普通 Enter 换行、普通字母输入须保留');
    assert.equal(endpoint.requests.length, 0, '换行不可触发模型请求');
    await input().press('Meta+Enter');
    await endpoint.waitFor(
      (body) => lastUser(body).includes('快捷键输入回归'),
      '发送快捷键未触发实际测试请求',
    );
  });
  assert.deepEqual(errors, [], '渲染错误');
  assert.deepEqual(endpoint.errors, [], '回环模型错误');
  assert.deepEqual(endpoint.blocked, [], '隔离测试网络请求异常');
  outcome.result = 'PASS';
} catch (error) {
  outcome.result = 'FAIL';
  outcome.error = error.stack;
  if (page) await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  outcome.ended = new Date().toISOString();
  outcome.rendererErrors = errors;
  writeFileSync(join(output, 'result.json'), JSON.stringify(outcome, null, 2));
  await harness?.close();
  await endpoint?.close();
  console.log(JSON.stringify(outcome, null, 2));
}
