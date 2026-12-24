import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isolatedApp, fixture, deferred, eventually, lastUser } from './pi-desktop-fixture.mjs';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'presence');
mkdirSync(dir, { recursive: true });
const gate = deferred();
const end = await fixture((body) =>
  lastUser(body) === '先整理议程'
    ? { prefix: '正在整理', hold: gate.promise, content: '，完成。' }
    : '跟进已完成。',
);
const h = await isolatedApp(end, process.argv[2]);
const proof = { passed: false, errors: [] };
let page;
try {
  const opened = await h.launch(),
    app = opened.app;
  page = opened.page;
  page.on('pageerror', (e) => proof.errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const toggle = (name) => page.getByRole('switch', { name, exact: true });
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  const capture = async (name) =>
    page.screenshot({ path: join(dir, name + '.png'), scale: 'css', animations: 'disabled' });
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  await input.waitFor();
  // Observe the native menu and power blocker. Substitute login/OS settings writes only.
  await app.evaluate(({ app, Menu, Tray, shell, powerMonitor, powerSaveBlocker }) => {
    const observed = (globalThis.friendObserved = {
      login: false,
      requests: [],
      system: [],
      started: [],
      stopped: [],
      tray: false,
      menus: 0,
    });
    app.getLoginItemSettings = () => ({
      openAtLogin: observed.login,
      status: observed.login ? 'enabled' : 'not-registered',
    });
    app.setLoginItemSettings = ({ openAtLogin }) => {
      observed.login = openAtLogin;
      observed.requests.push(openAtLogin);
    };
    shell.openExternal = async (url) => {
      observed.system.push(url);
    };
    const set = Tray.prototype.setContextMenu,
      del = Tray.prototype.destroy;
    Tray.prototype.setContextMenu = function (menu) {
      if (!(menu instanceof Menu)) throw Error('not a native menu');
      globalThis.friendMenu = menu;
      observed.tray = true;
      observed.menus++;
      return set.call(this, menu);
    };
    Tray.prototype.destroy = function () {
      observed.tray = false;
      return del.call(this);
    };
    powerMonitor.isOnBatteryPower = () => false;
    const begin = powerSaveBlocker.start.bind(powerSaveBlocker),
      stop = powerSaveBlocker.stop.bind(powerSaveBlocker);
    powerSaveBlocker.start = function (kind) {
      const id = begin(kind);
      observed.started.push({ kind, id });
      return id;
    };
    powerSaveBlocker.stop = function (id) {
      observed.stopped.push(id);
      return stop(id);
    };
  });
  const observed = () => app.evaluate(() => globalThis.friendObserved);
  const menu = (label) =>
    app.evaluate(({ BrowserWindow }, label) => {
      const i = globalThis.friendMenu.items.find((i) => i.label === label);
      i.click(i, BrowserWindow.getAllWindows()[0], {});
    }, label);
  await page.keyboard.press('Meta+Comma');
  await toggle('显示在菜单栏').click();
  await eventually(
    async () => (await toggle('显示在菜单栏').isChecked()) === true,
    '显示在菜单栏开关没有更新',
  );
  await eventually(async () => (await observed()).tray, '系统托盘未出现');
  await toggle('保持唤醒').click();
  await eventually(async () => (await toggle('保持唤醒').isChecked()) === true, '保持唤醒开关没有更新');
  if (process.argv[2]) {
    await toggle('开机自启动').click();
    await eventually(async () => (await toggle('开机自启动').isChecked()) === true, '开机自启动开关没有更新');
    await eventually(async () => (await observed()).login, '未请求更新登录项');
    await toggle('开机自启动').click();
    await eventually(
      async () => (await toggle('开机自启动').isChecked()) === false,
      '开机自启动开关没有更新',
    );
    await eventually(async () => !(await observed()).login, '未请求移除登录项');
    assert.deepEqual((await observed()).requests, [true, false]);
  }
  assert.equal(await button('打开系统通知设置').count(), 0);
  await page.keyboard.press('Escape');
  await menu('Doro助理');
  await button('新建事项').waitFor();
  await menu('设置');
  await page.getByLabel('启动时打开', { exact: true }).waitFor();
  assert.equal((await observed()).started.length, 0);
  await capture('01-menu-settings');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('dialog', { name: '全局搜索' });
  await palette.getByRole('tab', { name: '对话', exact: true }).click();
  await palette.getByRole('option').filter({ hasText: '新会话' }).first().click();
  await button('当前会话操作').waitFor();
  await input.fill('先整理议程');
  await input.press('Enter');
  await button('终止当前执行').waitFor();
  await eventually(async () => (await observed()).started.length === 1, '运行中未获取接通电源唤醒锁');
  const [lock] = (await observed()).started;
  assert.equal(lock.kind, 'prevent-app-suspension');
  assert.ok(await app.evaluate(({ powerSaveBlocker }, id) => powerSaveBlocker.isStarted(id), lock.id));
  await input.fill('下一轮再核对');
  await input.press('Meta+Shift+Enter');
  const queued = page.locator('.pi-queued-item').filter({ hasText: '下一轮再核对' });
  await queued.waitFor();
  assert.match(await queued.textContent(), /下一轮/);
  const session = (await state()).sessions.find((s) => s.kind === 'chat');
  const pending = await page.evaluate((id) => window.friendPi.view(id), session.id);
  assert.equal(pending.queue.find((q) => q.text === '下一轮再核对').mode, 'followUp');
  assert.equal((await state()).settings.defaultMode, 'steer');
  await capture('02-next');
  gate.resolve();
  await page.getByText('跟进已完成。', { exact: true }).waitFor();
  await eventually(async () => (await observed()).stopped.includes(lock.id), '任务结束未释放唤醒锁');
  await page.keyboard.press('Meta+Comma');
  await toggle('显示在菜单栏').click();
  await eventually(
    async () => (await toggle('显示在菜单栏').isChecked()) === false,
    '显示在菜单栏开关没有更新',
  );
  await toggle('保持唤醒').click();
  await eventually(async () => (await toggle('保持唤醒').isChecked()) === false, '保持唤醒开关没有更新');
  await eventually(async () => !(await observed()).tray, '菜单仍在');
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(end.errors, []);
  proof.observed = await observed();
  proof.passed = true;
  console.log(
    'PASS native tray menu, settings, assistant navigation, alternate shortcut and actual power assertion with simulated AC',
  );
} catch (e) {
  await page?.screenshot({ path: join(dir, 'failure.png'), scale: 'css' }).catch(() => {});
  throw e;
} finally {
  gate.resolve();
  writeFileSync(join(dir, 'result.json'), JSON.stringify(proof, null, 2));
  await h.close();
  await end.close();
}
