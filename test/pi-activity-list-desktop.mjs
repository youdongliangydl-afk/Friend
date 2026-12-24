// Isolated real Electron acceptance for the workbench activity list and filters.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'activity-list');
mkdirSync(output, { recursive: true });
const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, checks: {}, screenshots: [], errors: [] };
const mark = (name) => {
  proof.checks[name] = true;
};

const prompt = 'ACTIVITY-LIST 写入记录，成功读取，再读取缺失文件并汇报。';
const file = 'activity-note.txt';
const missing = 'missing-note.md';
const value = 'ACTIVITY_NOTE_5197';
const finalAnswer = '活动列表核查完成：写入一次，读取成功一次，缺失文件读取失败一次。';

// Only the declared tool sequence is served. The write waits for real approval;
// the following read returns the real file, then a read of a missing path fails.
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  assert.equal(lastUser(body), prompt, '只应收到本测试的消息');
  if (!receipt) return tool('write', { path: file, content: value }, 'activity_write');
  if (receipt === 'activity_write') {
    assert.match(toolText(body).at(-1), /applied/, '模型须收到写入成功回执');
    return tool('read', { path: file }, 'activity_read');
  }
  if (receipt === 'activity_read') {
    assert.match(toolText(body).at(-1), new RegExp(value), '模型须读到真实写入内容');
    return tool('read', { path: missing }, 'activity_missing');
  }
  assert.equal(receipt, 'activity_missing');
  assert.match(
    toolText(body).at(-1),
    /missing-note|ENOENT|no such file|找不到|不存在/i,
    '模型须收到读错路径的失败回执',
  );
  return finalAnswer;
});

const client = await isolatedApp(server, executable);
let app;
let page;
const pageErrors = [];
const searchInput = () => activityPanel().locator('input[aria-label="搜索执行记录"]');
const filterNames = ['全部', '进行中', '失败', '文件变更'];
const filter = (name) => activityPanel().locator(`button[aria-label="${name}"]`);
const pressed = (name) => filter(name).getAttribute('aria-pressed');
const cards = () => activityPanel().locator('.pwb-card[id^="pwb-message-"]:visible');
const cardIds = () =>
  cards().evaluateAll((nodes) => nodes.map((node) => node.id.replace(/^pwb-message-/, '')));
const cardContent = (card) =>
  card.evaluate((node) => {
    const titles = Array.from(node.querySelectorAll('[title]'))
      .map((item) => item.getAttribute('title') ?? '')
      .join(' ');
    return [node.innerText, node.textContent ?? '', titles, node.getAttribute('title') ?? ''].join(' ');
  });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const chatInput = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const shot = async (label) => {
  const name = label + '.png';
  await page.screenshot({ path: join(output, name), animations: 'disabled' });
  proof.screenshots.push(name);
};
const anyWorkbench = () => page.locator('.pi-workbench:visible');
const activityPanel = () =>
  page
    .locator('.pi-workbench:visible')
    .filter({ has: page.locator('input[aria-label="搜索执行记录"]') })
    .first();
const hasSearch = async () =>
  await page
    .locator('input[aria-label="搜索执行记录"]')
    .isVisible()
    .catch(() => false);
