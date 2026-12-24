// Isolated signed-client restart acceptance. Optional absolute executable path as argv[2].
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, tool, toolText, repo } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'workspace-restart');
mkdirSync(out, { recursive: true });
const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { sourceSha256, passed: false, screenshots: [], errors: [] };

const cacheKey = 'friend-pi-workspace-v1';
const file = 'restart-report.md';
const first = '# 首次交付\n\nALDER_RESTART_BODY\n';
const next = '# 第二次交付\n\nBIRCH_RESTART_BODY\n';
const promptChild = '核对独立子任务 RESTART_CHILD';
const server = await fixture((body) => {
  const text = lastUser(body);
  const last = body.messages.at(-1);
  if (text === promptChild) return '独立子任务已完成。';
  if (text === '创建重启测试报告')
    return last.role === 'tool'
      ? '第一版已完成。'
      : tool('write', { path: file, content: first }, 'restart-write');
  if (text === '更新重启测试报告')
    return last.role === 'tool'
      ? '第二版已完成。'
      : tool('edit', { path: file, oldText: first, newText: next }, 'restart-edit');
  if (text === '派发重启测试子任务') {
    if (last.role !== 'tool')
      return tool('spawn_agent', { title: '重启测试子任务', prompt: promptChild }, 'restart-child');
    if (last.tool_call_id === 'restart-child')
      return tool(
        'wait_agent',
        { id: JSON.parse(toolText(body).at(-1)).id, timeoutMs: 30000 },
        'restart-wait',
      );
    return '子任务结果已收集。';
  }
  throw Error('意外模型请求：' + text);
});
const client = await isolatedApp(server, exe);
let page;
const errors = [];
async function capture(name) {
  const filename = name + '.png';
  await page.screenshot({ path: join(out, filename), scale: 'css', animations: 'disabled' });
  result.screenshots.push(filename);
}
const button = (name) => page.getByRole('button', { name, exact: true });
const mainChat = () => page.locator('.pi-chat-area:not(.pi-side-chat)');
const panel = () => page.locator('.pi-right-panel');
const tabs = () => page.locator('.friend-tabs > div');
const row = (id) => page.locator(`[data-session-id="${id}"]`).locator('button[aria-current]');
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const setting = (desktop) =>
  page.evaluate((desktop) => window.friendPi.act({ type: 'settings', patch: { desktop } }), desktop);
const cache = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), cacheKey);
const width = () => panel().getByRole('separator', { name: '调整工作台宽度' });
const names = () =>
  tabs()
    .locator('button[aria-current], button[aria-label^="切换到"]')
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
async function open() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => errors.push(error.message));
  await mainChat().getByRole('textbox', { name: '输入消息' }).waitFor();
}
async function choose(id) {
  await row(id).click();
  await page.locator(`[data-session-id="${id}"] button[aria-current="true"]`).waitFor();
}
async function send(text, answer, approve = false) {
  const composer = mainChat().getByRole('textbox', { name: '输入消息' });
  await composer.fill(text);
  await composer.press('Enter');
  if (approve) {
    const approval = page.locator('[data-request-id]').filter({ hasText: file });
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
  }
  await mainChat().getByText(answer, { exact: true }).waitFor();
}
async function showView(name) {
  await button('添加标签页').click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}
