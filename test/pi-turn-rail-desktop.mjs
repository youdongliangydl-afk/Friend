// Ordinary conversation rail acceptance against an isolated packaged or development Electron app.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (exe && !isAbsolute(exe)) throw Error('已打包 App 的可执行文件必须使用绝对路径');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'turn-rail');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, errors: [], checks: [], screenshots: [], evidence: {} };
const marksKey = 'friend.pi.turn-marks.v1';
const first = '第一轮：请核对阅读记录';
const firstHead = '第一轮答复：阅读记录已核对。';
const second = '第二轮：创建并修订报告';
const secondHead = '第二轮答复：两份文件已整理完成。';
const third = '第三轮：请继续整理材料';
const streaming = '第三轮流式文字正在返回。';
const thirdEnd = '第三轮最终文字。';
const secret = 'RAIL_FIXTURE_FILE_BODY_ONLY';
const report = 'rail-report.txt';
const notes = 'rail-notes.txt';
const denied = 'rail-denied.txt';
const long = (head) =>
  head +
  '\n\n' +
  Array.from({ length: 65 }, (_, i) => `核对记录 ${i + 1}：已检查日期、内容和对应条目。`).join('\n\n');
const gate = deferred();
const server = await fixture((body) => {
  const question = lastUser(body);
  const last = body.messages.at(-1);
  if (question === first) return long(firstHead);
  if (question === second) {
    if (last.role !== 'tool') return tool('read', { path: 'fixture.txt' }, 'rail-read');
    switch (last.tool_call_id) {
      case 'rail-read':
        return tool('write', { path: report, content: `${secret}\nvalue = 1\n` }, 'rail-write');
      case 'rail-write':
        return tool('edit', { path: report, oldText: 'value = 1', newText: 'value = 2' }, 'rail-edit');
      case 'rail-edit':
        return tool('write', { path: notes, content: '本轮报告说明\n' }, 'rail-note');
      case 'rail-note':
        return tool('write', { path: denied, content: '没有批准\n' }, 'rail-rejected');
      case 'rail-rejected':
        return long(secondHead);
    }
  }
  if (question === third) return { prefix: streaming, hold: gate.promise, content: '\n\n' + thirdEnd };
  if (question.startsWith('追加历史轮次 ')) return `${question} 已完成。`;
  throw new Error(`意外模型请求 ${question}`);
});
const client = await isolatedApp(server, exe);
let app, page;
const chat = () => page.locator('.pi-chat-area.pi-ordinary-chat:not(.pi-side-chat)');
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const scroll = () => chat().locator('.pi-chat-scroll');
const scrollTop = () => scroll().evaluate((element) => element.scrollTop);
const nav = () => chat().getByRole('navigation', { name: '跳转到问题', exact: true });
const tick = (number) => nav().getByRole('button', { name: `跳转到第 ${number} 条对话`, exact: true });
const card = () => chat().locator('.pi-turn-preview');
const mark = () => card().getByRole('button', { name: '标记本轮', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const cache = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '{}'), marksKey);
const marked = (number) => tick(number).getAttribute('data-marked');
const composerFocused = () => composer().evaluate((element) => document.activeElement === element);
const activeTick = () => page.evaluate(() => document.activeElement?.getAttribute('data-turn-id'));

async function open() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await composer().waitFor();
}
async function shot(name) {
  const file = name + '.png';
  await page.screenshot({ path: join(out, file), scale: 'css', animations: 'disabled' });
  result.screenshots.push(file);
}
async function send(text) {
  await composer().fill(text);
  await composer().press('Enter');
}
async function waitAnswer(id, answer) {
  await chat().locator('.pi-message-assistant').getByText(answer, { exact: true }).last().waitFor();
  await eventually(async () => (await view(id)).session.status === 'idle', '本轮回复未结束');
}
function approve(path, label = '批准本次') {
  return page
    .locator('[data-request-id]')
    .filter({ hasText: path })
    .getByRole('button', { name: label, exact: true })
    .click();
}
async function hover(number, question) {
  const target = tick(number);
  if ((await target.evaluate((element) => element.matches(':hover'))) && !(await card().isVisible()))
    await page.mouse.move(0, 0);
  await target.hover();
  await card().getByText(question, { exact: true }).waitFor();
  assert.equal(await card().getAttribute('data-turn-id'), await tick(number).getAttribute('data-turn-id'));
}
async function selectSession(id) {
  await page.locator(`[data-session-id="${id}"] > button[aria-current]`).click();
  await page.locator(`.pi-ordinary-chat[data-visible-session="${id}"]`).waitFor();
  await composer().waitFor();
}
async function withinShell() {
  const bounds = await card().evaluate((element) => {
    const cardRect = element.getBoundingClientRect();
    const shell = element.closest('.pi-scroll-shell').getBoundingClientRect();
    return {
      left: cardRect.left,
      top: cardRect.top,
      right: cardRect.right,
      bottom: cardRect.bottom,
      shellLeft: shell.left,
      shellTop: shell.top,
      shellRight: shell.right,
      shellBottom: shell.bottom,
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
    };
  });
  assert.ok(
    bounds.left >= bounds.shellLeft &&
      bounds.right <= bounds.shellRight + 1 &&
      bounds.top >= bounds.shellTop &&
      bounds.bottom <= bounds.shellBottom + 1 &&
      bounds.scrollWidth <= bounds.width + 1,
    JSON.stringify(bounds),
  );
  return bounds;
}

