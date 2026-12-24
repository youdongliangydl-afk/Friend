import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const directory = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'layout');
mkdirSync(out, { recursive: true });
const result = {
  sourceSha256: JSON.parse(readFileSync(join(directory, 'build-info.json'), 'utf8')).sourceSha256,
  executable: exe,
  views: [],
  rendererErrors: [],
  passed: false,
};
const endpoint = await fixture(() => '已收到中文输入。');
const harness = await isolatedApp(endpoint, exe);
let page;
try {
  const opened = await harness.launch();
  page = opened.page;
  page.on('pageerror', (e) => result.rendererErrors.push(e.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const panel = page.locator('section[aria-label="我的事项"]');
  const frame = () =>
    page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
  const check = async (kind, width, height) => {
    await opened.app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
      [width, height],
    );
    await page.waitForFunction(
      ([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2,
      [width, height],
      { timeout: 4000 },
    );
    await page.evaluate(() => document.fonts.ready);
    await frame();
    const box = await input.boundingBox();
    const chat = await page.locator('.pi-chat-area').first().boundingBox();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const desk = await panel.boundingBox({ timeout: 1100 }).catch(() => null);
    result.views.push({ kind, width, height, box, chat, desk, overflow });
    assert.ok(
      overflow <= 1 &&
        box &&
        chat &&
        box.x >= 0 &&
        box.x + box.width <= width + 1 &&
        box.y + box.height <= height + 1,
    );
    if (kind === 'empty') assert.ok(box.y > height * 0.2 && box.y < height * 0.68);
    if (kind === 'chat') assert.ok(box.y > height * 0.65);
    if (kind === 'assistant') {
      assert.ok(desk && desk.width > width * 0.38 && desk.width < width * 0.52);
      assert.ok(box.x + box.width <= desk.x + 1);
      assert.equal(await page.locator('.pi-permission-button').count(), 0);
    }
    await page.mouse.move(6, 6);
    await page.screenshot({
      path: join(out, kind + '-' + width + '.png'),
      scale: 'css',
      animations: 'disabled',
    });
  };
  await input.waitFor();
  await page.emulateMedia({ colorScheme: 'light' });
  const count = () => page.evaluate(async () => (await window.friendPi.snapshot()).sessions.length);
  const before = await count();
  await page.keyboard.press('Meta+n');
  await eventually(async () => (await count()) === before + 1, '快捷键未新建会话');
  await page.getByRole('heading', { name: '今天想完成什么？' }).waitFor();
  result.shortcut = true;
  await check('empty', 1280, 800);
  await check('empty', 1920, 1080);
  await input.focus();
  await input.dispatchEvent('compositionstart', { data: '' });
  await input.fill('中文选词');
  await input.press('Enter');
  await frame();
  assert.equal(endpoint.requests.length, 0);
  assert.ok((await input.inputValue()).startsWith('中文选词'));
  await input.dispatchEvent('compositionend', { data: '中文选词' });
  await input.fill('中文选词');
  await input.press('Shift+Enter');
  await page.keyboard.insertText('第二行');
  assert.equal(await input.inputValue(), '中文选词\n第二行');
  await input.press('Enter');
  await page.getByText('已收到中文输入。', { exact: true }).waitFor();
  assert.equal(endpoint.requests.length, 1);
  assert.match(lastUser(endpoint.requests[0].body), /中文选词\n第二行/);
  result.compositionEvent = true;
  await check('chat', 1920, 1080);
  await check('chat', 1280, 800);
  await button('Doro助理').click();
  await button('展开侧栏').waitFor();
  await panel.waitFor();
  await check('assistant', 1280, 800);
  await check('assistant', 1920, 1080);
  assert.deepEqual(result.rendererErrors, []);
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  result.passed = true;
  console.log('PASS 1280 and 1920 ordinary + assistant, shortcut, composition, multiline submit');
} catch (error) {
  result.error = String(error.stack ?? error);
  await page?.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await harness.close();
  await endpoint.close();
}
