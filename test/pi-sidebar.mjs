import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture, isolatedApp, lastUser, eventually } from './pi-desktop-fixture.mjs';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'sidebar');
mkdirSync(dir, { recursive: true });
const seed = '请回复未读检查样本';
const server = await fixture((body) => {
  if (lastUser(body) === seed) return '未读检查样本';
  throw Error('sidebar actions should not call a model');
});
const client = await isolatedApp(server, process.argv[2]);
const result = { passed: false, steps: [], errors: [] };
let page, app;
const label = '筛选、展示方式与排序';
const button = (name) => page.getByRole('button', { name, exact: true });
const item = (name) => page.getByRole('menuitem', { name });
const option = (name) => page.getByRole('menuitemradio', { name, exact: true });
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const trigger = () => button(label);
const projects = () => page.locator('.pi-project-title>button:first-child');
const rows = () => page.locator('.pi-session-row');
async function shot(name) {
  await page.screenshot({ path: join(dir, name + '.png'), scale: 'css', animations: 'disabled' });
  result.steps.push(name);
}
async function open() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await trigger().waitFor();
}
async function choose(key, value) {
  await trigger().click();
  await item(new RegExp('^' + key + ' ')).click();
  await option(value).click();
  await page.getByRole('menu').first().waitFor({ state: 'hidden' });
}
try {
  await open();
  const original = await page.evaluate(async () =>
    (await window.friendPi.snapshot()).sessions.find((s) => s.kind === 'chat'),
  );
  await act({ type: 'update', id: original.id, patch: { title: '产品交付验收' } });
  const other = join(client.root, '资料整理');
  mkdirSync(other);
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, other);
  await button('打开项目').click();
  await projects().nth(1).waitFor();
  const chosen = await page.evaluate(
    async (workspace) => (await window.friendPi.snapshot()).sessions.find((s) => s.workspace === workspace),
    other,
  );
  await act({ type: 'update', id: chosen.id, patch: { title: '读书会资料', pinned: true } });
  await act({ type: 'new', workspace: other, title: '本周活动清单' });
  await button('本周活动清单').waitFor();
  await trigger().click();
  await item(/^状态 /).hover();
  await option('进行中').waitFor();
  await shot('01-options');
  await page.keyboard.press('Escape');
  await page.locator('.pi-filter-flyout').waitFor({ state: 'hidden' });
  await trigger().click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.getByText('本地任务', { exact: true }).waitFor();
  assert.equal(await projects().count(), 0);
  assert.equal(await rows().count(), 3);
  await choose('类型', '已置顶');
  await button('清除筛选').waitFor();
  assert.equal(await rows().count(), 1);
  await button('读书会资料').waitFor();
  await shot('02-pinned');
  await choose('状态', '进行中');
  await page.getByText('没有符合筛选条件的会话').waitFor();
  await button('搜索会话').click();
  const search = page.getByRole('textbox', { name: '搜索会话' });
  await search.fill('验收');
  await page
    .getByRole('dialog', { name: '全局搜索' })
    .getByRole('option')
    .filter({ hasText: '产品交付验收' })
    .waitFor();
  await search.press('Escape');
  await button('清除筛选').click();
  await choose('展示方式', '按项目展示');
  await choose('项目排序', '手动');
  const initial = await projects().allTextContents();
  await projects().nth(0).press('Alt+ArrowDown');
  const keyboard = await projects().allTextContents();
  assert.deepEqual(keyboard, initial.slice().reverse());
  await projects().nth(0).dragTo(projects().nth(1));
  assert.deepEqual(await projects().allTextContents(), initial);
  await projects().nth(1).dragTo(projects().nth(0));
  assert.deepEqual(await projects().allTextContents(), keyboard);
  await client.closeWindow();
  await open();
  assert.deepEqual(await projects().allTextContents(), keyboard);
  await shot('03-restore');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(640, 520));
  await trigger().click();
  await item(/^Agents /).click();
  await option('子任务').waitFor();
  const menus = await page.locator('.pi-filter-list').evaluateAll((nodes) =>
    nodes.map((node) => {
      const r = node.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        visible: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      };
    }),
  );
  assert.ok(menus.length === 2 && menus.every((m) => m.visible));
  assert.ok(menus[1].right - menus[1].left <= 180);
  assert.ok(
    await page
      .locator('.pi-section-title')
      .first()
      .evaluate((el) => {
        const heading = el.querySelector('span');
        const rect = heading.getBoundingClientRect();
        const line = parseFloat(getComputedStyle(heading).lineHeight);
        return (
          rect.height <= line + 0.5 &&
          rect.right <= el.querySelector('button').getBoundingClientRect().left &&
          el.querySelector('.pi-sidebar-controls').getBoundingClientRect().right <=
            el.getBoundingClientRect().right
        );
      }),
  );
  result.menus = menus;
  await shot('04-compact');
  await page.keyboard.press('ArrowLeft');
  await item('重置侧栏设置').click();
  assert.equal(await trigger().getAttribute('aria-expanded'), 'false');
  assert.deepEqual(await projects().allTextContents(), initial);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1100, 820));
  assert.equal(server.requests.length, 0);
  await page
    .locator('[data-session-id="' + original.id + '"] button')
    .first()
    .click();
  const box = page.getByRole('textbox', { name: '输入消息', exact: true });
  await box.fill(seed);
  await box.press('Enter');
  await eventually(
    async () =>
      page.evaluate(async (id) => {
        const s = (await window.friendPi.snapshot()).sessions.find((s) => s.id === id);
        return s?.status === 'idle' && s.lastReplyId;
      }, original.id),
    '未收到用于未读测试的回复',
  );
  assert.equal(server.requests.length, 1);
  const unreadTarget = await page.evaluate(async () =>
    (await window.friendPi.snapshot()).sessions.find(
      (s) =>
        s.kind === 'chat' && !s.archived && !s.taskId && !s.isChild && s.status === 'idle' && s.lastReplyId,
    ),
  );
  assert.ok(unreadTarget, '需要一条带 lastReplyId 的 idle 普通会话');
  await act({ type: 'update', id: unreadTarget.id, patch: { title: '未读切换验证' } });
  await button('未读切换验证').waitFor();
  const unreadRow = () => page.locator('.pi-session-row').filter({ hasText: '未读切换验证' });
  const unreadDot = () => unreadRow().locator('.pi-unread');
  async function rowMenuAction(name) {
    await unreadRow().click({ button: 'right' });
    const popover = unreadRow().locator('.pi-row-popover');
    await popover.waitFor();
    await popover.getByRole('button', { name, exact: true }).click();
    await popover.waitFor({ state: 'hidden' });
  }
  await unreadRow().locator('button').first().click();
  await rowMenuAction('标记为未读');
  await unreadDot().waitFor();
  assert.equal(await unreadDot().getAttribute('title'), '已标为未读');
  assert.ok(await unreadRow().evaluate((el) => el.classList.contains('is-active')));
  await shot('05-manual-unread-selected');
  await choose('状态', '未读');
  await unreadRow().waitFor();
  await button('清除筛选').click();
  await unreadRow().waitFor();
  const projectGroup = unreadRow().locator('xpath=ancestor::div[contains(@class,"pi-project")][1]');
  const groupTitle = (await projectGroup.locator('.pi-project-title .pi-label').first().innerText()).trim();
  await projectGroup.locator('.pi-project-title>button').first().click();
  const collapsedGroup = page
    .locator('.pi-project')
    .filter({ has: page.locator('.pi-project-title .pi-label', { hasText: groupTitle }) })
    .first();
  await collapsedGroup.locator('.pi-group-unread').waitFor();
  const groupLabel = await collapsedGroup.locator('.pi-group-unread').getAttribute('title');
  assert.match(groupLabel ?? '', /^[1-9]\d* 项有新回复$/);
  await collapsedGroup.locator('.pi-project-title>button').first().click();
  await unreadRow().waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await unreadDot().waitFor();
  assert.equal(await unreadDot().getAttribute('title'), '已标为未读');
  await button('设置').click();
  await page.locator('.pi-preferences').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.pi-preferences').waitFor({ state: 'hidden' });
  await unreadRow().waitFor();
  await unreadDot().waitFor();
  assert.equal(await unreadDot().getAttribute('title'), '已标为未读');
  await shot('06-manual-unread-persists');
  await unreadRow().click({ button: 'right' });
  const unreadMenu = unreadRow().locator('.pi-row-popover');
  await unreadMenu.getByRole('button', { name: '标为已读', exact: true }).waitFor();
  const unreadMenuBox = await unreadMenu.boundingBox();
  assert.ok(unreadMenuBox, 'unread menu should have a bounding box');
  assert.ok(unreadMenuBox.width <= 210, `unread menu width ${unreadMenuBox.width} should be <= 210`);
  await shot('07-unread-menu-read');
  await unreadMenu.getByRole('button', { name: '标为已读', exact: true }).click();
  await unreadMenu.waitFor({ state: 'hidden' });
  await unreadDot().waitFor({ state: 'hidden' });
  await rowMenuAction('标记为未读');
  await unreadDot().waitFor();
  await unreadRow().locator('button').first().click();
  await unreadDot().waitFor({ state: 'hidden' });
  await rowMenuAction('标记为未读');
  await unreadDot().waitFor();
  const otherRow = page.locator('.pi-session-row').filter({ hasNotText: '未读切换验证' }).first();
  await otherRow.locator('button').first().click();
  await unreadDot().waitFor();
  assert.equal(await unreadDot().getAttribute('title'), '已标为未读');
  await unreadRow().locator('button').first().click();
  await unreadDot().waitFor({ state: 'hidden' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(640, 400));
  await page.waitForTimeout(120);
  const lastRow = rows().last();
  await lastRow.scrollIntoViewIfNeeded();
  await lastRow.click({ button: 'right' });
  const narrowMenu = lastRow.locator('.pi-row-popover');
  await narrowMenu.waitFor();
  const narrowBox = await narrowMenu.boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(narrowBox, '窄窗口应显示会话菜单');
  assert.ok(narrowBox.x >= 0 && narrowBox.y >= 0, '菜单不应越出左边或顶部');
  assert.ok(narrowBox.x + narrowBox.width <= viewport.width + 1, '菜单不应越出右边');
  assert.ok(narrowBox.y + narrowBox.height <= viewport.height + 1, '菜单不应越出底部');
  const narrowStyle = await narrowMenu.evaluate((el) => ({
    overflowY: getComputedStyle(el).overflowY,
    clientHeight: el.clientHeight,
  }));
  assert.ok(['auto', 'scroll'].includes(narrowStyle.overflowY), '窄窗口菜单应可滚动');
  assert.ok(narrowStyle.clientHeight <= viewport.height);
  await shot('08-narrow-row-menu');
  await page.keyboard.press('Escape');
  await narrowMenu.waitFor({ state: 'hidden' });
  assert.deepEqual(result.errors, []);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(server.errors, []);
  result.passed = true;
} finally {
  if (!result.passed) await shot('failure').catch(() => {});
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
