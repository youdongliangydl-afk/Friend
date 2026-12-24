// Isolated Electron acceptance with controlled replies and no use of the user's clipboard.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, toolNames } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const buildDir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(buildDir, 'build-info.json')));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'reactions');
mkdirSync(output, { recursive: true });
const proof = { sourceSha256, passed: false, errors: [], checks: [], screenshots: [] };
const ordinaryReply = '联调结果：**书目已复核**，请确认进度。';
const bunnyReply = '资料已经核对完成，可以安排下一步。';
const server = await fixture((body) =>
  toolNames(body).includes('task_create') ? bunnyReply : ordinaryReply,
);
const client = await isolatedApp(server, exe);
let page, app;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const message = (id) =>
  page.locator(`[data-message-id="${id}"]`).filter({ has: page.locator('.pi-message-body') });
const picker = () => page.locator('.pi-reaction-picker:popover-open');
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
const idle = (id) => eventually(async () => (await view(id)).session.status === 'idle', '未恢复空闲');
const reactions = async (sessionId, messageId, expected) => {
  await eventually(
    async () => {
      const stored = (await view(sessionId)).reactions?.[messageId] ?? [];
      return JSON.stringify([...stored].sort()) === JSON.stringify([...expected].sort());
    },
    '消息表情存储未更新 ' + expected.join(' '),
  );
};
async function open() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await page.evaluate(() => {
    let text = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          text = value;
        },
        readText: async () => text,
      },
    });
  });
}
async function send(id, text) {
  await input().fill(text);
  await input().press('Enter');
  const reply = await eventually(
    async () => (await view(id)).messages.findLast((m) => m.role === 'assistant' && m.text && !m.error),
    '未收到完整回答',
  );
  await idle(id);
  await message(reply.id).waitFor();
  return reply;
}
async function selectOrdinary(id) {
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  const row = page.locator(`[data-session-id="${id}"]`);
  await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
}
async function selectAssistant() {
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  return eventually(async () => (await snapshot()).assistantId, '助理未创建');
}
async function openPicker(id) {
  await message(id).hover();
  await button('添加表情', message(id)).click();
  await picker().waitFor();
}
async function choose(name) {
  await button(name, picker()).click();
  await picker().waitFor({ state: 'hidden' });
}
const waitPressed = (id, name, value) =>
  eventually(
    async () => (await button(name, message(id)).getAttribute('aria-pressed')) === String(value),
    `${name} 状态未更新`,
  );
