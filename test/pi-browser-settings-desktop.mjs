#!/usr/bin/env node
// Offline Electron acceptance of browser settings; optional absolute signed executable.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, toolNames } from './pi-desktop-fixture.mjs';

const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')),
  'browser-settings',
);
mkdirSync(output, { recursive: true });
const result = {
  passed: false,
  output,
  steps: [],
  errors: [],
  executable: process.argv[2] ?? 'dist-pi/main.cjs',
};
const prefix = 'http://192.0.2.1'; // TEST-NET-1 synthetic address, intercepted by fixture proxy and test fetch.
const secondPrefix = 'http://192.0.2.2';
const testPrefixes = [prefix, secondPrefix];
const url = `${prefix}/fixture?token=EXAMPLE_QUERY#EXAMPLE_FRAGMENT`;
const secondUrl = `${secondPrefix}/fixture?token=EXAMPLE_QUERY#EXAMPLE_FRAGMENT`;
const text = '浏览器离线验收页面';
const pageReads = [];
const model = await fixture((...args) => {
  const payload = JSON.stringify(args);
  return payload.includes('离线第二站点')
    ? `查看 [离线示例网页](${url}) 与 [离线第二站点](${secondUrl})`
    : `查看 [离线示例网页](${url})`;
});
const proxy = createServer((incoming, response) => {
  if (testPrefixes.some((origin) => incoming.url?.startsWith(origin + '/'))) {
    const path = new URL(incoming.url).pathname;
    pageReads.push(path);
    if (path === '/missing') {
      response.writeHead(404, { 'content-type': 'text/html' }).end('<title>Missing</title>');
    } else if (path === '/favicon.ico') response.writeHead(204).end();
    else
      response
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        })
        .end(`<html><title>离线页面</title><body>${text}</body></html>`);
    return;
  }
  if (incoming.url === '/v1/chat/completions') {
    const forward = request(
      `${model.origin}/v1/chat/completions`,
      { method: incoming.method, headers: incoming.headers },
      (reply) => {
        response.writeHead(reply.statusCode, reply.headers);
        reply.pipe(response);
      },
    );
    forward.on('error', () => response.writeHead(502).end());
    incoming.pipe(forward);
    return;
  }
  response.writeHead(403).end('offline fixture rejects all other destinations');
});
proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const harness = await isolatedApp({ origin: `http://127.0.0.1:${proxy.address().port}` }, process.argv[2]);
let page, app;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = (name) => page.getByLabel(name, { exact: true });
const state = () => page.evaluate(() => window.friendPi.browserSettings());
const saved = (key, expected) =>
  eventually(async () => (await state()).preferences[key] === expected, `未保存 ${key}`);
