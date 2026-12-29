import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fixture, isolatedApp, eventually, repo } from './pi-desktop-fixture.mjs';
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'session-navigation');
mkdirSync(out, { recursive: true });
const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const proof = { passed: false, sourceSha256, screens: [], errors: [] };
const server = await fixture(() => '已完成。资料已逐项检查，当前有两件事需要跟进。');
const client = await isolatedApp(server, exe);
let page, app;
const b = (name) => page.getByRole('button', { name, exact: true });
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const action = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const composer = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const menu = () => b('当前会话操作').click();
const actions = () => page.locator('.pi-session-actions-menu');
const actionButton = (name) => actions().getByRole('button', { name, exact: true });
const choose = (name) => actionButton(name).click();
const usageInline = () => page.locator('.pi-metrics-inline').first();
const usageGauge = () => usageInline().locator('.pi-metrics-gauge');
const usageTotal = () => usageInline().locator('.pi-metrics-total');
const usageContext = () => usageInline().locator('.pi-context-meter');
async function shot(name) {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(name);
}
async function open() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await composer().waitFor();
  // Preserve the user's system clipboard and Finder while recording what the UI requested.
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (v) => {
          window.sessionCopy = v;
        },
      },
    }),
  );
  await app.evaluate(({ shell }) => {
    shell.showItemInFolder = (path) => {
      globalThis.revealed = path;
    };
  });
}
const fits = async (selector) => {
  const r = await page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      return {
        x: r.left,
        y: r.top,
        right: r.right,
        bottom: r.bottom,
        width: innerWidth,
        height: innerHeight,
      };
    });
  assert.ok(r.x >= 0 && r.y >= 0 && r.right <= r.width + 1 && r.bottom <= r.height + 1, JSON.stringify(r));
};
const nav = () => page.getByRole('navigation', { name: '设置导航' });
try {
  await open();
  const first = (await snap()).sessions.find((s) => s.kind === 'chat');
  const title = '读书会待办复核';
  await action({ type: 'update', id: first.id, patch: { title } });
  await composer().fill('请检查本周的读书会准备情况。');
  await composer().press('Enter');
  await page.getByText('已完成。资料已逐项检查，当前有两件事需要跟进。', { exact: true }).waitFor();
  await eventually(
    async () => (await snap()).sessions.find((s) => s.id === first.id).status === 'idle',
    'answer not settled',
  );
  await composer().fill('先不要发送这条草稿');
  await usageInline().waitFor();
  await fits('.pi-metrics-inline');
  const usageText = await usageInline().innerText();
  assert.match(usageText, /轮/);
  assert.match(usageText, /tok\/s/);
  assert.match(usageText, /135 tok/);
  assert.equal(await usageGauge().count(), 1);
  assert.equal(await usageTotal().count(), 1);
  assert.equal(
    await usageInline().locator('button, [aria-haspopup], [role="dialog"], .pi-popover, [title]').count(),
    0,
  );
  await usageGauge().click({ force: true });
  await usageTotal().click({ force: true });
  if (await usageContext().count()) await usageContext().click({ force: true });
  assert.equal(
    await page
      .locator('.pi-metrics-popover, .pi-context-popover, .pi-popover:visible, [role="dialog"]:visible')
      .count(),
    0,
  );
  await shot('01-usage');
  assert.equal(await composer().inputValue(), '先不要发送这条草稿');
  await menu();
  await shot('02-menu');
  await choose('置顶');
  await eventually(async () => (await snap()).sessions.find((s) => s.id === first.id).pinned, 'missing pin');
  await menu();
  await actionButton('复制').click();
  await actionButton('复制工作目录').click();
  await eventually(
    async () => (await page.evaluate(() => window.sessionCopy)) === first.workspace,
    'wrong workspace',
  );
  await menu();
  await actionButton('复制').click();
  await shot('02-copy-submenu');
  await actionButton('复制会话链接').click();
  await eventually(async () => (await page.evaluate(() => window.sessionCopy)) === 'friend://conversation/' + first.id, 'wrong id');
  await menu();
  const copyTrigger = actionButton('复制');
  await copyTrigger.focus();
  await page.keyboard.press('ArrowRight');
  await actionButton('复制工作目录').waitFor();
  await page.keyboard.press('Escape');
  await actions().waitFor();
  await actionButton('取消置顶').waitFor();
  await eventually(
    async () => copyTrigger.evaluate((el) => el === document.activeElement),
    'focus not returned to copy menu',
  );
  await page.keyboard.press('Escape');
  await page.locator('.pi-session-actions-menu').waitFor({ state: 'hidden' });
  await menu();
  await choose('在文件夹中显示');
  await eventually(
    async () => (await app.evaluate(() => globalThis.revealed)) === first.workspace,
    'wrong path',
  );
  const otherPath = join(client.root, '调研项目');
  mkdirSync(otherPath);
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
  }, otherPath);
  const other = await action({ type: 'new', title: '需求评审', choose: true });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  const firstRow = page.locator(`.pi-session-row[data-session-id="${first.id}"]`);
  const otherRow = page.locator(`.pi-session-row[data-session-id="${other.id}"]`);
  await otherRow.waitFor();
  await otherRow.locator('button').first().click();
  await firstRow.waitFor();
  assert.equal((await snap()).sessions.find((s) => s.id === first.id).archived, false);
  await page.evaluate(() => {
    window.sessionCopy = undefined;
  });
  await firstRow.getByText(title, { exact: true }).click({ button: 'right' });
  const rowPopover = page.locator('.pi-row-popover');
  await rowPopover.waitFor();
  await rowPopover.getByRole('button', { name: '复制', exact: true }).click();
  await rowPopover.getByRole('button', { name: '复制会话链接', exact: true }).click();
  await eventually(
    async () => (await page.evaluate(() => window.sessionCopy)) === 'friend://conversation/' + first.id,
    'sidebar copy took the current session instead of the right-clicked one',
  );
  assert.equal(await composer().inputValue(), '');
  await firstRow.locator('button').first().click();
  await eventually(async () => (await composer().inputValue()) === '先不要发送这条草稿', 'draft changed');
  await usageInline().waitFor();
  await usageTotal().click({ force: true });
  assert.equal(
    await page
      .locator('.pi-metrics-popover, .pi-context-popover, .pi-popover:visible, [role="dialog"]:visible')
      .count(),
    0,
  );
  await otherRow.locator('button').first().click();
  await eventually(async () => (await composer().inputValue()) === '', 'other session not active');
  await usageInline().waitFor({ state: 'hidden' });
  await firstRow.locator('button').first().click();
  await eventually(async () => (await composer().inputValue()) === '先不要发送这条草稿', 'draft changed');
  await usageInline().waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 520));
  await usageTotal().waitFor();
  await fits('.pi-metrics-inline');
  const narrow = await usageInline().evaluate((element) => ({
    overflow: element.scrollWidth - element.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  assert.ok(narrow.overflow < 2 && narrow.pageOverflow < 2, JSON.stringify(narrow));
  await shot('01-narrow-metrics');
  await usageTotal().click({ force: true });
  assert.equal(
    await page
      .locator('.pi-metrics-popover, .pi-context-popover, .pi-popover:visible, [role="dialog"]:visible')
      .count(),
    0,
  );
  await menu();
  await fits('.pi-session-actions-menu');
  await choose('归档');
  await b('恢复会话').waitFor();
  await action({ type: 'update', id: other.id, patch: { archived: true } });
  await eventually(
    async () => (await snap()).sessions.find((s) => s.id === other.id).archived,
    'other not archived',
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  await page.keyboard.press('Meta+Comma');
  await nav().getByRole('button', { name: '已归档任务' }).click();
  const search = page.getByRole('searchbox', { name: '搜索已归档任务' });
  await search.waitFor();
  const rows = page.locator('.pref-archive-row');
  assert.equal(await rows.count(), 2);
  await fits('.pref-archive-filter');
  await shot('03-narrow');
  await page.getByLabel('筛选归档项目').selectOption({ label: '调研项目' });
  assert.equal(await rows.count(), 1);
  assert.match(await rows.innerText(), /需求评审/);
  await page.getByLabel('筛选归档项目').selectOption('');
  await search.fill('读书会');
  assert.equal(await rows.count(), 1);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  await search.clear();
  await shot('04-archive');
  await b('恢复 ' + title).click();
  await b('打开会话').click();
  await composer().waitFor();
  assert.equal(await composer().inputValue(), '先不要发送这条草稿');
  assert.equal((await snap()).sessions.find((s) => s.id === other.id).archived, true);
  await client.closeWindow();
  await open();
  const restored = (await snap()).sessions.find((s) => s.id === first.id);
  assert.equal(restored.archived, false);
  assert.equal(restored.pinned, true);
  assert.equal(await composer().inputValue(), '先不要发送这条草稿');
  await usageInline().waitFor();
  await fits('.pi-metrics-inline');
  assert.match(await usageInline().innerText(), /135 tok/);
  assert.match(await usageInline().innerText(), /tok\/s/);
  await shot('05-after-restart');
  await usageTotal().click({ force: true });
  assert.equal(
    await page
      .locator('.pi-metrics-popover, .pi-context-popover, .pi-popover:visible, [role="dialog"]:visible')
      .count(),
    0,
  );
  await shot('05-usage-after-restart');
  assert.equal(await composer().inputValue(), '先不要发送这条草稿');
  await page.keyboard.press('Meta+Comma');
  const find = page.getByRole('combobox', { name: '搜索设置' });
  await find.fill('对比度');
  await find.press('Enter');
  await page.locator('[data-pref-anchor="页面对比度"].pref-search-highlight').waitFor();
  await find.fill('恢复会话');
  await find.press('Enter');
  await page.locator('[data-pref-anchor="搜索已归档任务"].pref-search-highlight').waitFor();
  await shot('06-archive-search');
  assert.deepEqual(server.errors, []);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS context and history, static metrics, pin, copy, reveal, archive search, restore, retained draft',
  );
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