async function pinnedTab() {
  return tabs().filter({ has: page.locator('.friend-pin-mark') });
}
try {
  await open();
  const root = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  assert.ok(root.workspace.startsWith(client.root));
  mkdirSync(join(root.workspace, '参考资料'));
  writeFileSync(join(root.workspace, '参考资料', '议程.md'), '独立目录文件');
  await send('创建重启测试报告', '第一版已完成。', true);
  await send('更新重启测试报告', '第二版已完成。', true);
  await send('派发重启测试子任务', '子任务结果已收集。');
  const child = await eventually(
    async () => (await snapshot()).sessions.find((s) => s.parentId === root.id && s.isChild),
    '未找到委派子会话',
  );
  await setting({ restoreWorkbench: true, separateFiles: false });
  await page.keyboard.press('Meta+p');
  await showView('变更');
  const changes = panel().locator('.pwb-card').filter({ hasText: file });
  await changes
    .last()
    .getByRole('button', { name: /查看此版本/ })
    .click();
  await panel().getByText('ALDER_RESTART_BODY', { exact: true }).waitFor();
  await panel().getByRole('button', { name: '源码', exact: true }).click();
  assert.equal(await panel().locator('pre.pwb-code').textContent(), first);
  await panel().getByRole('button', { name: '显示文件树' }).click();
  await panel()
    .locator('.pwb-tree')
    .getByRole('button', { name: /参考资料/ })
    .click();
  await panel().locator('.pwb-tree').getByText('议程.md').waitFor();
  await panel().getByRole('button', { name: '查看本轮变更', exact: true }).click();
  const oldVersion = await panel().getByLabel('版本').inputValue();
  const active = tabs().locator('button[aria-current="page"]');
  await active.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '固定标签', exact: true }).waitFor();
  await capture('01-pin-menu');
  await page.getByRole('menuitem', { name: '固定标签', exact: true }).click();
  await (await pinnedTab()).waitFor();
  await panel().getByLabel('版本').selectOption({ label: '最新交付 · 第 2 版' });
  await panel().getByText('BIRCH_RESTART_BODY', { exact: true }).waitFor();
  await panel().locator('.pwb-tree').getByText('议程.md').click();
  await panel().getByText('独立目录文件', { exact: true }).waitFor();
  assert.equal(await tabs().filter({ hasText: file }).count(), 1, '固定旧版保留，未固定新版复用');
  await button('切换到概览').click();
  await panel()
    .getByRole('button', { name: /重启测试子任务/ })
    .click();
  await panel().locator('.pi-side-chat').getByText('独立子任务已完成。', { exact: true }).waitFor();
  const childTab = tabs().filter({ hasText: '重启测试子任务' });
  const firstFile = tabs().filter({ hasText: file });
  await childTab.dragTo(firstFile);
  const ordered = await names();
  assert.ok(ordered[0].includes('概览'));
  assert.ok(
    ordered.findIndex((name) => name.includes(child.title.replace(/^子任务 · /, ''))) <
      ordered.findIndex((name) => name.includes(file)),
  );
  const childWidth = width();
  await childWidth.focus();
  await childWidth.press('ArrowLeft');
  await childWidth.press('ArrowLeft');
  const rootWidth = await childWidth.getAttribute('aria-valuenow');
  await button('新建会话').click();
  const second = await eventually(
    async () => (await snapshot()).sessions.find((s) => s.kind === 'chat' && !s.parentId && s.id !== root.id),
    '第二会话未创建',
  );
  writeFileSync(join(second.workspace, '独立.md'), '# 独立会话资料');
  // Creation is acknowledged by the catalog before React has rendered the new owner.
  await page.locator(`[data-session-id="${second.id}"] button[aria-current="true"]`).waitFor();
  await panel().waitFor({ state: 'hidden' });
  await mainChat().getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
  await page.keyboard.press('Meta+p');
  await panel().locator('.pwb-row').filter({ hasText: '独立.md' }).click();
  await panel().getByRole('heading', { name: '独立会话资料' }).waitFor();
  await width().focus();
  await width().press('ArrowRight');
  const secondWidth = await width().getAttribute('aria-valuenow');
  assert.notEqual(secondWidth, rootWidth);
  await button('关闭工作台').click();
  await choose(root.id);
  await panel().locator('.pi-side-chat').waitFor();
  await page.keyboard.press('Meta+j');
  await page.getByRole('region', { name: '会话终端' }).waitFor();
  const disk = await eventually(async () => {
    const stored = await cache();
    return stored?.roots[root.id]?.deck.tabs.some((tab) => tab.pinned) &&
      stored.roots[second.id]?.open === false
      ? stored
      : undefined;
  }, '工作台缓存未写入');
  assert.doesNotMatch(JSON.stringify(disk), /ALDER_RESTART_BODY|BIRCH_RESTART_BODY|独立目录文件/);
  const network = { requests: server.requests.length, blocked: server.blocked.length };
  await client.closeWindow();
  await open();
  await page.locator(`[data-session-id="${root.id}"] button[aria-current="true"]`).waitFor();
  await panel().locator('.pi-side-chat').getByText('独立子任务已完成。', { exact: true }).waitFor();
  assert.deepEqual(await names(), ordered);
  assert.equal(await width().getAttribute('aria-valuenow'), rootWidth);
  assert.equal(await page.locator('.pi-terminal').count(), 0, '重启不得恢复终端');
  await capture('02-restored-child');
  await (await pinnedTab()).locator('button[aria-label^="切换到"]').click();
  await panel().locator('pre.pwb-code').waitFor();
  assert.equal(await panel().locator('pre.pwb-code').textContent(), first);
  assert.equal(await panel().getByLabel('版本').inputValue(), oldVersion);
  await panel().locator('.pwb-tree').getByText('议程.md').waitFor();
  await panel().getByRole('button', { name: '收起本轮变更', exact: true }).waitFor();
  await capture('03-restored-version');
  await choose(second.id);
  await panel().waitFor({ state: 'hidden' });
  await button('工作台').click();
  await panel().getByRole('heading', { name: '独立会话资料' }).waitFor();
  assert.equal(await width().getAttribute('aria-valuenow'), secondWidth);
  assert.equal(await tabs().filter({ hasText: file }).count(), 0);
  await choose(root.id);
  await panel().locator('pre.pwb-code').waitFor();
  await page.keyboard.press('Meta+t');
  await panel()
    .getByRole('textbox', { name: '网页地址' })
    .fill('https://example.org/?token=RESTART_URL_SECRET');
  await eventually(
    async () => (await cache())?.roots[root.id]?.deck.tabs.some((tab) => tab.selection?.tab === 'browser'),
    '网页空标签未保存',
  );
  assert.doesNotMatch(JSON.stringify(await cache()), /RESTART_URL_SECRET/);
  await client.closeWindow();
  await open();
  const browser = panel().getByRole('textbox', { name: '网页地址' });
  await browser.waitFor();
  assert.equal(await browser.inputValue(), '');
  assert.equal(await panel().locator('.pwb-web-text').count(), 0);
  assert.equal(server.requests.length, network.requests, '两次重启不应发送模型请求');
  assert.equal(server.blocked.length, network.blocked, '两次重启不应发送网页请求');
  await (await pinnedTab()).locator('button[aria-label^="切换到"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '取消固定' }).click();
  assert.equal(await (await pinnedTab()).count(), 0);
  await setting({ restoreWorkbench: false });
  await eventually(async () => (await cache()) === null, '关闭恢复后没有清理缓存');
  assert.ok((await tabs().count()) > 0, '关闭恢复只影响跨重启，当前窗口标签保留');
  await client.closeWindow();
  await open();
  await page.locator(`[data-session-id="${root.id}"] button[aria-current="true"]`).waitFor();
  await panel().waitFor({ state: 'hidden' });
  assert.equal(await cache(), null);
  assert.equal(server.requests.length, network.requests);
  assert.deepEqual(errors, []);
  assert.deepEqual(server.errors, []);
  result.passed = true;
  console.log(
    'PASS isolated workspace restart: exact versions, pins, reading, trees, child order, per-owner widths, no background requests, preference clearing',
  );
} catch (error) {
  result.failure = error.stack ?? String(error);
  if (page) {
    try {
      await capture('failure');
    } catch {}
  }
  throw error;
} finally {
  result.errors = errors;
  result.fixtureErrors = server.errors;
  result.modelRequests = server.requests.length;
  result.blockedRequests = server.blocked;
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
