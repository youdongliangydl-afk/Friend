// Real window-region capture, dropped pixels and Pi requests, no screen permission or system clipboard required.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fixture, isolatedApp, repo, eventually } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'captures');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
  ),
);
const proof = { passed: false, sourceSha256, steps: [], errors: [] };
const server = await fixture(() => '已收到你提供的两张图片。');
const client = await isolatedApp(server, exe);
let page, app;
const shot = async (name) =>
  page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
const step = (title) => {
  proof.steps.push(title);
  console.log('PASS', title);
};
const b = (name) => page.getByRole('button', { name, exact: true });
const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const menu = () => page.getByRole('menuitem', { name: '截取窗口区域' });
const stat = () => page.evaluate(() => window.friendPi.captureInfo());
const clip = () => page.locator('.pi-draft-thumb img');
async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await box().waitFor();
  await app.evaluate(({ clipboard, shell }) => {
    clipboard.writeImage = (img) => {
      globalThis.capturedShape = img.getSize();
    };
    shell.openPath = async (path) => {
      globalThis.captureFolder = path;
      return '';
    };
  });
}
async function pasteImage() {
  await box().evaluate(async (field) => {
    const canvas = document.createElement('canvas');
    canvas.width = 260;
    canvas.height = 120;
    const drawing = canvas.getContext('2d');
    drawing.fillStyle = '#d5eee9';
    drawing.fillRect(0, 0, 260, 120);
    drawing.fillStyle = '#174238';
    drawing.font = '20px sans-serif';
    drawing.fillText('读书会 · 第 3 期', 22, 64);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    field.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
}
try {
  await launch();
  await box().fill('本周读书会的签到时间需要调整，请按图片里的内容整理。');
  await b('截图').click();
  await menu().waitFor();
  await shot('01-entry');
  await menu().click();
  await page.locator('dialog.pi-region[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.pi-region').waitFor({ state: 'detached' });
  assert.equal((await stat()).count, 0);
  await b('设置').click();
  await page.getByRole('switch', { name: '将截图复制到剪贴板' }).click();
  await eventually(async () => (await stat()).copy, '截图偏好未保存');
  await b('返回会话').click();
  await b('截图').click();
  await menu().click();
  await page.locator('dialog.pi-region[open]').waitFor();
  const bounds = await box().boundingBox();
  const x = Math.round(bounds.x) - 8,
    y = Math.round(bounds.y) - 8;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 410, y + 105, { steps: 12 });
  await shot('02-selection');
  await page.mouse.up();
  await clip().first().waitFor();
  const path = await page.locator('.pi-draft-chip').first().getAttribute('title');
  assert.ok(path.startsWith(join(client.data, 'captures') + '/'));
  const shape = await app.evaluate(() => globalThis.capturedShape);
  assert.ok(shape.width >= 410 && shape.height >= 105);
  proof.actualPixels = shape;
  await page.locator('.pi-draft-thumb').click();
  await page.getByRole('dialog', { name: '待发送图片' }).waitFor();
  await shot('03-preview');
  await b('关闭图片预览').click();
  step('窗口区域框选、取消、预览与剪贴板写入参数');
  await pasteImage();
  await clip().nth(1).waitFor();
  assert.match(await box().inputValue(), /^本周读书会/);
  await eventually(async () => (await stat()).kept === 2, '两份草稿应受保护');
  await shot('04-paste');
  await client.closeWindow();
  await launch();
  await clip().nth(1).waitFor();
  assert.match(await box().inputValue(), /^本周读书会/);
  assert.equal((await stat()).copy, true);
  await pasteImage();
  await clip().nth(2).waitFor();
  await page.locator('.pi-chip-close').last().click();
  await eventually(
    async () => (await stat()).kept === 2 && (await stat()).count === 3,
    '未使用的图片应可以清理',
  );
  await b('设置').click();
  await b('清理截图缓存').click();
  await shot('05-clean');
  await b('取消').click();
  assert.equal((await stat()).count, 3);
  await b('清理截图缓存').click();
  await b('确认清理').click();
  await eventually(async () => (await stat()).count === 2, '清理未生效');
  assert.ok(existsSync(path));
  await b('打开截图文件夹').click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.captureFolder)) === join(client.data, 'captures'),
    '打开的不是截图缓存目录',
  );
  await b('返回会话').click();
  step('粘贴保留文字、重启恢复、移除、清理确认与跳过草稿');
  await box().press('Enter');
  await page.getByText('已收到你提供的两张图片。', { exact: true }).waitFor();
  const user = server.requests.at(-1).body.messages.findLast((m) => m.role === 'user');
  const parts = user.content.filter((p) => p.type === 'image_url');
  assert.equal(parts.length, 2);
  const png = readFileSync(path).toString('base64');
  assert.ok(parts.some((p) => p.image_url.url === 'data:image/png;base64,' + png));
  await page.locator('.pi-sent-chip .pi-sent-thumb').nth(1).waitFor();
  await shot('06-sent');
  await eventually(async () => (await stat()).kept === 0, '发送后未释放草稿');
  await page.evaluate(() => window.friendPi.captureClean());
  assert.ok(!existsSync(path));
  await client.closeWindow();
  await launch();
  await page.locator('.pi-sent-chip').first().click();
  const sent = page.locator('.pi-material-dialog[open] img');
  assert.equal(await sent.getAttribute('src'), 'data:image/png;base64,' + png);
  await sent.click();
  assert.ok(await sent.evaluate((img) => img.classList.contains('is-zoomed')));
  await shot('07-restored');
  await b('关闭附件').click();
  step('原生 Pi 请求确实携带两张图片，清理后重启仍可放大发送时的快照');
  await b('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await pasteImage();
  await clip().first().waitFor();
  await shot('08-bunny');
  await page.locator('.pi-chip-close').first().click();
  step('助理输入框可粘贴、预览和移除图片');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