try {
  await open();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1200, 800));
  await page.emulateMedia({ colorScheme: 'light' });
  const original = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  assert.ok(original);
  // A fresh chat can have its own temporary folder separate from the launch cwd.
  assert.ok(original.workspace.startsWith(client.root + '/'));
  if (original.workspace !== client.workspace)
    writeFileSync(
      join(original.workspace, 'fixture.txt'),
      readFileSync(join(client.workspace, 'fixture.txt')),
      { flag: 'wx' },
    );

  await send(first);
  await waitAnswer(original.id, firstHead);
  const firstUser = (await view(original.id)).messages.find((message) => message.role === 'user');
  assert.ok(firstUser);
  await tick(1).waitFor();
  assert.equal(await nav().getByRole('button').count(), 1);
  const draft = '只保留这一条草稿，暂不发送';
  await composer().fill(draft);
  const initialScroll = await scrollTop();
  await hover(1, first);
  assert.equal(await card().locator('time').getAttribute('datetime'), new Date(firstUser.at).toISOString());
  assert.match(await card().locator('.pi-turn-preview-answer').innerText(), /第一轮答复/);
  assert.equal(await card().locator('.pi-turn-preview-files').count(), 0, '无编辑时不显示文件区');
  assert.equal(await composerFocused(), true);
  assert.equal(await scrollTop(), initialScroll);
  await withinShell();
  await shot('01-single-turn-preview');

  // Cross the gap into the floating card and wait longer than its dismissal grace period.
  const anchor = await tick(1).boundingBox();
  const panel = await card().boundingBox();
  const y = Math.max(panel.y + 4, Math.min(anchor.y + anchor.height / 2, panel.y + panel.height - 4));
  await page.mouse.move(panel.x + 8, y, { steps: 6 });
  await page.waitForTimeout(250);
  assert.ok(await card().isVisible());
  await mark().click();
  assert.equal(await mark().getAttribute('aria-pressed'), 'true');
  assert.equal(await marked(1), 'true');
  assert.equal(await composer().inputValue(), draft);
  assert.equal(await composerFocused(), true);
  assert.equal(await scrollTop(), initialScroll);
  await eventually(
    async () => JSON.stringify(await cache()) === JSON.stringify({ [original.id]: [firstUser.id] }),
    '标记缓存未绑定当前会话和消息 ID',
  );
  await shot('02-marked-hover');
  await composer().hover();
  await card().waitFor({ state: 'hidden' });

  // Hover Escape must dismiss without taking or changing composer focus.
  await hover(1, first);
  await page.keyboard.press('Escape');
  await card().waitFor({ state: 'hidden' });
  assert.equal(await composerFocused(), true);
  assert.equal(await composer().inputValue(), draft);
  await composer().hover();
  await tick(1).focus();
  await card().getByText(first, { exact: true }).waitFor();
  await page.keyboard.press('Tab');
  assert.ok(await mark().evaluate((element) => document.activeElement === element));
  await page.keyboard.press('Escape');
  await card().waitFor({ state: 'hidden' });
  assert.equal(await activeTick(), firstUser.id);
  assert.equal(await scrollTop(), initialScroll);
  result.checks.push('单轮可预览、真实时间、悬停穿越、键盘 Tab/Escape、草稿与滚动保持、纯 ID 标记');

  await send(second);
  await approve(report);
  await approve(report);
  await approve(notes);
  await approve(denied, '拒绝');
  await waitAnswer(original.id, secondHead);
  assert.equal(readFileSync(join(original.workspace, report), 'utf8'), `${secret}\nvalue = 2\n`);
  assert.equal(existsSync(join(original.workspace, denied)), false);
  const secondView = await view(original.id);
  const secondUser = secondView.messages.filter((message) => message.role === 'user')[1];
  assert.ok(
    secondView.messages.some((message) => message.role === 'tool' && message.text.includes('ALDER_6281')),
    'fixture 的原始读文件回执缺失',
  );
  await hover(2, second);
  await card().getByText('已编辑 2 个文件', { exact: true }).waitFor();
  await card().getByText(report, { exact: true }).waitFor();
  await card().getByText(notes, { exact: true }).waitFor();
  const secondPreview = await card().innerText();
  assert.match(secondPreview, /第二轮答复/);
  for (const forbidden of [firstHead, denied, secret, 'ALDER_6281', 'fixture.txt'])
    assert.ok(!secondPreview.includes(forbidden), forbidden);
  await mark().click();
  assert.equal(await marked(2), 'true');
  assert.equal(await mark().getAttribute('aria-pressed'), 'true');
  await shot('03-file-receipts');
  await mark().click();
  assert.equal(await marked(2), null);
  assert.deepEqual(await cache(), { [original.id]: [firstUser.id] });
  await tick(1).hover();
  await card().getByText(first, { exact: true }).waitFor();
  assert.ok(!(await card().innerText()).includes(secondHead));
  const latestScroll = await scrollTop();
  await tick(1).click();
  await card().waitFor({ state: 'hidden' });
  await eventually(
    async () => (await tick(1).getAttribute('aria-current')) === 'location',
    '单击未跳到第一轮',
  );
  assert.ok((await scrollTop()) < latestScroll - 100, '刻度点击没有定位到更早的问题');
  const beforeKeys = await scrollTop();
  await tick(1).focus();
  await page.keyboard.press('ArrowDown');
  await card().getByText(second, { exact: true }).waitFor();
  assert.equal(await activeTick(), secondUser.id);
  assert.equal(await scrollTop(), beforeKeys, '方向键浏览抢占对话滚动');
  await page.keyboard.press('Enter');
  await card().waitFor({ state: 'hidden' });
  await eventually(
    async () => (await tick(2).getAttribute('aria-current')) === 'location',
    '键盘跳转第二轮失败',
  );
  result.checks.push('跨轮摘要隔离、已应用文件去重、排除读取/失败/拒绝/内容泄露、标记取消和直接跳转');

  await send(third);
  await chat().locator('.is-streaming').getByText(streaming, { exact: true }).waitFor();
  await hover(3, third);
  await card().getByText('回复中', { exact: true }).waitFor();
  assert.match(await card().locator('.pi-turn-preview-answer').innerText(), /第三轮流式文字正在返回/);
  await shot('04-streaming');
  await tick(1).click();
  await hover(1, first);
  const readingScroll = await scrollTop();
  gate.resolve();
  await waitAnswer(original.id, thirdEnd);
  assert.ok(Math.abs((await scrollTop()) - readingScroll) < 10, '流式收尾抢占历史浏览滚动');
  assert.match(await card().locator('.pi-turn-preview-answer').innerText(), /第一轮答复/);
  assert.ok(!(await card().innerText()).includes(thirdEnd));
  result.checks.push('增量回复仅绑定当前轮次，旧轮预览及阅读位置在流式收尾时稳定');

  // The copied first user message has the same native message ID, but belongs to another session.
  await tick(1).click();
  const beforeFork = new Set((await snapshot()).sessions.map((session) => session.id));
  const firstMessage = chat().locator(`[data-message-id="${firstUser.id}"]`);
  await firstMessage.hover();
  await firstMessage.getByRole('button', { name: '分支', exact: true }).click();
  const branch = await eventually(
    async () => (await snapshot()).sessions.find((session) => !beforeFork.has(session.id)),
    '普通分支未创建',
  );
  await page.locator(`.pi-ordinary-chat[data-visible-session="${branch.id}"]`).waitFor();
  const branchUser = (await view(branch.id)).messages.find((message) => message.role === 'user');
  assert.equal(branchUser?.id, firstUser.id);
  await tick(1).waitFor();
  assert.equal(await marked(1), null);
  await hover(1, first);
  assert.equal(await mark().getAttribute('aria-pressed'), 'false');
  await mark().click();
  assert.deepEqual(await cache(), { [original.id]: [firstUser.id], [branch.id]: [branchUser.id] });
  await selectSession(original.id);
  assert.equal(await marked(1), 'true');
  await shot('05-branch-return');

  // A forgotten session has no ordinary deletion control. Seed an orphan ID and exercise the real snapshot refresh.
  await page.evaluate((key) => {
    const record = JSON.parse(localStorage.getItem(key));
    record['removed-session-fixture'] = ['removed-question-fixture'];
    localStorage.setItem(key, JSON.stringify(record));
  }, marksKey);
  await act({ type: 'update', id: original.id, patch: { title: '轮次预览验收会话' } });
  await eventually(async () => !('removed-session-fixture' in (await cache())), '不存在的会话标记未被清理');
  assert.deepEqual(await cache(), { [original.id]: [firstUser.id], [branch.id]: [branchUser.id] });
  await page.getByRole('button', { name: '当前会话操作', exact: true }).click();
  await page.locator('.pi-session-actions-menu').getByRole('button', { name: '归档', exact: true }).click();
  await chat().getByRole('button', { name: '恢复会话', exact: true }).waitFor();
  await hover(1, first);
  assert.equal(await marked(1), 'true');
  await card()
    .locator('.pi-turn-preview-mark.is-static')
    .filter({ hasText: /已标记$/ })
    .waitFor();
  assert.equal(await mark().count(), 0);
  assert.deepEqual(await cache(), { [original.id]: [firstUser.id], [branch.id]: [branchUser.id] });
  await shot('06-archived-mark');
  await chat().getByRole('button', { name: '恢复会话', exact: true }).click();
  await composer().waitFor();
  await hover(1, first);
  assert.equal(await mark().getAttribute('aria-pressed'), 'true');
  result.checks.push('同 ID 分支独立标记、归档保留且可读、恢复可修改、完整快照清理模拟孤立 ID');

  for (let number = 4; number <= 10; number++) {
    const question = `追加历史轮次 ${number}`;
    await send(question);
    await waitAnswer(original.id, `${question} 已完成。`);
  }
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(640, 520);
    window.webContents.setZoomFactor(1.25);
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await eventually(
    () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark'),
    '深色主题未生效',
  );
  const railSize = await nav().evaluate((element) => ({
    client: element.clientHeight,
    scroll: element.scrollHeight,
  }));
  assert.ok(railSize.scroll > railSize.client, '长历史未进入可滚动刻度区域');
  await tick(10).focus();
  await page.keyboard.press('Home');
  await card().getByText(first, { exact: true }).waitFor();
  assert.equal(await activeTick(), firstUser.id);
  assert.equal(await marked(1), 'true');
  result.evidence.narrowBounds = await withinShell();
  const viewBox = await card().evaluate((el) => ({
    x: innerWidth,
    y: innerHeight,
    clip: el.scrollHeight - el.clientHeight,
  }));
  assert.ok(
    result.evidence.narrowBounds.right <= viewBox.x &&
      result.evidence.narrowBounds.bottom <= viewBox.y &&
      viewBox.clip <= 1,
    JSON.stringify(viewBox),
  );
  // With non-unit zoom Playwright's CSS screenshot can crop the frame. Capture the native content surface.
  const png = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'),
  );
  writeFileSync(join(out, '07-long-history-dark-zoom.png'), Buffer.from(png, 'base64'));
  result.screenshots.push('07-long-history-dark-zoom.png');
  await page.keyboard.press('End');
  await card().getByText('追加历史轮次 10', { exact: true }).waitFor();
  await withinShell();
  await page.keyboard.press('Escape');
  await card().waitFor({ state: 'hidden' });
  result.checks.push('长历史刻度滚动与 Home/End、深色、窄窗及 125% 缩放边界');

  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.webContents.setZoomFactor(1);
    window.setContentSize(1200, 800);
  });
  await client.closeWindow();
  await open();
  await page.locator(`.pi-ordinary-chat[data-visible-session="${original.id}"]`).waitFor();
  await hover(1, first);
  assert.equal(await marked(1), 'true');
  assert.equal(await mark().getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await cache(), { [original.id]: [firstUser.id], [branch.id]: [branchUser.id] });
  await shot('08-cold-restart');
  result.evidence.sessions = { original: original.id, firstMessage: firstUser.id, branch: branch.id };
  result.checks.push('关闭并重新启动后会话 ID 和消息 ID 标记持久化');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS 普通会话轮次预览、标记、跳转、流式、分支、归档与冷启动');
} catch (error) {
  result.errors.push(String(error?.stack ?? error));
  throw error;
} finally {
  gate.resolve();
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
