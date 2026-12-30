import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fixture, isolatedApp, eventually, repo } from './pi-desktop-fixture.mjs';
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'session-navigation');
mkdirSync(out, { recursive: true });
const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const proof = { passed: false, sourceSha256, screens: [], errors: [] };
const server = await fixture(() => ({
  content: '已完成。资料已逐项检查，当前有两件事需要跟进。',
  usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135, prompt_tokens_details: { cached_tokens: 80 } },
}));
const client = await isolatedApp(server, exe);
let page, app;
const b = (name) => page.getByRole('button', { name, exact: true });
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const action = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const composer = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const menu = () => b('当前会话操作').click();
const actions = () => page.locator('.pi-session-actions-menu');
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
  page.setDefaultTimeout(6000);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  await page.locator('.pi-product-mode button').filter({ hasText: 'Work' }).first().click();
  await composer().waitFor();
  // Keep the user's clipboard untouched.
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (v) => {
          window.sessionCopy = v;
        },
      },
    }),
  );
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
  const row = page.locator(`.pi-session-row[data-session-id="${first.id}"]`);
  const anchor = row.locator('button').first();
  const quick = row.locator('.pi-session-quick-actions');
  const pop = row.locator('.pi-row-popover');
  assert.equal(await row.locator('.pi-session-menu-trigger').count(), 0);
  assert.equal(await quick.evaluate(el => getComputedStyle(el).opacity), '0');
  assert.doesNotMatch(usageText, /缓存|%/);
  assert.equal(await page.locator('.cu-ring .cu-value').first().innerText(), '66.7');
  assert.equal(await page.locator('.pi-composer-footer:visible').count(), 0);
  assert.equal(await page.locator('.pi-input-tools .pi-metrics-inline:visible').count(), 1);
  await menu();
  await shot('02-menu');
  assert.doesNotMatch(await actions().innerText(), /置顶|重命名|搜索当前会话|定时任务|新建分支|压缩上下文|文件夹中显示|复制|项目|归档/);
  assert.match(await actions().innerText(), /查看轨迹/);
  await page.keyboard.press('Escape');
  await anchor.hover();
  assert.equal(await quick.evaluate(el => getComputedStyle(el).opacity), '1');
  await shot('02-hover');
  await anchor.dblclick();
  const input = row.getByRole('textbox', { name: '会话名称' });
  await input.fill('不保存');
  await input.press('Escape');
  await anchor.getByText(title, { exact: true }).waitFor();
  await anchor.dblclick();
  await input.fill('读书会准备清单');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.waitFor();
  await shot('02-edit');
  await input.press('Enter');
  await eventually(async () => (await snap()).sessions.find(s => s.id === first.id).title === '读书会准备清单', 'rename failed');
  await anchor.dblclick();
  await input.fill(title);
  await composer().click();
  await eventually(async () => (await snap()).sessions.find(s => s.id === first.id).title === title, 'blur failed');
  await anchor.click({ button: 'right' });
  assert.deepEqual(await pop.locator('button').allTextContents(), ['复制会话','复制会话链接','设置定时任务','导出为MarkDown']);
  await shot('02-context');
  await page.keyboard.press('Escape');
  assert.ok(await anchor.evaluate(el => el === document.activeElement));
  await anchor.hover();
  await quick.getByRole('button', { name: '置顶', exact: true }).click();
  await eventually(async () => (await snap()).sessions.find(s => s.id === first.id).pinned, 'missing pin');
  await anchor.click({ button: 'right' });
  await pop.getByRole('button', { name: '复制会话链接' }).click();
  await eventually(async () => (await page.evaluate(() => window.sessionCopy)) === 'friend://conversation/' + first.id, 'wrong id');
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
  await usageInline().waitFor({ state: 'hidden' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
  assert.ok(await page.locator('.cu-ring').first().isVisible());
  await shot('01-narrow-metrics');
  await menu();
  await fits('.pi-session-actions-menu');
  await page.keyboard.press('Escape');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  await usageInline().waitFor();
  await anchor.hover();
  await quick.getByRole('button', { name: '归档', exact: true }).click();
  await eventually(async () => (await snap()).sessions.find(s => s.id === first.id).archived, 'not archived');
  await action({ type: 'update', id: other.id, patch: { archived: true } });
  await eventually(
    async () => (await snap()).sessions.find((s) => s.id === other.id).archived,
    'other not archived',
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 830));
  await page.keyboard.press('Meta+Comma');
  await nav().getByRole('button', { name: '归档会话' }).click();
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
  const restoredRow = page.locator(`.pi-session-row[data-session-id="${first.id}"]`);
  const runAction = async name => {
    await restoredRow.locator('button').first().click({ button: 'right' });
    await restoredRow.locator('.pi-row-popover').getByRole('button', { name, exact: true }).click();
  };
  const exportPath = join(client.root, '会话导出.md');
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, exportPath);
  await runAction('导出为MarkDown');
  await eventually(() => existsSync(exportPath), 'Markdown not saved');
  assert.match(readFileSync(exportPath, 'utf8'), /请检查本周的读书会准备情况/);
  await runAction('设置定时任务');
  const scheduler = page.getByRole('dialog', { name: '会话定时任务' });
  await scheduler.waitFor();
  await scheduler.getByRole('button', { name: '完成' }).click();
  await scheduler.waitFor({ state: 'hidden' });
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
  await page.keyboard.press('Escape');
  await restoredRow.waitFor();
  const before = new Set((await snap()).sessions.map(s => s.id));
  await runAction('复制会话');
  await eventually(async () => (await snap()).sessions.some(s => !before.has(s.id)), 'missing copy');
  const created = (await snap()).sessions.filter(s => !before.has(s.id));
  assert.equal(created.length, 1);
  assert.equal(created[0].parentId, first.id);
  const copied = await eventually(async () => {
    const view = await page.evaluate(id => window.friendPi.view(id), created[0].id);
    return view?.messages?.length ? view : undefined;
  }, 'fork history did not load');
  assert.match(JSON.stringify(copied.messages), /请检查本周的读书会准备情况/);
  assert.match(JSON.stringify(copied.messages), /资料已逐项检查/);
  const origin = await action({type:'new', title:'待移动的笔记'});
  const source = page.locator(`.pi-session-row[data-session-id="${origin.id}"]`);
  const keep = await action({type:'new', title:'留在临时区'});
  const project = async (name) => {
    const path = join(client.root, name);
    mkdirSync(path);
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, path);
    await action({type:'new', title:name + '资料', choose:true});
    return path;
  };
  const left = await project('阅读小组');
  const right = await project('活动筹备');
  const move = async (name, expected, screenshot) => {
    const heading = page.locator('.pi-project-title').filter({hasText:name}).first();
    await heading.waitFor();
    await source.hover({position:{x:52,y:17}});
    const to = await heading.boundingBox();
    await page.mouse.down();
    await page.mouse.move(to.x + 58, to.y + to.height / 2, { steps: 15 });
    await page.locator('.pi-project[data-drop-active=true]').filter({hasText:name}).waitFor();
    if (screenshot) await shot(screenshot);
    await page.mouse.up();
    await eventually(async () => {
      const s = (await snap()).sessions.find(s => s.id === origin.id);
      return expected ? s.workspace === expected : s.temporary;
    }, 'drop failed: ' + name);
    assert.equal((await snap()).sessions.find(s => s.id === keep.id).temporary, true);
  };
  await move('阅读小组', left, '07-drag');
  assert.ok(!(await snap()).sessions.find(s => s.id === origin.id).previousWorkspace);
  await move('活动筹备', right, '08-drag');
  assert.equal((await snap()).sessions.find(s => s.id === origin.id).previousWorkspace, left);
  await move('临时会话', null);
  assert.ok(!(await snap()).sessions.find(s => s.id === origin.id).previousWorkspace);
  await shot('09-after-drag');
  assert.deepEqual(server.errors, []);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS context and history, responsive metrics, rename, pin, copy, context menu, archive search, restore, retained draft',
  );
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
