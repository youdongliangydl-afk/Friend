import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'wallpaper');
mkdirSync(output, { recursive: true });
const proof = { passed: false, sourceSha256, errors: [], screenshots: [], checks: [] };
const server = await fixture(() => '壁纸与对话相互独立。');
const client = await isolatedApp(server, exe);
const primary = join(client.root, 'wallpaper-fixture-local.png');
const alternate = join(client.root, 'wallpaper-replacement-local.png');
const small = join(client.root, 'wallpaper-small.png');

// A deterministic RGB PNG, generated from mathematical color bands; no user image or remote content.
function fixturePng(path, width, height, flip = false) {
  function chunk(name, data) {
    const type = Buffer.from(name),
      length = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([length, type, data, checksum]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1,
    pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const position = y * stride + x * 3 + 1;
      const band = Math.floor((x / width) * 4);
      pixels[position] = (flip ? 75 : 160) + band * 16;
      pixels[position + 1] = 60 + Math.round((160 * y) / height);
      pixels[position + 2] = (flip ? 175 : 60) + (3 - band) * 20;
    }
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(pixels)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}
fixturePng(primary, 1600, 900);
fixturePng(alternate, 1300, 1000, true);
fixturePng(small, 640, 360);

let app, page;
const button = (name) => page.getByRole('button', { name, exact: true });
const section = () => page.getByRole('region', { name: '壁纸' });
const slider = (axis) => page.getByLabel('壁纸' + axis + '位置', { exact: true });
const state = () => page.evaluate(() => window.friendPi.wallpaper('get'));
const active = () => page.locator('html').getAttribute('data-wallpaper');
const painted = () =>
  page
    .locator('.pi-app')
    .evaluate((el) => ({
      image: getComputedStyle(el).backgroundImage.includes('data:image/jpeg;base64,'),
      position: getComputedStyle(el).backgroundPosition,
    }));
async function shot(name) {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
}
async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await page.getByRole('textbox', { name: '输入消息' }).waitFor();
  await page.evaluate(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          copied = value;
        },
        readText: async () => copied,
      },
    });
  });
}
async function openSettings() {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await page.getByText('高级设置', {exact: true}).click();
  await section().scrollIntoViewIfNeeded();
}
async function choose(path) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: !path, filePaths: path ? [path] : [] });
  }, path);
  await button((await button('更换图片').count()) ? '更换图片' : '选择本地图片').click();
}
const keepPreview = async () => {
  await page.getByRole('group', {name: '外观预览'}).getByRole('button', {name: '保留'}).click();
  await page.locator('.appearance-feedback').filter({hasText:'已保留当前外观'}).waitFor();
};
const moreColors = () => page.getByText('更多配色与字体', {exact:true}).click();
const closeSettings = () => page.locator('.pref-back').click();
try {
  await launch();
  assert.equal(await active(), null);
  await openSettings();
  await button('选择本地图片').waitFor();
  await shot('01-empty');
  await choose(small);
  await section()
    .getByText(/至少为 1024/)
    .waitFor();
  await choose(null);
  await button('选择本地图片').waitFor();
  assert.equal(await active(), null);
  await choose(primary);
  await button('保留').waitFor();
  assert.equal(await active(), 'true');
  await button('外观').click();
  const preview = page.locator('[data-wallpaper-preview]');
  await preview.scrollIntoViewIfNeeded();
  const box = await preview.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 18, box.y + box.height / 2, { steps: 3 });
  await page.mouse.up();
  assert.notEqual(await slider('水平').inputValue(), '50');
  await slider('水平').press('Home');
  await slider('垂直').press('End');
  await shot('02-unsaved-preview');
  await button('试用当前构图').click();
  await keepPreview();
  await eventually(async () => (await active()) === 'true', '保存后壁纸样式未应用');
  const saved = (await state()).current;
  assert.equal(saved.x, 0);
  assert.equal(saved.y, 100);
  assert.equal(saved.width, 1600);
  assert.equal(saved.height, 900);
  assert.ok(!JSON.stringify(saved).includes(primary));
  assert.equal((await painted()).image, true);
  assert.match((await painted()).position, /^0% 100%/);
  proof.checks.push('local selection, resolution validation, preview, crop and save');
  await openSettings();
  await button('恢复居中').click();
  await button('取消调整').click();
  await eventually(async () => (await slider('水平').inputValue()) === '0', '取消后未恢复水平位置');
  await choose(alternate);
  await button('还原').click();
  await openSettings();
  await eventually(async () => (await slider('垂直').inputValue()) === '100', '取消替换后未恢复之前的壁纸');
  assert.deepEqual((await state()).current, saved);
  await button('恢复居中').click();
  await button('试用当前构图').click();
  await keepPreview();
  assert.equal((await state()).current.x, 50);
  assert.equal((await state()).current.y, 50);
  await openSettings();
  await moreColors();
  await button('复制主题').click();
  await page.getByText('已复制主题', { exact: true }).waitFor();
  const theme = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(!theme.includes('wallpaper') && !theme.includes('data:image') && !theme.includes(primary));
  const snapshot = JSON.stringify(await page.evaluate(() => window.friendPi.snapshot()));
  assert.ok(!snapshot.includes('data:image/jpeg;base64,') && !snapshot.includes(primary));
  await button('浅色模式').click();
  await closeSettings();
  await shot('03-light-wallpaper');
  await openSettings();
  await moreColors();
  await button('深色模式').click();
  await closeSettings();
  await shot('04-dark-wallpaper');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(850, 700));
  await eventually(async () => (await page.evaluate(() => window.innerWidth)) <= 850, '未缩小测试窗口');
  await openSettings();
  await shot('05-narrow-preview');
  await closeSettings();
  await shot('06-narrow-wallpaper');
  proof.checks.push('cancel, center, theme independence, light/dark and narrow rendering');
  rmSync(primary);
  await client.closeWindow();
  await launch();
  await eventually(async () => (await active()) === 'true', '重启后未恢复壁纸');
  const restored = (await state()).current;
  assert.equal(restored.token, saved.token);
  assert.equal(restored.dataUrl, saved.dataUrl);
  assert.equal(restored.x, 50);
  await page.getByRole('textbox', { name: '输入消息' }).fill('请回应测试问题');
  await page.getByRole('textbox', { name: '输入消息' }).press('Enter');
  await page.getByText('壁纸与对话相互独立。', { exact: true }).waitFor();
  assert.ok(server.requests.length > 0);
  for (const request of server.requests) {
    const body = JSON.stringify(request.body);
    assert.ok(!body.includes(primary) && !body.includes(saved.dataUrl) && !body.includes(saved.token));
  }
  await shot('07-restarted-conversation');
  await openSettings();
  await choose(alternate);
  await keepPreview();
  assert.notEqual((await state()).current.token, saved.token);
  assert.deepEqual(readdirSync(join(client.data, 'wallpaper')), ['image.json']);
  await openSettings();
  await section().getByRole('button', {name:'移除'}).click();
  await button('还原').click();
  assert.equal(await active(), 'true');
  await openSettings();
  await section().getByRole('button', {name:'移除'}).click();
  await keepPreview();
  await eventually(async () => (await active()) === null, '清除后壁纸样式未恢复');
  assert.equal((await painted()).image, false);
  assert.deepEqual(await state(), { current: null, draft: null });
  assert.deepEqual(readdirSync(join(client.data, 'wallpaper')), []);
  await shot('08-cleared');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('restart without source file, no model payload leakage, replacement and clear');
  proof.passed = true;
} catch (err) {
  proof.errors.push(err instanceof Error ? (err.stack ?? err.message) : String(err));
  if (page) await shot('failure').catch(() => {});
  throw err;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