const assertNoHistory = async (label) => {
  const current = await state();
  assert.equal(Array.isArray(current.history) ? current.history.length : 0, 0, `${label}不应持久化浏览历史`);
};
const shot = (name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
async function resizeMainWindow(size) {
  return app.evaluate(({ BrowserWindow }, size) => {
    const target = BrowserWindow.getAllWindows().find(
      (candidate) => !/^https?:/.test(candidate.webContents.getURL()),
    );
    if (!target) return null;
    const before = target.getBounds();
    target.setBounds({ x: before.x, y: before.y, width: size.width, height: size.height });
    return before;
  }, size);
}
async function restoreMainWindow(bounds) {
  await app.evaluate(({ BrowserWindow }, bounds) => {
    const target = BrowserWindow.getAllWindows().find(
      (candidate) => !/^https?:/.test(candidate.webContents.getURL()),
    );
    if (target) target.setBounds(bounds);
  }, bounds);
}
async function openApp() {
  ({ app, page } = await harness.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  // fetch_url/preview's Node fetch cannot use Chromium proxy flags. Inject a synthetic
  // response for a public test-net IP while preserving the production URL validation.
  await app.evaluate((_electron, origins) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (target, ...args) => {
      if (origins.some((origin) => String(target).startsWith(origin + '/')))
        return new Response(
          '<!doctype html><html><head><title>离线页面</title></head><body><p>浏览器离线验收页面</p></body></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      return realFetch(target, ...args);
    };
  }, testPrefixes);
  await button('设置').waitFor();
}
async function settings() {
  await button('设置').click();
  const nav = page.getByRole('navigation', { name: '设置导航' });
  await nav.getByRole('button', { name: '浏览器', exact: true }).click();
  await input('公共链接打开方式').waitFor();
}
async function back() {
  await button('返回会话').click();
  await page.getByRole('main', { name: '设置', exact: true }).waitFor({ state: 'hidden' });
}
async function step(name, action) {
  const entry = { name, startedAt: new Date().toISOString() };
  result.steps.push(entry);
  try {
    await action();
    entry.result = 'PASS';
  } catch (e) {
    entry.result = 'FAIL';
    entry.error = String(e);
    throw e;
  }
}
async function send(prompt, enabled, linkName = '离线示例网页') {
  const field = page.getByRole('textbox', { name: '输入消息', exact: true });
  await field.fill(prompt);
  await field.press('Enter');
  const call = await model.waitFor(
    (body) => lastUser(body).includes(prompt),
    '未收到浏览器权限测试的模型请求',
  );
  const names = toolNames(call.body);
  assert.equal(names.includes('browser_open'), enabled);
  assert.equal(names.includes('browser_read'), enabled);
  assert.equal(names.includes('browser_click_link'), enabled);
  assert.ok(names.includes('fetch_url') && names.includes('web_search'), '独立联网工具应仍然可用');
  await page.getByRole('link', { name: linkName, exact: true }).last().waitFor();
}
async function closeBrowser() {
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows())
      if (/^http/.test(window.webContents.getURL())) window.close();
  });
}
try {
  await openApp();
  await step('默认设置、权限与公开链接模式', async () => {
    await settings();
    assert.equal(await input('允许应用操作内置浏览器').isChecked(), true);
    assert.equal(await input('隐私模式').count(), 0);
    assert.equal(await input('公共链接打开方式').inputValue(), 'preview');
    assert.equal(await input('浏览历史保留时长').count(), 0, '浏览历史保留时长设置应已移除');
    await shot('01-default');
    await input('允许应用操作内置浏览器').click();
    await saved('agentEnabled', false);

    await back();
    await send('浏览器停用权限检查', false);
  });
  await step('用户主动工作台预览与打开方式切换', async () => {
    await page.getByRole('link', { name: '离线示例网页', exact: true }).last().click();
    await page.locator('.pwb-web-text').filter({ hasText: text }).waitFor();
    await assertNoHistory('工作台预览');
    await shot('02-preview');
    await send('预览离线第二站点', false, '离线第二站点');
    await page.getByRole('link', { name: '离线第二站点', exact: true }).last().click();
    await page.locator('.pwb-web-text').filter({ hasText: text }).waitFor();
    await assertNoHistory('第二站点预览');
    await settings();
    await input('公共链接打开方式').selectOption('internal');
    await saved('linkMode', 'internal');
    await back();
  });
  await step('关闭 Agent 权限时，点击仍在内置窗口打开且不保存历史', async () => {
    await page.getByRole('link', { name: '离线示例网页', exact: true }).last().click();
    await eventually(
      () =>
        app.evaluate(
          ({ BrowserWindow }, origin) =>
            BrowserWindow.getAllWindows().some((candidate) =>
              candidate.webContents.getURL().startsWith(origin + '/fixture'),
            ),
          prefix,
        ),
      '内置窗口未打开离线页面',
      20_000,
    );
    assert.ok(pageReads.includes('/fixture'));
    await assertNoHistory('内置窗口打开');
    await closeBrowser();
    await page.getByRole('link', { name: '离线第二站点', exact: true }).last().click();
    await eventually(
      () =>
        app.evaluate(
          ({ BrowserWindow }, origin) =>
            BrowserWindow.getAllWindows().some((candidate) =>
              candidate.webContents.getURL().startsWith(origin + '/fixture'),
            ),
          secondPrefix,
        ),
      '内置窗口未打开第二站点',
      20_000,
    );
    await assertNoHistory('内置窗口第二站点打开');
    await closeBrowser();
    await settings();
    await input('允许应用操作内置浏览器').click();
    await saved('agentEnabled', true);
    await input('公共链接打开方式').selectOption('system');
    await saved('linkMode', 'system');
    await shot('03-open-modes');
  });
  await step('清理临时数据、参数校验与对话框交互', async () => {
    await page.evaluate(() => localStorage.setItem('friend-fixture-cleared', 'keep'));
    assert.equal(
      await page.evaluate(() => typeof window.friendPi.browserHistoryClear),
      'undefined',
      '旧的 browserHistoryClear 接口应已移除',
    );
    assert.equal(
      await page.evaluate(() => typeof window.friendPi.browserDataClear),
      'function',
      '应暴露 browserDataClear 接口',
    );
    const invalidClearOptions = [
      null,
      'all',
      [],
      {},
      { cache: false, cookies: false },
      { cache: true },
      { cookies: true },
      { cache: true, cookies: false, history: true },
      { cache: true, cookies: false, range: 'all' },
      { cache: 1, cookies: false },
      { cache: true, cookies: 0 },
      { cache: 'true', cookies: false },
      { cache: true, cookies: 'false' },
    ];
    const invalidRejections = await page.evaluate(async (inputs) => {
      const outcomes = [];
      for (const input of inputs) {
        try {
          await window.friendPi.browserDataClear(input);
          outcomes.push({ input, rejected: false });
        } catch {
          outcomes.push({ input, rejected: true });
        }
      }
      try {
        await window.friendPi.browserDataClear();
        outcomes.push({ input: 'missing', rejected: false });
      } catch {
        outcomes.push({ input: 'missing', rejected: true });
      }
      return outcomes;
    }, invalidClearOptions);
    assert.deepEqual(
      invalidRejections.filter((outcome) => !outcome.rejected),
      [],
      '无效的浏览器数据清理参数应被拒绝',
    );
    await assertNoHistory('无效清理参数');
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-fixture-cleared')), 'keep');

    const clearTrigger = button('清除浏览数据');
    const dialog = page.getByRole('dialog', { name: '清除浏览数据' });
    const cacheBox = dialog.getByRole('checkbox', { name: '缓存图片和文件', exact: true });
    const cookieBox = dialog.getByRole('checkbox', { name: 'Cookie', exact: true });
    const confirmClear = dialog.getByRole('button', { name: '确认清除', exact: true });
    const cancelClear = dialog.getByRole('button', { name: '取消', exact: true });
    assert.equal(
      await dialog.getByRole('checkbox', { name: '浏览历史', exact: true }).count(),
      0,
      '清理对话框不应再提供浏览历史选项',
    );
    assert.equal(
      await dialog.getByLabel('历史时间范围', { exact: true }).count(),
      0,
      '清理对话框不应再提供历史时间范围',
    );
    const openClearDialog = async () => {
      await eventually(async () => !(await clearTrigger.isDisabled()), '清除浏览数据按钮不可用');
      await clearTrigger.click();
      await dialog.waitFor();
    };
    const focusInsideDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));

    await clearTrigger.waitFor();
    await openClearDialog();
    await eventually(focusInsideDialog, '打开清除浏览数据对话框后焦点应移入对话框');
    const checkLayout = async () => {
      const result = await dialog.evaluate((el) => {
        const options = Array.from(el.querySelectorAll('.pi-browser-dialog-option'));
        const last = el.querySelector('.pi-browser-dialog-actions')?.getBoundingClientRect();
        return {
          boxes: options.map((option) => option.querySelector('input').getBoundingClientRect().width),
          labels: options.map((option) => option.querySelector('span').getBoundingClientRect().width),
          overflow: el.scrollWidth - el.clientWidth,
          buttonsInView: !!last && last.bottom <= innerHeight && last.top >= 0,
        };
      });
      assert.equal(result.boxes.length, 2);
      assert.ok(
        result.boxes.every((w) => w >= 12 && w <= 22) && result.labels.every((w) => w >= 120),
        '复选框不应挤压说明文字 ' + JSON.stringify(result),
      );
      assert.ok(
        result.overflow <= 1 && result.buttonsInView,
        '清理对话框必须完整显示操作区 ' + JSON.stringify(result),
      );
    };
    await checkLayout();
    await shot('31-clear-data');
    await page.emulateMedia({ colorScheme: 'dark' });
    const originalBounds = await resizeMainWindow({ width: 560, height: 860 });
    assert.ok(originalBounds, '未找到设置主窗口');
    await checkLayout();
    await shot('31-clear-dark');
    assert.equal(await confirmClear.isVisible(), true, '深色窄窗下确认清除应仍可见');
    await restoreMainWindow(originalBounds);
    await page.emulateMedia({ colorScheme: null });
    await cancelClear.click();
    await dialog.waitFor({ state: 'hidden' });
    await assertNoHistory('取消清理');
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-fixture-cleared')), 'keep');

    await openClearDialog();
    await eventually(focusInsideDialog, '重新打开对话框后焦点应在对话框内');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await assertNoHistory('Escape 清理');
    await eventually(
      () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return `${active?.getAttribute('aria-label') ?? ''} ${active?.textContent ?? ''}`.includes(
            '清除浏览数据',
          );
        }),
      '关闭对话框后焦点应返回清除浏览数据按钮',
    );

    await openClearDialog();
    if (await cacheBox.isChecked()) await cacheBox.uncheck();
    if (await cookieBox.isChecked()) await cookieBox.uncheck();
    assert.equal(await confirmClear.isDisabled(), true, '未选择任何数据时确认清除应禁用');
    await cacheBox.check();
    assert.equal(await confirmClear.isDisabled(), false, '选择缓存后应允许确认清除');
    await confirmClear.click();
    await dialog.waitFor({ state: 'hidden' });
    await eventually(async () => !(await clearTrigger.isDisabled()), '确认清理临时数据后界面未恢复');
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-fixture-cleared')), 'keep');
    await assertNoHistory('确认清理临时数据');

    await back();
    await send('浏览器启用权限检查', true);
  });
  await step('系统浏览器模式使用公开 URL 校验并仅响应点击', async () => {
    // Intercept the native launch so tests never start a user's actual browser.
    await app.evaluate(({ shell }) => {
      globalThis.__browserSettingsTestOpen = [];
      shell.openExternal = async (target) => {
        globalThis.__browserSettingsTestOpen.push(target);
      };
    });
    assert.equal((await app.evaluate(() => globalThis.__browserSettingsTestOpen)).length, 0);
    await page.getByRole('link', { name: '离线示例网页', exact: true }).last().click();
    const opened = await eventually(async () => {
      const calls = await app.evaluate(() => globalThis.__browserSettingsTestOpen);
      return calls.length && calls;
    }, '系统模式未调用浏览器入口');
    assert.deepEqual(opened, [`${prefix}/fixture?token=EXAMPLE_QUERY`]);
    const id = await page.evaluate(
      async () => (await window.friendPi.snapshot()).sessions.find((s) => s.kind === 'chat').id,
    );
    for (const bad of ['http://127.0.0.1/', 'file:///etc/passwd', 'http://user:secret@192.0.2.1/']) {
      const rejected = await page.evaluate(
        async ({ id, bad }) => {
          try {
            await window.friendPi.browserFollow(id, bad);
            return false;
          } catch {
            return true;
          }
        },
        { id, bad },
      );
      assert.equal(rejected, true);
    }
    assert.equal((await app.evaluate(() => globalThis.__browserSettingsTestOpen)).length, 1);
  });
  await step('隐私隔离与真实内置窗口会话的测试 Cookie 单独清理', async () => {
    await settings();
    assert.equal(await input('隐私模式').count(), 0);
    await input('公共链接打开方式').selectOption('internal');
    await saved('linkMode', 'internal');
    await back();
    await send('隐私模式隔离验证', true);
    await page.getByRole('link', { name: '离线示例网页', exact: true }).last().click();
    const privateOpened = await eventually(
      () =>
        app.evaluate(({ BrowserWindow }, origin) => {
          const target = BrowserWindow.getAllWindows().find((candidate) =>
            candidate.webContents.getURL().startsWith(origin + '/fixture'),
          );
          return target ? { id: target.id, url: target.webContents.getURL() } : null;
        }, prefix),
      '隐私模式内置窗口未打开离线页面',
      20_000,
    );
    const privateCookieName = 'friend_fixture_private_cookie';
    await app.evaluate(
      async ({ BrowserWindow }, { origin, id, name }) => {
        const target = BrowserWindow.getAllWindows().find((candidate) => candidate.id === id);
        await target.webContents.session.cookies.set({
          url: origin + '/',
          name,
          value: 'private-only',
          expirationDate: Math.floor(Date.now() / 1000) + 3600,
        });
      },
      { origin: prefix, id: privateOpened.id, name: privateCookieName },
    );
    await closeBrowser();
    await eventually(
      () =>
        app.evaluate(
          async ({ session }, name) => (await session.defaultSession.cookies.get({ name })).length === 0,
          privateCookieName,
        ),
      '隐私模式关闭后不应在默认会话残留 Cookie',
      20_000,
    );
    await assertNoHistory('隐私模式内置窗口');

    await settings();

    await back();
    await send('会话 Cookie 清理验证', true);
    await page.getByRole('link', { name: '离线示例网页', exact: true }).last().click();
    const openedBrowser = await eventually(
      () =>
        app.evaluate(({ BrowserWindow }, origin) => {
          const target = BrowserWindow.getAllWindows().find((candidate) =>
            candidate.webContents.getURL().startsWith(origin + '/fixture'),
          );
          return target ? { id: target.id, url: target.webContents.getURL() } : null;
        }, prefix),
      '内置窗口未打开离线页面',
      20_000,
    );
    const cookieName = 'friend_fixture_clear_cookie';
    const sessionCookie = (action, value) =>
      app.evaluate(
        async ({ BrowserWindow }, { origin, id, name, action, value }) => {
          const target = BrowserWindow.getAllWindows().find((candidate) => candidate.id === id);
          if (!target) return { exists: false, found: false, values: [] };
          const browserSession = target.webContents.session;
          if (action === 'set')
            await browserSession.cookies.set({
              url: origin + '/',
              name,
              value,
              expirationDate: Math.floor(Date.now() / 1000) + 3600,
            });
          const cookies = await browserSession.cookies.get({ name });
          return { exists: true, found: cookies.length > 0, values: cookies.map((cookie) => cookie.value) };
        },
        { origin: prefix, id: openedBrowser.id, name: cookieName, action, value },
      );
    assert.deepEqual(await sessionCookie('set', 'fixture-only'), {
      exists: true,
      found: true,
      values: ['fixture-only'],
    });
    await app.evaluate(({ BrowserWindow }, id) => {
      const target = BrowserWindow.getAllWindows().find((candidate) => candidate.id === id);
      globalThis.__friendFixtureSession = target.webContents.session;
    }, openedBrowser.id);
    const cacheBeforeClose = await app.evaluate(() => globalThis.__friendFixtureSession.getCacheSize());
    result.cacheBeforeClose = cacheBeforeClose;
    await page.evaluate(() => localStorage.setItem('friend-fixture-cleared', 'keep'));
    await page.evaluate(() => window.friendPi.browserDataClear({ cache: true, cookies: false }));
    assert.deepEqual(await sessionCookie('get'), {
      exists: true,
      found: true,
      values: ['fixture-only'],
    });
    assert.equal(await page.evaluate(() => localStorage.getItem('friend-fixture-cleared')), 'keep');
    await page.evaluate(() => window.friendPi.browserDataClear({ cache: false, cookies: true }));
    assert.deepEqual(await sessionCookie('get'), { exists: true, found: false, values: [] });
    assert.equal(
      await page.evaluate(() => localStorage.getItem('friend-fixture-cleared')),
      'keep',
      '清理 Cookie 应保留其他存储',
    );
    await closeBrowser();
    await eventually(
      async () => (await app.evaluate(() => globalThis.__friendFixtureSession.getCacheSize())) === 0,
      '关闭内置窗口后未清理缓存',
    );
    await page.evaluate(() => localStorage.removeItem('friend-fixture-cleared'));
    await settings();

    await input('公共链接打开方式').selectOption('system');
    await saved('linkMode', 'system');
    await back();
  });
  await step('重启偏好持久化且不保存浏览历史', async () => {
    await harness.closeWindow();
    await openApp();
    await settings();
    assert.equal(await input('允许应用操作内置浏览器').isChecked(), true);
    assert.equal(await input('隐私模式').count(), 0);
    assert.equal(await input('公共链接打开方式').inputValue(), 'system');
    assert.equal(await input('浏览历史保留时长').count(), 0, '浏览历史保留时长设置应已移除');
    await assertNoHistory('重启后');
    const raw = readFileSync(join(harness.data, 'pi-settings', 'browser-settings.json'), 'utf8');
    assert.doesNotMatch(raw, /EXAMPLE_QUERY|EXAMPLE_FRAGMENT|192\.0\.2\./);
    await shot('05-restored');
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(model.errors, []);
  result.passed = true;
} catch (error) {
  result.error = String(error.stack ?? error);
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await harness.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise((done) => proxy.close(done));
}