try {
  await open();
  await act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1150, 800));
  const ordinary = (await snapshot()).sessions.find(({ kind }) => kind === 'chat').id;
  const answer = await send(ordinary, '请核对书目联调进度。');
  const ordinaryCount = server.requests.length;
  await message(answer.id).hover();
  assert.equal(await button('添加表情', message(answer.id)).count(), 0);
  await button('点赞', message(answer.id)).click();
  await reactions(ordinary, answer.id, ['👍']);
  await waitPressed(answer.id, '点赞', true);
  await waitPressed(answer.id, '点踩', false);
  await button('点踩', message(answer.id)).click();
  await reactions(ordinary, answer.id, ['👎']);
  await waitPressed(answer.id, '点赞', false);
  await waitPressed(answer.id, '点踩', true);
  await shot('01-ordinary-dislike');
  await button('点踩', message(answer.id)).click();
  await reactions(ordinary, answer.id, []);
  await waitPressed(answer.id, '点踩', false);
  await button('点赞', message(answer.id)).click();
  await reactions(ordinary, answer.id, ['👍']);
  assert.equal(server.requests.length, ordinaryCount);
  await button('复制', message(answer.id)).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ordinaryReply);
  await input().fill('保留普通会话草稿');
  await button('引用', message(answer.id)).click();
  await page.locator('.pi-quote-preview').waitFor();
  await button('移除引用').click();
  assert.equal(await input().inputValue(), '保留普通会话草稿');
  await input().focus();
  await page.keyboard.press('Meta+f');
  const finder = page.locator('.pi-conversation-finder-bar input');
  await finder.fill('书目');
  await eventually(
    async () => (await page.locator('.pi-finder-count').textContent()) === '1 / 2',
    '会话查找结果缺失',
  );
  await finder.press('Escape');
  assert.equal(await input().inputValue(), '保留普通会话草稿');
  proof.checks.push('普通会话点赞和点踩互斥、取消、复制、引用、查找和草稿保留，未增加普通模型请求');

  const assistant = await selectAssistant();
  const bunny = await send(assistant, '核对现有资料，不要创建任务。');
  const before = {
    requests: server.requests.length,
    titles: server.titles.length,
    suggestions: server.suggestions.length,
  };
  assert.equal(await button('点赞', message(bunny.id)).count(), 0);
  await openPicker(bunny.id);
  assert.equal(await picker().locator('.pi-emoji-choice').count(), 6);
  await shot('02-quick');
  await choose('完成 ✅');
  await reactions(assistant, bunny.id, ['✅']);
  await button('取消完成回应', message(bunny.id)).waitFor();
  await openPicker(bunny.id);
  await choose('红心 ❤️');
  await reactions(assistant, bunny.id, ['✅', '❤️']);
  await button('取消完成回应', message(bunny.id)).click();
  await reactions(assistant, bunny.id, ['❤️']);
  await eventually(
    async () => (await button('取消完成回应', message(bunny.id)).count()) === 0,
    '取消回应未渲染',
  );
  await openPicker(bunny.id);
  await button('更多表情', picker()).click();
  const search = () => picker().getByRole('searchbox', { name: '搜索表情', exact: true });
  await search().waitFor();
  await eventually(() => search().evaluate((el) => el === document.activeElement), '更多表情未聚焦搜索');
  await button('最近使用', picker()).click();
  assert.equal(await button('红心 ❤️', picker()).count(), 1);
  await button('动物与自然', picker()).click();
  await button('兔子 🐰', picker()).waitFor();
  await search().fill('火箭');
  assert.equal(await button('火箭 🚀', picker()).count(), 1);
  await search().press('ArrowDown');
  await eventually(
    () => button('火箭 🚀', picker()).evaluate((el) => el === document.activeElement),
    '搜索结果未获得键盘焦点',
  );
  await page.keyboard.press('Enter');
  await reactions(assistant, bunny.id, ['❤️', '🚀']);
  await button('取消火箭回应', message(bunny.id)).waitFor();
  await openPicker(bunny.id);
  await button('更多表情', picker()).click();
  await search().fill('不存在的表情名称');
  await picker().getByText('没有找到表情', { exact: true }).waitFor();
  await search().press('Escape');
  await picker().waitFor({ state: 'hidden' });
  assert.ok(await button('添加表情', message(bunny.id)).evaluate((el) => el === document.activeElement));
  await openPicker(bunny.id);
  await input().click();
  await picker().waitFor({ state: 'hidden' });
  await reactions(ordinary, answer.id, ['👍']);
  await shot('03-bunny-badges');
  proof.checks.push(
    'Bunny 快捷表情、多个独立回应、取消、分类、最近使用、中文检索、键盘选择与点外/Escape 关闭',
  );

  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await eventually(
    () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark'),
    '深色主题未应用',
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(670, 560));
  await page.waitForFunction(() => innerWidth <= 700);
  if (await button('关闭我的事项').isVisible()) await button('关闭我的事项').click();
  await openPicker(bunny.id);
  await button('更多表情', picker()).click();
  await search().waitFor();
  const fits = await picker().evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    return (
      bounds.left >= 0 &&
      bounds.top >= 0 &&
      bounds.right <= innerWidth + 1 &&
      bounds.bottom <= innerHeight + 1 &&
      el.scrollWidth <= el.clientWidth + 1
    );
  });
  assert.ok(fits, '窄窗口表情选择器溢出');
  await shot('04-bunny-narrow-dark');
  await search().press('Escape');
  await picker().waitFor({ state: 'hidden' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1150, 800));
  await selectOrdinary(ordinary);
  await waitPressed(answer.id, '点赞', true);
  assert.equal(await page.locator('.pi-reaction-badges:visible').count(), 0);
  await selectAssistant();
  await button('取消红心回应', message(bunny.id)).waitFor();
  await button('取消火箭回应', message(bunny.id)).waitFor();
  await client.closeWindow();
  await open();
  await selectOrdinary(ordinary);
  await waitPressed(answer.id, '点赞', true);
  await reactions(ordinary, answer.id, ['👍']);
  await selectAssistant();
  await reactions(assistant, bunny.id, ['❤️', '🚀']);
  await button('取消红心回应', message(bunny.id)).waitFor();
  await button('取消火箭回应', message(bunny.id)).click();
  await reactions(assistant, bunny.id, ['❤️']);
  assert.deepEqual(
    {
      requests: server.requests.length,
      titles: server.titles.length,
      suggestions: server.suggestions.length,
    },
    before,
  );
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('深色窄窗表情弹层完整，会话独立、冷启动恢复、回应与取消均未产生额外模型请求');
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
