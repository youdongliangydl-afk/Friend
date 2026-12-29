// Run after building; optional argument is the absolute packaged app executable.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')),
  'conversation-finder',
);
mkdirSync(output, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, steps: [], errors: [], screenshots: [] };
const gate = deferred();
const first = 'finder-mark 之后再一次 FINDER-MARK';
const second = '请读取工具测试文件';
const attachment = 'finder-attachment.txt';
const toolFile = 'tool-text.txt';
const toolMark = 'only-tool-mark';
const completeText = '\n\n`finder-mark`\n\n```txt\nFINDER-MARK\n```\n\n测试完毕';
const server = await fixture((body) => {
  const prompt = lastUser(body);
  if (prompt.includes(first))
    return {
      prefix: 'finder-**mark** 和 [finder-mark](https://example.com/hidden-url-6281)',
      hold: gate.promise,
      content: completeText,
    };
  assert.ok(prompt.includes(second));
  if (body.messages.at(-1).role !== 'tool') return tool('read', { path: toolFile }, 'read_finder_fixture');
  return '已读取文件。';
});
const client = await isolatedApp(server, executable);
let app, page;
const button = (label) => page.getByRole('button', { name: label, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const search = () => page.getByRole('textbox', { name: '搜索当前会话', exact: true });
const count = () => page.locator('.pi-finder-count');
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const readView = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const row = (id) => page.locator(`[data-session-id="${id}"]`);
const view = () => page.locator('.pi-ordinary-chat .pi-chat-scroll');
const waitCount = (value) =>
  eventually(async () => (await count().textContent()) === value, `查找计数应为 ${value}`);
async function openSearch() {
  await page.keyboard.press('Meta+KeyF');
  await search().waitFor();
  assert.equal(await search().evaluate((node) => document.activeElement === node), true);
}
async function query(text, expected) {
  await search().fill(text);
  await waitCount(expected);
}
async function current() {
  return page.evaluate(() => {
    const active = CSS.highlights.get('pi-finder-current');
    if (!active || active.size !== 1) return null;
    const [range] = active;
    const scroll = document.querySelector('.pi-ordinary-chat .pi-chat-scroll');
    const rect = range.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    return {
      text: range.toString(),
      owner: range.startContainer.parentElement.closest('[data-message-id],.is-streaming')?.className,
      tag: range.startContainer.parentElement.tagName,
      visible: rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom,
      start: range.startOffset,
    };
  });
}
async function checkHighlight(expectedText, expectedRole) {
  await eventually(async () => {
    const active = await current();
    return active?.text === expectedText && active?.owner?.includes(expectedRole) && active.visible;
  }, `没有定位到可见的 ${expectedRole} 内容 ${expectedText}`);
}
async function step(name, perform) {
  const item = { name, result: 'RUNNING' };
  proof.steps.push(item);
  try {
    await perform();
    item.result = 'PASS';
  } catch (error) {
    item.result = 'FAIL';
    item.error = String(error?.stack ?? error);
    throw error;
  }
}
async function screenshot(label) {
  await page.screenshot({ path: join(output, `${label}.png`), animations: 'disabled' });
  proof.screenshots.push(`${label}.png`);
}
async function createChat() {
  const ids = new Set((await snapshot()).sessions.map((item) => item.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => !ids.has(item.id) && item.kind === 'chat'),
    '创建独立会话失败',
  );
  await row(session.id).locator('button[aria-current="true"]').waitFor();
  return session;
}

try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await input().waitFor();
  const session = await createChat();
  const local = relative(client.root, session.workspace);
  assert.ok(local && !isAbsolute(local) && local !== '..' && !local.startsWith('../'));
  writeFileSync(join(session.workspace, attachment), 'attachment-body-hidden-6281');
  writeFileSync(join(session.workspace, toolFile), `${toolMark}\n${toolMark}\n`);

  await step('逐次命中、Markdown、流式更新、键盘导航', async () => {
    await input().fill('@finder-attachment');
    await page.getByRole('option', { name: attachment, exact: true }).click();
    await input().fill(first);
    await input().press('Enter');
    await view().getByText('finder-mark', { exact: true }).last().waitFor();
    await openSearch();
    await query('finder-mark', '1 / 4');
    await checkHighlight('finder-mark', 'pi-message-user');
    await search().dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    await search().dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true });
    assert.equal(await count().textContent(), '1 / 4');
    await search().press('Enter');
    await waitCount('2 / 4');
    await checkHighlight('FINDER-MARK', 'pi-message-user');
    await search().press('Enter');
    await waitCount('3 / 4');
    await checkHighlight('finder-mark', 'pi-message-assistant');
    gate.resolve();
    await view().getByText('测试完毕', { exact: true }).waitFor();
    await waitCount('3 / 6');
    await checkHighlight('finder-mark', 'pi-message-assistant');
    await search().press('Enter');
    await waitCount('4 / 6');
    await checkHighlight('finder-mark', 'pi-message-assistant');
    assert.equal((await current()).tag, 'A');
    await button('下一个结果').click();
    await waitCount('5 / 6');
    await checkHighlight('finder-mark', 'pi-message-assistant');
    assert.equal((await current()).tag, 'CODE');
    await search().press('Enter');
    await waitCount('6 / 6');
    await checkHighlight('FINDER-MARK', 'pi-message-assistant');
    await search().press('Enter');
    await waitCount('1 / 6');
    await search().press('Shift+Enter');
    await waitCount('6 / 6');
    await search().press('Shift+Enter');
    await waitCount('5 / 6');
    await screenshot('01-exact-range');
    assert.equal(await search().evaluate((element) => document.activeElement === element), true);
  });
  await step('附件名、非正文排除、清空、Esc 和关闭', async () => {
    await query('finder-attachment', '1 / 1');
    await checkHighlight('finder-attachment', 'pi-message-user');
    await query('attachment-body-hidden-6281', '0 / 0');
    await query('hidden-url-6281', '0 / 0');
    await query('复制', '0 / 0');
    await button('清空查找').click();
    await waitCount('');
    assert.equal(await search().inputValue(), '');
    await query('finder-mark', '1 / 6');
    const position = await view().evaluate(outer => outer.scrollTop);
    await search().press('Escape');
    await search().waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => CSS.highlights.has('pi-finder-current')), false);
    assert.ok(await view().evaluate((outer, before) =>
      Math.abs(outer.scrollTop - Math.min(before, outer.scrollHeight - outer.clientHeight)) <= 2,
      position), '收起查找后应保留阅读位置');
    await button('在会话内查找').click();
    await search().waitFor();
    await query('finder-mark', '1 / 6');
    await input().focus();
    await page.keyboard.press('Escape');
    await search().waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => CSS.highlights.has('pi-finder-current')), false);
    await openSearch();
    await query('finder-mark', '1 / 6');
    await button('关闭查找').click();
    await search().waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => CSS.highlights.has('pi-finder-current')), false);
  });
  await step('快速关闭和重开查找时保持焦点，不改写消息草稿', async () => {
    const draft = '这条消息还未发出';
    await input().fill(draft);
    await openSearch();
    for (let n = 0; n < 4; n++) {
      await page.keyboard.press('Escape');
      await search().waitFor({ state: 'detached' });
      assert.ok(await input().evaluate((el) => document.activeElement === el));
      await openSearch();
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      );
      await page.keyboard.type('finder-mark');
      assert.equal(await search().inputValue(), 'finder-mark');
      assert.equal(await input().inputValue(), draft);
      await waitCount('1 / 6');
    }
    await screenshot('04-reopen-focus');
    await page.keyboard.press('Escape');
    await search().waitFor({ state: 'detached' });
    await input().fill('');
  });
  await step('折叠工具内容逐次查找、保持工具输入不变', async () => {
    await input().fill(second);
    await input().press('Enter');
    await view().getByText('已读取文件。', { exact: true }).waitFor();
    await eventually(async () => (await readView(session.id)).session.status === 'idle', '工具会话未就绪');
    const trace = view().locator('.pi-tool-trace-collapse').last();
    const card = trace.locator('.pi-tool-card');
    const inputs = JSON.stringify(server.requests.map(({ body }) => body));
    assert.equal(await trace.evaluate((node) => node.open), false);
    await openSearch();
    await query(toolMark, '1 / 2');
    await checkHighlight(toolMark, 'pi-tool-card');
    assert.equal(await trace.evaluate((node) => node.open), true);
    assert.equal(await card.locator(':scope > details').evaluate((node) => node.open), true);
    await search().press('Enter');
    await waitCount('2 / 2');
    await checkHighlight(toolMark, 'pi-tool-card');
    assert.equal(JSON.stringify(server.requests.map(({ body }) => body)), inputs);
    await screenshot('02-tool-match');
  });
  await step('按提问、回复、标记轮次过滤并通过上下文直接定位', async () => {
    await search().press('Escape');
    const draft = '筛选时保留的草稿';
    await input().fill(draft);
    const tick = button('跳转到第 1 条对话');
    await tick.hover();
    await page.locator('.pi-turn-preview').getByRole('button', { name: '标记本轮' }).click();
    assert.equal(await tick.getAttribute('data-marked'), 'true');
    await openSearch();
    await query('finder-mark', '1 / 6');
    const filter = page.getByRole('combobox', { name: '会话内容筛选' });
    await filter.selectOption('user');
    await waitCount('1 / 2');
    await search().press('Shift+Enter');
    await waitCount('2 / 2');
    await checkHighlight('FINDER-MARK', 'pi-message-user');
    await filter.selectOption('assistant');
    await waitCount('1 / 4');
    await checkHighlight('finder-mark', 'pi-message-assistant');
    await button('会话匹配列表').click();
    const entries = page.locator('.pi-chat-match-list button');
    assert.equal(await entries.count(), 4);
    assert.match(await entries.first().innerText(), /第 1 轮 · 回复/);
    await screenshot('05-filtered-context');
    await entries.last().click();
    await waitCount('4 / 4');
    await checkHighlight('FINDER-MARK', 'pi-message-assistant');
    await filter.selectOption('marked');
    await waitCount('1 / 6');
    await query(toolMark, '0 / 0');
    await button('清空查找').click();
    await waitCount('1 / 1');
    await button('会话匹配列表').click();
    assert.match(await entries.first().innerText(), /第 1 轮 · 提问/);
    await screenshot('06-bookmarked-turns');
    await entries.first().click();
    assert.equal(await input().inputValue(), draft);
    await search().press('Escape');
    await search().waitFor({ state: 'detached' });
    await input().fill('');
    await openSearch();
    await query(toolMark, '1 / 2');
  });
  await step('切换会话清理查找和高亮', async () => {
    await createChat();
    await search().waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => CSS.highlights.has('pi-finder-current')), false);
    await row(session.id).locator('button').first().click();
    await row(session.id).locator('button[aria-current="true"]').waitFor();
    assert.equal(await search().count(), 0);
  });
  await step('窄幅深色布局为正文保留空间', async () => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(660, 560));
    await page.waitForFunction(() => innerWidth <= 665);
    await openSearch();
    await query('finder-mark', '1 / 6');
    const bar = page.getByRole('search', { name: '会话内查找', exact: true });
    const [barBox, scrollBox] = await Promise.all([bar.boundingBox(), view().boundingBox()]);
    assert.ok(barBox && scrollBox);
    assert.ok(barBox.y + barBox.height <= scrollBox.y + 1, '查找栏不能覆盖正文');
    assert.ok(barBox.x + barBox.width <= 660 && barBox.width <= scrollBox.width);
    await button('下一个结果').click();
    await waitCount('2 / 6');
    await screenshot('03-narrow-dark');
    await page.getByRole('combobox', { name: '会话内容筛选' }).selectOption('assistant');
    await waitCount('1 / 4');
    await button('会话匹配列表').click();
    const list = page.locator('.pi-chat-match-list');
    assert.equal(await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
    const [expandedBar, narrowedChat] = await Promise.all([bar.boundingBox(), view().boundingBox()]);
    assert.ok(expandedBar && narrowedChat && expandedBar.y + expandedBar.height <= narrowedChat.y + 1);
    await screenshot('07-filter-narrow-dark');
  });
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error?.stack ?? error));
  if (page) await screenshot('failure').catch(() => {});
  throw error;
} finally {
  gate.resolve();
  writeFileSync(join(output, 'proof.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