const openActivity = async () => {
  if (!(await hasSearch())) {
    if (!(await anyWorkbench().count())) {
      await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).click();
      await eventually(async () => (await anyWorkbench().count()) > 0, '工作台未打开');
    }
    if (!(await hasSearch())) {
      await eventually(
        async () =>
          (await hasSearch()) ||
          (await anyWorkbench().getByRole('button', { name: '工具与终端输出', exact: true }).count()) > 0 ||
          (await anyWorkbench().getByRole('button', { name: '返回概览', exact: true }).count()) > 0,
        '工作台未显示概览或执行记录',
      );
    }
    if (!(await hasSearch())) {
      const back = anyWorkbench().getByRole('button', { name: '返回概览', exact: true }).first();
      if (await back.isVisible().catch(() => false)) {
        await back.click();
        await eventually(
          async () =>
            (await anyWorkbench().getByRole('button', { name: '工具与终端输出', exact: true }).count()) > 0,
          '未返回概览',
        );
      }
      const entry = anyWorkbench().getByRole('button', { name: '工具与终端输出', exact: true }).first();
      await entry.waitFor();
      await entry.click();
    }
  }
  await page.locator('input[aria-label="搜索执行记录"]').waitFor();
  await activityPanel().waitFor();
  return activityPanel();
};
const closeWorkbench = async () => {
  const titleClose = page.locator('.pi-titlebar').getByRole('button', { name: '关闭工作台', exact: true });
  const close = (await titleClose.isVisible().catch(() => false))
    ? titleClose
    : page.getByRole('button', { name: '关闭工作台', exact: true }).first();
  if (await close.isVisible().catch(() => false)) {
    await close.click();
  } else {
    const toggle = page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true });
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
  await eventually(async () => !(await hasSearch()), '工作台未关闭');
};
const assertOnlyPressed = async (name) => {
  for (const other of filterNames) {
    const expected = other === name ? 'true' : 'false';
    await eventually(async () => (await pressed(other)) === expected, `筛选按钮 aria-pressed 错误：${other}`);
  }
};
const chooseFilter = async (name) => {
  await filter(name).click();
  await assertOnlyPressed(name);
};
const resize = async (width, height) => {
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
    [width, height],
  );
  await page.waitForFunction(
    ([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1,
    [width, height],
  );
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
};

try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
    proof.errors.push('pageerror: ' + error.message);
  });
  await chatInput().waitFor();
  await resize(1360, 850);
  const initial = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  assert.ok(initial, '应存在普通会话');
  const idle = () =>
    eventually(
      async () => (await snapshot()).sessions.find((session) => session.id === initial.id)?.status === 'idle',
      '会话未完成',
    );
  const approval = page.locator('.pi-pending-card').filter({ hasText: file });

  await chatInput().fill(prompt);
  await chatInput().press('Enter');
  await approval.waitFor();
  mark('approval-pending');

  // A pending write is the running tool demonstrated before approval.
  await openActivity();
  for (const name of filterNames) {
    assert.equal(await filter(name).count(), 1, '缺少 aria-label 精确的筛选按钮 ' + name);
  }
  await chooseFilter('全部');
  await chooseFilter('进行中');
  await eventually(async () => (await cards().count()) === 1, '批准前进行中筛选应只有等待中的写入');
  const waitingCard = cards().first();
  const waitingText = await waitingCard.innerText();
  assert.match(waitingText, /等待/, '批准前进行中卡片应显示等待');
  assert.match(waitingText, /写入/, '等待卡片应为写入工具');
  assert.equal(await filter('进行中').getAttribute('aria-pressed'), 'true');
  mark('running-filter-contains-waiting-before-approval');
  await shot('01-running-waiting');

  await closeWorkbench();
  await approval.getByRole('button', { name: '批准本次', exact: true }).click();
  await server.waitFor(
    (body) => body.messages.at(-1).tool_call_id === 'activity_missing',
    '模型未收到失败回执',
  );
  await page.getByText(finalAnswer).first().waitFor();
  await idle();
  mark('write-read-failed-read-completed');

  const view = await page.evaluate((id) => window.friendPi.view(id), initial.id);
  const tools = view.messages.filter((message) => message.role === 'tool');
  assert.equal(tools.length, 3, '应恰好有三个工具消息');
  const writeMessage = tools.find((message) => message.tool === 'write');
  assert.ok(writeMessage, '缺少写入工具消息');
  assert.equal(writeMessage.file, file, '写入目标文件名');
  const reads = tools.filter((message) => message.tool === 'read');
  assert.equal(reads.length, 2, '应有两次读取');
  const okRead = reads.find((message) => String(message.text ?? '').includes(value));
  assert.ok(okRead, '应有一次成功读取真实内容');
  const badRead = reads.find((message) => message !== okRead);
  assert.ok(badRead, '应有读错路径');
  assert.match(
    [badRead.file, badRead.targetPath, badRead.text].filter(Boolean).join(' '),
    /missing-note\.md/,
    '失败读取的真实目标应为 missing-note.md',
  );
  mark('real-targets-and-results');

  await openActivity();
  await chooseFilter('全部');
  await eventually(async () => (await cards().count()) === 3, '全部筛选应显示三条工具');
  const allIds = (await cardIds()).sort();
  assert.deepEqual(allIds, [writeMessage.id, okRead.id, badRead.id].sort(), '活动列表卡片应对应三个工具消息');
  mark('all-tools-listed');
  await shot('02-all-tools');

  await chooseFilter('失败');
  await eventually(async () => (await cards().count()) === 1, '失败筛选应恰有一条');
  assert.equal((await cardIds())[0], badRead.id, '失败筛选只应是读错路径的工具');
  const failedContent = await cardContent(cards().first());
  assert.match(failedContent, /missing-note\.md/, '失败卡片应展示读错路径目标');
  assert.match(failedContent, /失败/, '失败卡片应展示失败状态');
  mark('failed-filter-matches-only-missing-note');
  await shot('03-failed-filter');

  await chooseFilter('文件变更');
  await eventually(async () => (await cards().count()) === 1, '文件变更筛选应只含一次写入');
  assert.equal((await cardIds())[0], writeMessage.id, '文件变更应只包含写入工具');
  assert.match(await cardContent(cards().first()), /写入/, '文件变更卡片应是写入工具');
  mark('file-changes-only-one-write');
  await shot('04-file-changes');

  await chooseFilter('全部');
  const search = searchInput();
  await search.fill('missing-note');
  await eventually(async () => (await cards().count()) === 1, '输入 missing-note 应按真实目标命中一条');
  assert.equal((await cardIds())[0], badRead.id, '搜索命中读错路径工具');
  assert.match(await cardContent(cards().first()), /missing-note\.md/);
  mark('search-matches-real-target');
  await shot('05-search-target');

  // 文件变更 only contains the write; intersecting with the missing-note search is empty.
  await chooseFilter('文件变更');
  await search.fill('missing-note');
  await eventually(async () => (await cards().count()) === 0, '条件交集应为空');
  mark('combined-filter-empty');
  await shot('06-empty-intersection');

  const pressEscape = async () => {
    await search.focus();
    await page.keyboard.press('Escape');
  };
  await pressEscape();
  const afterOne = await eventually(async () => {
    const query = await search.inputValue();
    const fileChanges = await pressed('文件变更');
    const all = await pressed('全部');
    if (query === 'missing-note' && fileChanges === 'true') return false;
    return { query, fileChanges, all };
  }, '第一次 Escape 未清除任一条件');
  const searchCleared = afterOne.query === '';
  const filterCleared = afterOne.fileChanges === 'false';
  assert.ok(searchCleared || filterCleared, '第一次 Escape 应清除搜索或筛选之一');
  assert.ok(!(searchCleared && filterCleared), '两个条件应分两步清除，第一次不能全清');
  assert.ok(
    searchCleared ? afterOne.fileChanges === 'true' : afterOne.query === 'missing-note',
    '第一次 Escape 应只清除一项条件',
  );
  assert.equal(afterOne.all, searchCleared ? 'false' : 'true', '第一次 Escape 后全部筛选状态应一致');
  await eventually(async () => (await cards().count()) === 1, '清除一项条件后应恢复一条匹配');
  await pressEscape();
  await eventually(
    async () =>
      (await search.inputValue()) === '' &&
      (await pressed('全部')) === 'true' &&
      (await pressed('文件变更')) === 'false',
    '第二次 Escape 未清除全部条件',
  );
  await assertOnlyPressed('全部');
  await eventually(async () => (await cards().count()) === 3, '两步清除后应显示全部工具');
  mark('escape-clears-two-steps');

  const failedCard = activityPanel().locator(`.pwb-card[id="pwb-message-${badRead.id}"]`);
  await failedCard.waitFor();
  await failedCard.getByRole('button', { name: '定位会话', exact: true }).click();
  await eventually(
    async () =>
      await page.evaluate((id) => {
        const target = document.getElementById('msg-' + id);
        if (!target) return false;
        const rect = target.getBoundingClientRect();
        return (
          target.classList.contains('pi-message-highlight') &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < innerHeight
        );
      }, badRead.id),
    '定位会话未跳回对应工具',
  );
  mark('locate-jumps-to-corresponding-tool');
  await shot('07-located-tool');

  // Locating a successful read must clear the inline failures-only filter and highlight its tool card.
  const failOnlyButton = page.locator('.pi-execution-trace button[aria-label="仅看失败"]').first();
  await failOnlyButton.waitFor();
  await failOnlyButton.click();
  await eventually(
    async () => (await failOnlyButton.getAttribute('aria-pressed')) === 'true',
    '仅看失败未选中',
  );
  const okCard = page.locator(`.pi-tool-card[data-message-id="${okRead.id}"]`);
  await eventually(async () => okCard.evaluate((node) => node.hidden), '仅看失败应隐藏成功 read 工具卡片');
  mark('inline-failures-only-hides-success');

  await openActivity();
  await chooseFilter('全部');
  const okCardInList = activityPanel().locator(`.pwb-card[id="pwb-message-${okRead.id}"]`);
  await okCardInList.waitFor();
  await okCardInList.getByRole('button', { name: '定位会话', exact: true }).click();
  await eventually(
    async () =>
      await page.evaluate((id) => {
        const button = document.querySelector('.pi-execution-trace button[aria-label="仅看失败"]');
        const target = document.getElementById('msg-' + id);
        if (!button || button.getAttribute('aria-pressed') !== 'false' || !target) return false;
        const rect = target.getBoundingClientRect();
        return (
          target.classList.contains('pi-message-highlight') &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < innerHeight
        );
      }, okRead.id),
    '定位成功工具未清除仅看失败或未高亮目标卡片',
  );
  mark('locate-success-clears-failures-only');
  await shot('30-located-success');

  await openActivity();
  await chooseFilter('全部');
  await page.emulateMedia({ colorScheme: 'dark' });
  await eventually(
    async () =>
      /dark/.test(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)),
    '深色主题 CSS 未生效',
  );
  await resize(800, 650);
  await eventually(async () => {
    const rect = await activityPanel().evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { top: box.top, left: box.left, right: box.right, bottom: box.bottom };
    });
    const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    return (
      rect.top >= -1 && rect.left >= -1 && rect.right <= size.width + 1 && rect.bottom <= size.height + 1
    );
  }, '窄窗工作台越界');
  assert.ok(await searchInput().isVisible(), '窄窗搜索框不可见');
  await eventually(async () => (await cards().count()) === 3, '窄窗活动列表不完整');
  mark('dark-narrow-fits');
  await shot('08-dark-narrow');

  assert.deepEqual(pageErrors, [], '渲染进程未捕获异常');
  assert.deepEqual(server.errors, [], '回环模型错误');
  assert.deepEqual(server.blocked, [], '隔离测试未预期网络访问');
  assert.deepEqual(proof.errors, [], '测试错误列表应为空');
  mark('no-errors');
  proof.passed = true;
  console.log(
    'PASS 工作台活动列表：批准前进行中等待、失败恰为读错路径、真实目标搜索、条件交集与 Escape 两步清除、文件变更仅一次写入、定位会话、深色窄窗',
  );
} catch (error) {
  proof.errors.push(String(error?.stack ?? error));
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const message of server.errors ?? []) {
    const entry = 'fixture: ' + message;
    if (!proof.errors.includes(entry)) proof.errors.push(entry);
    proof.passed = false;
  }
  if (!proof.passed && page) await shot('failure').catch(() => {});
  try {
    writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  } finally {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  }
}
