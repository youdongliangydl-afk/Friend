import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, eventually, repo } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'appearance-rows');
mkdirSync(output, { recursive: true });
const base = process.argv[2]
  ? resolve(dirname(process.argv[2]), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, errors: [], checks: [], screenshots: [] };
let server, app;
try {
  server = await fixture(() => '已连接');
  app = await isolatedApp(server, process.argv[2]);
  const { page, app: electron } = await app.launch();
  page.on('pageerror', (e) => result.errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const input = (name) => page.getByLabel(name, { exact: true });
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await page.getByText('更多配色与字体', {exact:true}).click();
  assert.equal(await input('正文字号').inputValue(), '16');
  assert.equal(await input('行高').inputValue(), '1.7');
  await input('正文字号').selectOption('20');
  await input('行高').selectOption('2');
  await eventually(async () => (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.messageLeading === 2,
    '正文行高未保存');
  assert.equal(await page.locator('.appearance-reading-sample').evaluate(element => getComputedStyle(element).lineHeight), '40px');
  await button('恢复默认').click();
  await eventually(async () => (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.messageSize === 16,
    '正文排版未恢复');
  assert.equal(await input('行高').inputValue(), '1.7');
  result.checks.push('reading size and leading change and reset independently');
  for (const [width, height, name] of [
    [1200, 900, 'wide'],
    [650, 800, 'narrow'],
  ]) {
    await electron.evaluate(
      ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
      [width, height],
    );
    await eventually(async () => (await page.evaluate(() => innerWidth)) === width, '窗口尺寸没有生效');
    for (const [font, size] of [
      ['UI 字体', 'UI 字号'],
      ['代码字体', '代码字号'],
    ]) {
      const a = await input(font).boundingBox(),
        b = await input(size).boundingBox();
      assert.ok(a && b && Math.abs(a.y - b.y) < 3 && a.x + a.width <= b.x + 1, `${name}: ${font} row`);
      assert.ok(b.x + b.width <= width, `${name}: controls overflow`);
    }
    const path = join(output, `${name}.png`);
    await page.screenshot({ path, animations: 'disabled' });
    result.screenshots.push(path);
    result.checks.push(`${name}: font controls aligned and visible`);
  }
  await input('UI 字号').focus();
  await input('UI 字号').press('End');
  await eventually(
    async () => (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.fontSize === 16,
    '字号未保存',
  );
  result.checks.push('keyboard selection saved');
  await input('UI 字重').selectOption('600');
  await eventually(
    async () =>
      (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.uiWeight === 600,
    'UI 字重未保存',
  );
  assert.equal(
    await page.locator('.appearance-ui-sample').evaluate((element) => getComputedStyle(element).fontWeight),
    '600',
  );
  await input('代码字重').selectOption('700');
  await eventually(
    async () =>
      (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.codeWeight === 700,
    '代码字重未保存',
  );
  assert.equal(
    await page.locator('.appearance-code-sample').evaluate((element) => getComputedStyle(element).fontWeight),
    '700',
  );
  await input('UI 字重').selectOption('400');
  await input('代码字重').selectOption('400');
  await eventually(
    async () =>
      (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.uiWeight === 400 &&
      (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.codeWeight === 400,
    '字重未恢复默认',
  );
  result.checks.push('font weights save and apply');
  await button('深色模式').click();
  await eventually(
    async () => (await page.evaluate(() => window.friendPi.snapshot())).settings.desktop?.theme === 'dark',
    '深色未保存',
  );
  const dark = join(output, 'dark.png');
  await page.screenshot({ path: dark, animations: 'disabled' });
  result.screenshots.push(dark);
  result.checks.push('dark mode saved');
  await app.closeWindow();
  const reopened = await app.launch();
  await reopened.page.getByRole('button', { name: '设置', exact: true }).click();
  await reopened.page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await reopened.page.getByText('更多配色与字体', {exact:true}).click();
  assert.equal(await reopened.page.getByLabel('UI 字号', { exact: true }).inputValue(), '16');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.checks.push('font size survives restart');
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack ?? String(error));
} finally {
  try {
    await app?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    await server?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
}
if (!result.passed) process.exitCode = 1;
