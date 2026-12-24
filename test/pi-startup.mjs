// Real Electron and Pi. The test-only dev entry below holds one OS reply.
// Never replace the production application entry or the user's Keychain.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const server = await fixture(() => '启动检查完成。');
const client = await isolatedApp(server, exe);
const dir = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright',
  exe ? 'startup' : 'startup-dev',
);
mkdirSync(dir, { recursive: true });
const proof = { passed: false, packaged: !!exe, delayed: false, readLegacy: false };
const main = join(repo, 'dist-pi/main.cjs');
const wrapped = join(client.root, 'hold-keychain.cjs');
const json = join(client.data, 'pi-settings/model-settings.json');
const bytes = () => readFileSync(json);
let app, page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const capture = async (name) =>
  page.screenshot({ path: join(dir, name + '.png'), scale: 'css', animations: 'disabled' });
const errors = [];
async function launch(delay = false) {
  ({ app, page } = await client.launch(delay ? wrapped : undefined));
  page.on('pageerror', (e) => errors.push(e.message));
  await input().waitFor();
}
async function landing(value) {
  await page.keyboard.press('Meta+Comma');
  await page.getByLabel('启动时打开', { exact: true }).selectOption(value);
  await eventually(
    async () => (await state()).settings.desktop.startupView === value,
    '启动时打开配置未生效',
  );
  await page.keyboard.press('Escape');
  await input().waitFor();
}
try {
  if (!exe)
    writeFileSync(
      wrapped,
      `
    const {safeStorage}=require('electron')
    const held=Promise.withResolvers()
    const decrypt=safeStorage.decryptStringAsync.bind(safeStorage)
    globalThis.testRelease=held.resolve
    globalThis.testReads=0
    safeStorage.decryptStringAsync=async function(buf){
      globalThis.testReads++
      if(globalThis.testReads===1 && !(await held.promise)) throw Error('MOCK_DENIED_PRIVATE_INFORMATION')
      return decrypt(buf)
    }
    require(${JSON.stringify(main)})
  `,
    );
  await launch();
  await page.evaluate(() =>
    window.friendPi.act({ type: 'model', op: 'importEnvironment', unlockOnStart: true }),
  );
  const profile = (await state()).settings.profiles.find((p) => p.active);
  assert.ok(profile.unlockOnStart);
  await page.evaluate(async (id) => {
    const s = await window.friendPi.snapshot();
    await window.friendPi.act({ type: 'update', id: s.sessions[0].id, patch: { profileId: id } });
  }, profile.id);
  // Generate the previous version's on-disk format using Electron's isolated mock key store.
  const old = await app.evaluate(async ({ safeStorage }, config) => {
    for (const row of config.profiles)
      row.credential = safeStorage
        .encryptString((await safeStorage.decryptStringAsync(Buffer.from(row.credential, 'base64'))).result)
        .toString('base64');
    return config;
  }, JSON.parse(bytes().toString()));
  await input().fill('重启前草稿');
  await client.closeWindow();
  writeFileSync(json, JSON.stringify(old) + '\n');
  const original = bytes();
  const start = performance.now();
  await launch(!exe);
  proof.launchToDraftMs = Math.round(performance.now() - start);
  await eventually(async () => (await input().inputValue()) === '重启前草稿', '等候系统授权时旧草稿应可读');
  if (!exe) {
    await page.getByText('等待系统解锁', { exact: true }).waitFor();
    assert.equal((await state()).settings.profiles.find((p) => p.active).unlocking, true);
    await input().fill('等待期间，我可以继续编辑');
    await input().press('Enter');
    assert.ok(await button('发送').isDisabled());
    assert.equal(server.requests.length, 1);
    await capture('01-wait');
    await page.keyboard.press('Meta+Comma');
    await page
      .getByRole('navigation', { name: '设置导航' })
      .getByRole('button', { name: '模型', exact: true })
      .click();
    await page.locator('.pi-model-profile').getByText('等待系统解锁', { exact: true }).waitFor();
    assert.equal(await button('解锁').count(), 0);
    await page.keyboard.press('Escape');
    await app.evaluate(() => globalThis.testRelease(false));
    await button('前往解锁').waitFor();
    assert.equal(await input().inputValue(), '等待期间，我可以继续编辑');
    await capture('02-denied');
    assert.ok(!(await page.locator('body').innerText()).includes('MOCK_DENIED'));
    for (let i = 0; i < 10; i++) await state();
    assert.equal(await app.evaluate(() => globalThis.testReads), 1);
    await button('前往解锁').click();
    await button('解锁').click();
    await page.getByText('型号已解锁', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await app.evaluate(() => globalThis.testReads), 2);
    proof.delayed = true;
  }
  await eventually(
    async () => !(await state()).settings.profiles.find((p) => p.active).locked,
    '无法读取旧版凭据',
  );
  assert.ok(bytes().equals(original));
  proof.readLegacy = true;
  assert.equal(server.requests.length, 1);
  await input().fill('测试启动');
  await input().press('Enter');
  await page.getByText('启动检查完成。', { exact: true }).waitFor();
  assert.equal(server.requests.length, 2);
  await page.keyboard.press('Meta+Comma');
  await page.getByLabel('启动时打开', { exact: true }).waitFor();
  if (exe) {
    await page.getByRole('switch', { name: '开机自启动' }).waitFor();
    const actual = await app.evaluate(({ app }) => app.getLoginItemSettings().openAtLogin);
    assert.equal(await page.getByRole('switch', { name: '开机自启动' }).isChecked(), actual);
    proof.loginStatusRead = true;
  }
  await capture('03-startup');
  await page.keyboard.press('Escape');
  await landing('assistant');
  await client.closeWindow();
  await launch();
  await button('新建事项').waitFor();
  const owner = (await state()).assistantId;
  assert.ok(owner);
  await capture('04-assistant');
  await landing('new');
  await client.closeWindow();
  await launch();
  await eventually(async () => (await state()).sessions.length === 3, '应只新增一条空会话');
  assert.equal((await state()).assistantId, owner);
  assert.equal(await input().inputValue(), '');
  assert.equal(server.requests.length, 2);
  assert.ok(bytes().equals(original));
  assert.deepEqual(errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.ok(!JSON.stringify(await state()).includes('friend-pi-desktop-fixture-key'));
  if (!exe) {
    await landing('last');
    await client.closeWindow();
    await launch(true);
    await page.getByText('等待系统解锁', { exact: true }).waitFor();

    const quit = () =>
      app.evaluate(({ app }) => {
        setImmediate(() => app.quit());
      });
    const visible = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
    const quitNotice = () => page.getByRole('complementary', { name: '退出等待' });
    const assertExited = async (proc) => {
      await eventually(
        () => proc.exitCode !== null || proc.signalCode !== null,
        '等待退出后进程未结束',
        8000,
      );
      assert.equal(proc.exitCode, 0);
      assert.equal(proc.signalCode, null);
    };
    const proc = app.process();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await eventually(async () => !(await visible()), '退出前窗口应隐藏');
    await quit();
    await eventually(visible, '等待系统授权退出时应重新显示窗口');
    await quitNotice().waitFor();
    assert.equal((await state()).quitWaiting, true);
    assert.equal(proc.exitCode, null);
    await quit();
    await quit();
    assert.equal(await quitNotice().count(), 1);
    assert.equal(await app.evaluate(() => globalThis.testReads), 1);
    await input().fill('等待退出时保留的草稿');
    await capture('05-quit-wait');
    await page.reload();
    await quitNotice().waitFor();
    await eventually(
      async () => (await input().inputValue()) === '等待退出时保留的草稿',
      '重载后退出等待和草稿应保留',
    );
    await button('取消退出').click();
    await quitNotice().waitFor({ state: 'hidden' });
    assert.equal((await state()).quitWaiting, undefined);
    assert.equal((await state()).settings.profiles.find((p) => p.active).unlocking, true);
    await app.evaluate(() => globalThis.testRelease(false));
    await button('前往解锁').waitFor();
    assert.equal(await input().inputValue(), '等待退出时保留的草稿');
    assert.equal(proc.exitCode, null);
    assert.equal(await app.evaluate(() => globalThis.testReads), 1);
    assert.ok(bytes().equals(original));
    proof.cancelQuitDuringPrompt = true;
    await quit();
    await assertExited(proc);
    await client.closeWindow();

    for (const allow of [false, true]) {
      await launch(true);
      await page.getByText('等待系统解锁', { exact: true }).waitFor();
      const awaitingProc = app.process();
      await quit();
      await quitNotice().waitFor();
      assert.equal((await state()).quitWaiting, true);
      assert.equal(await app.evaluate(() => globalThis.testReads), 1);
      assert.equal(await input().inputValue(), '等待退出时保留的草稿');
      assert.equal(awaitingProc.exitCode, null);
      await app.evaluate((granted) => {
        setImmediate(() => globalThis.testRelease(granted));
      }, allow);
      await assertExited(awaitingProc);
      assert.ok(bytes().equals(original));
      await client.closeWindow();
    }
    proof.quitDuringPrompt = true;
    await launch();
    await eventually(
      async () => !(await state()).settings.profiles.find((p) => p.active).locked,
      '恢复启动后应读取原凭据',
    );
    assert.equal(await input().inputValue(), '等待退出时保留的草稿');
    assert.equal(server.requests.length, 2);
    assert.deepEqual(errors, []);
  }
  proof.passed = true;
  console.log('PASS', proof);
} catch (error) {
  await capture('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(dir, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  if (!exe && app) await app.evaluate(() => globalThis.testRelease?.(false)).catch(() => {});
  await client.close();
  await server.close();
}
