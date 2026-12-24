// Real desktop delivery controls with isolated task sessions, versioned files and a stubbed Finder host.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  repo,
  tool,
  toolNames,
  lastUser,
  toolText,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')),
  'bunny-deliveries',
);
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, errors: [], screenshots: [], checks: [] };
const title = { A: '山茶简报 A', B: '山茶简报 B' };
const goal = { A: 'BUNNY_WORKER_A', B: 'BUNNY_WORKER_B' };
const filename = 'bunny-summary.md';
const extraFilename = '读书会完整议程与后续行动事项和验收资料.txt';
const extra = 'MAPLE_BUNNY_EXTRA <img src="https://example.invalid/bunny-thumbnail">';
const original = 'ALDER_BUNNY_OLD';
const replacement = 'ALDER_BUNNY_NEW';
const unrelated = 'BETULA_BUNNY_OTHER';
const created = {};
const finishB = deferred();
let modelCalls = 0;
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const server = await fixture((body, index) => {
  modelCalls++;
  const user = lastUser(body);
  const call = latestCall(body);
  if (toolNames(body).includes('task_create')) {
    if (user.includes('[Friend 任务事件]')) {
      const taskId = JSON.parse(
        user.slice(user.indexOf('[Friend 任务事件] ') + '[Friend 任务事件] '.length),
      )[0].taskId;
      const key = Object.keys(created).find((k) => created[k].taskId === taskId);
      if (call.startsWith('inspect_')) {
        const detail = receipt(body);
        if (detail.status !== 'review') return `${key} 工作中，稍后继续。`;
        return tool(
          'task_review',
          { taskId, runId: detail.runId, verdict: 'done', summary: `${key} 文件已核验` },
          `review_${index}`,
        );
      }
      if (call.startsWith('review_')) {
        assert.equal(receipt(body).status, 'done');
        return `汇报 ${key} ${receipt(body).runId} 核验完成。`;
      }
      return tool('task_inspect', { taskId }, `inspect_${index}`);
    }
    if (user.includes('BUNNY_DISPATCH_A') || user.includes('BUNNY_DISPATCH_B')) {
      const key = user.includes('BUNNY_DISPATCH_A') ? 'A' : 'B';
      if (call.startsWith('create_')) {
        created[key] = receipt(body);
        assert.equal(created[key].title, title[key]);
        return `已委派 ${title[key]}。`;
      }
      return tool(
        'task_create',
        { title: title[key], topic: '山茶资料', goal: goal[key] },
        `create_${key}_${index}`,
      );
    }
    if (user.includes('BUNNY_UPDATE_A')) {
      if (call.startsWith('continue_')) return '已安排 A 修订。';
      return tool(
        'task_continue',
        { taskId: created.A.taskId, text: 'BUNNY_REVISION_A' },
        `continue_${index}`,
      );
    }
    throw Error('意外助理请求 ' + user.slice(0, 200));
  }
  if (user.includes('BUNNY_REVISION_A')) {
    if (call.startsWith('edit_')) return 'A 修订完成 ' + replacement;
    return tool('edit', { path: filename, oldText: original, newText: replacement }, `edit_${index}`);
  }
  if (user.includes(goal.A)) {
    if (call.startsWith('write_A_extra_')) return 'A 初次交付 ' + original;
    if (call.startsWith('write_A_'))
      return tool('write', { path: extraFilename, content: extra }, `write_A_extra_${index}`);
    return tool('write', { path: filename, content: original }, `write_A_${index}`);
  }
  if (user.includes(goal.B)) {
    if (call.startsWith('write_'))
      return { prefix: 'B 仍在执行', content: 'B 已交付 ' + unrelated, hold: finishB.promise };
    return tool('write', { path: filename, content: unrelated }, `write_B_${index}`);
  }
  throw Error('意外普通任务请求 ' + user.slice(0, 200));
});
const client = await isolatedApp(server, executable);
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((value) => window.friendPi.view(value), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const panel = () => page.locator('section[aria-label="我的事项"]');
const row = (key) => panel().locator(`.pia-bunny-task[data-task-id="${created[key].taskId}"]`);
const reportFile = (task, file) =>
  page.locator(
    `.pia-report-file[data-task-id="${task.id}"][data-file-session-id="${file.sessionId}"][data-file-version="${file.version}"]`,
  );
const send = async (value) => {
  await input().fill(value);
  await input().press('Enter');
};
const waitTask = (key, predicate) =>
  eventually(
    async () => {
      const task = (await state()).tasks.find((item) => item.id === created[key]?.taskId);
      return task && predicate(task) && task;
    },
    `${key} 任务未达到预期状态`,
    30000,
  );
const waitIdle = (id) =>
  eventually(async () => (await view(id)).session.status === 'idle', '助理没有恢复空闲', 30000);
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
async function home() {
  await button('我的事项', panel()).click();
  const completed = panel().locator('details.pia-completed:not([open]):visible');
  while (await completed.count()) await completed.first().locator('summary').click();
}
async function reveal(card, name, path) {
  const count = (await app.evaluate(() => globalThis.bunnyReveals)).length;
  await button(name, card).click();
  await page.getByRole('menuitem', { name: '在文件夹中显示', exact: true }).click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.bunnyReveals))[count] === path,
    '未通过宿主绑定到交付文件',
  );
}
async function quote(card, name) {
  await button(name, card).click();
  await page.getByRole('menuitem', { name: '引用到对话框', exact: true }).click();
  await page.locator('.pi-task-reference').filter({ hasText: filename }).waitFor();
}
async function expectPreview(text, version) {
  const preview = panel()
    .locator('article.pia-version-content')
    .filter({ has: page.locator('.pia-file-text:visible').filter({ hasText: text }) });
  await preview.getByText(version, { exact: true }).waitFor();
}
async function expectOpenDeliveryRejected(sessionId, version, label) {
  const before = await app.evaluate(() => globalThis.bunnyOpens.length);
  const result = await page.evaluate(
    async ([id, value]) => {
      try {
        await window.friendPi.openDelivery(id, value);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: String(error?.message ?? error) };
      }
    },
    [sessionId, version],
  );
  assert.equal(result.ok, false, label);
  await page.waitForTimeout(250);
  assert.equal(
    await app.evaluate(() => globalThis.bunnyOpens.length),
    before,
    label + '：不得发起系统默认应用打开',
  );
}
async function checkCard(fileButton, extension, maxWidth = 0.97) {
  const card = fileButton.locator('..');
  const open = button('打开文件', card);
  await open.waitFor();
  assert.match(await fileButton.locator('small').innerText(), new RegExp('^' + extension + ' · v[0-9]+'));
  assert.ok(await fileButton.isEnabled());
  assert.ok(await open.isEnabled());
  const geometry = await card.evaluate((el) => {
    const parent = el.closest('.pia-report-links');
    const file = el.querySelector('.pia-report-file');
    const action = el.querySelector('.pia-report-open');
    const menu = el.querySelector('.pia-bunny-more');
    return {
      width: el.getBoundingClientRect().width,
      reportWidth: parent.getBoundingClientRect().width,
      bounds: [file, action, menu].map((element) => element.getBoundingClientRect().toJSON()),
      available: el.getBoundingClientRect().toJSON(),
      pseudo: getComputedStyle(file, '::after').content,
    };
  });
  assert.ok(geometry.width <= geometry.reportWidth * maxWidth + 1, '报告文件卡片宽度越界');
  assert.equal(geometry.pseudo, 'none', '打开文件必须是真实按钮');
  for (const b of geometry.bounds) {
    assert.ok(b.left >= geometry.available.left && b.right <= geometry.available.right + 1);
    assert.ok(b.top >= geometry.available.top && b.bottom <= geometry.available.bottom + 1);
  }
  return card;
}
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  const thumbnailRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('example.invalid/bunny-thumbnail')) thumbnailRequests.push(request.url());
  });
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.bunnyReveals = [];
    shell.showItemInFolder = (path) => globalThis.bunnyReveals.push(path);
    globalThis.bunnyOpens = [];
    shell.openPath = async (path) => {
      globalThis.bunnyOpens.push(path);
      return '';
    };
    globalThis.bunnyExternals = [];
    shell.openExternal = async (url) => {
      globalThis.bunnyExternals.push(url);
      return '';
    };
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 840);
  });
  await button('Doro助理').click();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  await send('BUNNY_DISPATCH_A 请生成两份资料。');
  const first = await waitTask('A', (task) => task.status === 'done' && task.files.length >= 2);
  await waitIdle(owner);
  const oldFile = first.files.find((file) => file.path === filename);
  const extraFile = first.files.find((file) => file.path === extraFilename);
  assert.ok(oldFile?.version && extraFile?.version);
  const oldButton = reportFile(first, oldFile);
  const extraButton = reportFile(first, extraFile);
  await oldButton.waitFor();
  const oldCard = await checkCard(oldButton, 'MD', 0.84);
  const extraCard = await checkCard(extraButton, 'TXT', 0.84);
  assert.equal(await oldCard.locator('.pia-report-open').count(), 1);
  assert.equal(await extraCard.locator('.pia-report-open').count(), 1);
  await extraButton.scrollIntoViewIfNeeded();
  await shot('01-multi-file-report');
  await button('打开文件', oldCard).click();
  await expectPreview(original, '最新交付 · 第 1 版');
  await button('打开文件', extraCard).click();
  await expectPreview(extra, '最新交付 · 第 1 版');
  proof.checks.push('多文件卡片为实际按钮，扩展名和原始文件内容正确');

  const validMenuName = `更多文件操作：${title.A} · ${filename} 第 1 版`;
  const validMenuTrigger = button(validMenuName, oldCard);
  await validMenuTrigger.scrollIntoViewIfNeeded();
  await validMenuTrigger.click();
  const validMenu = page.getByRole('menu', { name: validMenuName, exact: true });
  await validMenu.waitFor();
  assert.equal(await validMenu.evaluate((el) => el.matches('.pia-bunny-menu')), true);
  const defaultAppItem = validMenu.getByRole('menuitem', {
    name: '使用默认应用打开',
    exact: true,
  });
  await defaultAppItem.waitFor();
  assert.equal(await defaultAppItem.count(), 1);
  await shot('01b-default-app-menu');
  const opensBeforeDefault = (await app.evaluate(() => globalThis.bunnyOpens)).length;
  await defaultAppItem.click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.bunnyOpens)).at(-1) === join(first.workspace, filename),
    '助理汇报交付菜单未用系统默认应用打开工作目录中的精确文件',
  );
  assert.equal(
    (await app.evaluate(() => globalThis.bunnyOpens)).length,
    opensBeforeDefault + 1,
    '助理汇报交付菜单应仅发起一次系统默认应用打开',
  );
  await validMenu.waitFor({ state: 'hidden' });
  proof.checks.push('普通会话 Markdown 交付卡菜单通过系统默认应用打开原工作目录下的精确文件');

  await send('BUNNY_DISPATCH_B 请生成同名文件。');
  const second = await waitTask('B', (task) => task.status === 'running' && task.files.length > 0);
  finishB.resolve();
  const completedB = await waitTask('B', (task) => task.status === 'done');
  await waitIdle(owner);
  const bFile = completedB.files.find((file) => file.path === filename);
  assert.ok(bFile?.version && bFile.sessionId !== oldFile.sessionId);
  const bButton = reportFile(completedB, bFile);
  await bButton.waitFor();
  await bButton.click();
  await expectPreview(unrelated, '最新交付 · 第 1 版');
  await home();

  await send('BUNNY_UPDATE_A 修订 A 的原任务交付文件。');
  const updated = await waitTask(
    'A',
    (task) =>
      task.status === 'done' &&
      task.files.some((file) => file.path === filename && file.version !== oldFile.version),
  );
  await waitIdle(owner);
  const newFile = updated.files.filter((file) => file.path === filename).sort((a, b) => b.at - a.at)[0];
  const newButton = reportFile(updated, newFile);
  await newButton.waitFor();
  const newCard = await checkCard(newButton, 'MD');
  await button('打开文件', newCard).click();
  await expectPreview(replacement, '最新交付 · 第 2 版');
  await button('打开文件', oldCard).click();
  await expectPreview(original, '历史交付 · 第 1 版');
  await newButton.click();
  await expectPreview(replacement, '最新交付 · 第 2 版');

  await expectOpenDeliveryRejected(
    oldFile.sessionId,
    oldFile.version,
    '文件内容改变后旧版内容应拒绝默认应用打开',
  );
  const forgedVersion =
    typeof newFile.version === 'string' ? `${newFile.version}-forged` : newFile.version + 100000;
  await expectOpenDeliveryRejected(newFile.sessionId, forgedVersion, '伪造的版本应拒绝默认应用打开');
  proof.checks.push('文件内容改变后旧版内容与伪造版本均被拒绝，且没有发起任何系统打开');

  const oldMenuName = `更多文件操作：${title.A} · ${filename} 第 1 版`;
  const oldMenuTrigger = button(oldMenuName, oldCard);
  await oldMenuTrigger.scrollIntoViewIfNeeded();
  await oldMenuTrigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: oldMenuName, exact: true });
  await menu.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '预览');
  await shot('02-history-menu');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await oldMenuTrigger.evaluate((el) => document.activeElement === el));
  await oldMenuTrigger.click();
  await page.keyboard.press('Enter');
  await expectPreview(original, '历史交付 · 第 1 版');
  await quote(oldCard, oldMenuName);
  const historyBar = page.locator('.pi-task-reference:visible').filter({ hasText: filename });
  await historyBar.waitFor();
  assert.equal(await historyBar.count(), 1, '文件引用只应有一个引用条');
  assert.ok(
    (await historyBar.innerText()).includes('引用文件 · ' + title.A + ' · ' + filename),
    '文件引用应保留原任务和文件名原文',
  );
  assert.ok(
    (await historyBar.innerText()).includes('历史交付 · 第 1 版'),
    '文件引用应显示与 fileVersionLabel 一致的版本',
  );
  assert.equal(
    await historyBar.locator('.pi-reference-locate').getAttribute('title'),
    title.A + ' · ' + filename,
  );
  assert.equal(await button('移除文件引用', historyBar).count(), 1);
  const reference = await page.evaluate(
    (id) => JSON.parse(localStorage.getItem('friend-pi-task-refs') || '{}')[id],
    owner,
  );
  assert.deepEqual(JSON.parse(reference.slice('delivery:'.length)), [
    first.id,
    oldFile.sessionId,
    oldFile.version,
    oldFile.path,
  ]);
  await button('移除文件引用', historyBar).click();
  await historyBar.waitFor({ state: 'hidden' });
  await reveal(oldCard, oldMenuName, join(first.workspace, filename));
  await reveal(
    bButton.locator('..'),
    `更多文件操作：${title.B} · ${filename} 第 1 版`,
    join(second.workspace, filename),
  );
  await oldMenuTrigger.click();
  await menu.waitFor();
  assert.ok(
    await oldCard.evaluate((el) => {
      const scroll = el.closest('.pi-chat-scroll');
      const previous = scroll.scrollTop;
      scroll.scrollTop += previous > 60 ? -60 : 60;
      return scroll.scrollTop !== previous;
    }),
    '报告所在的聊天需要支持滚动',
  );
  await menu.waitFor({ state: 'hidden' });
  proof.checks.push('同名两任务和修订两版本保持精确预览、引用、Finder 主机映射及键盘焦点');

  await home();
  const group = panel()
    .locator('details.pia-completed[open]')
    .filter({ has: page.locator('.pia-bunny-task[data-task-id="' + first.id + '"]') });
  assert.equal(
    (await row('A')
      .locator('.pia-bunny-task-file:visible, [data-file-version="' + newFile.version + '"]:visible')
      .count()) > 0,
    true,
    '历史任务展开时文件入口可见',
  );
  await group.locator(':scope > summary').click();
  const tile = panel()
    .locator('.pia-matter-tile')
    .filter({
      has: page.locator(`.pia-material-main[data-file-version="${newFile.version}"]`),
    });
  await tile.waitFor();
  const tileSummary = tile.locator('summary');
  await tileSummary.scrollIntoViewIfNeeded();
  await tileSummary.focus();
  await page.keyboard.press('Enter');
  await tile.getByRole('button', { name: '预览', exact: true }).waitFor();
  assert.equal(
    await tile.locator('.pia-matter-tile-popover').evaluate((el) => el.matches(':popover-open')),
    true,
  );
  await shot('03-matter-compact-menu');
  const tileMenu = tile.locator('.pia-matter-tile-popover');
  await page.keyboard.press('Escape');
  await tileMenu.waitFor({ state: 'hidden' });
  assert.ok(await tileSummary.evaluate((el) => document.activeElement === el));
  await tileSummary.click();
  const tilePopover = tile.locator('.pia-matter-tile-popover');
  await tilePopover.waitFor();
  const defaultAppTileItem = tilePopover.getByText('使用默认应用打开', { exact: true }).first();
  await defaultAppTileItem.waitFor();
  await shot('03b-matter-default-app-menu');
  const opensBeforeTile = (await app.evaluate(() => globalThis.bunnyOpens)).length;
  await defaultAppTileItem.click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.bunnyOpens)).at(-1) === join(first.workspace, filename),
    '事项缩略图菜单未用系统默认应用打开工作目录中的精确文件',
  );
  assert.equal(
    (await app.evaluate(() => globalThis.bunnyOpens)).length,
    opensBeforeTile + 1,
    '事项缩略图菜单应仅发起一次系统默认应用打开',
  );
  if (await tilePopover.isVisible().catch(() => false)) await page.keyboard.press('Escape');
  await tileSummary.click();
  await tile.getByRole('button', { name: '历史交付 · 第 1 版', exact: true }).click();
  await expectPreview(original, '历史交付 · 第 1 版');
  await home();
  await button('任务动态', panel()).click();
  await panel().getByRole('list', { name: '最近更新' }).getByText(title.A, { exact: true }).waitFor();
  await shot('04-activity');
  await button('任务动态', panel()).click();
  proof.checks.push('事项资料菜单在顶层打开、Escape 还焦和历史版本选择，任务动态可展开收起');

  await page.evaluate(() => window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark' } } }));
  await eventually(async () => (await state()).settings.desktop?.theme === 'dark', '深色主题未生效');
  await eventually(
    () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark'),
    '深色主题未渲染',
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 720));
  await oldButton.scrollIntoViewIfNeeded();
  await checkCard(oldButton, 'MD');
  await oldMenuTrigger.click();
  await menu.waitFor();
  const bounds = await menu.evaluate((el) => ({
    box: el.getBoundingClientRect().toJSON(),
    width: innerWidth,
    height: innerHeight,
  }));
  assert.ok(bounds.box.left >= 0 && bounds.box.right <= bounds.width + 1);
  assert.ok(bounds.box.top >= 0 && bounds.box.bottom <= bounds.height + 1);
  await shot('05-narrow-dark-delivery');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1040, 730));
  await menu.waitFor({ state: 'hidden' });
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('窄窗口深色样式中真实按钮与菜单均无越界，尺寸变更关闭浮层');
  // Verify the compact matter card displays the immutable latest delivery, including literal markup.
  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'light' } } }),
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 840));
  await home();
  await group.locator(':scope > summary').click();
  await tile.scrollIntoViewIfNeeded();
  const paper = tile.locator('.pia-matter-tile-paper:visible');
  await paper.waitFor();
  assert.equal(await paper.innerText(), replacement);
  assert.equal(await paper.getByText(original, { exact: true }).count(), 0);
  const extraTile = panel()
    .locator('.pia-matter-tile')
    .filter({
      has: page.locator(`.pia-material-main[data-file-version="${extraFile.version}"]`),
    });
  const extraPaper = extraTile.locator('.pia-matter-tile-paper:visible');
  await extraTile.scrollIntoViewIfNeeded();
  await extraPaper.waitFor();
  assert.equal(await extraPaper.innerText(), extra);
  assert.equal(await extraPaper.locator('img, iframe, script, object, embed').count(), 0);
  const thumb = await tile.evaluate((el) => {
    const preview = el.querySelector('.pia-matter-tile-preview');
    const label = el.querySelector('.pia-matter-tile-label');
    const paper = el.querySelector('.pia-matter-tile-paper');
    const grid = el.parentElement;
    return {
      preview: preview.getBoundingClientRect().toJSON(),
      label: label.getBoundingClientRect().toJSON(),
      paperColor: getComputedStyle(paper).backgroundColor,
      columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
    };
  });
  assert.ok(thumb.preview.width >= 100 && thumb.preview.width <= 143);
  assert.equal(Math.round(thumb.preview.height), 94);
  assert.ok(thumb.label.top >= thumb.preview.bottom);
  assert.equal(thumb.paperColor, 'rgb(255, 255, 255)');
  assert.ok(thumb.columns >= 2);
  await shot('06-matter-latest-thumbnails');
  const rightPanel = page.locator('.pi-right-panel');
  const previousStyle = await rightPanel.getAttribute('style');
  try {
    await rightPanel.evaluate((el) => {
      // Exercise the production container query below the normal docking minimum.
      el.style.setProperty('width', '285px', 'important');
      el.style.setProperty('min-width', '0', 'important');
      el.style.setProperty('max-width', '285px', 'important');
    });
    await paper.waitFor({ state: 'hidden' });
    const compact = await tile.locator('.pia-matter-tile-preview').boundingBox();
    assert.ok(compact && compact.width <= 35 && compact.height <= 40);
    assert.ok(await tile.locator('.pia-matter-tile-label').isVisible());
    await shot('07-matter-compact-thumbnails');
  } finally {
    await rightPanel.evaluate((el, previous) => {
      if (previous === null) el.removeAttribute('style');
      else el.setAttribute('style', previous);
    }, previousStyle);
  }
  await tile.locator('.pia-matter-tile-main').click();
  await expectPreview(replacement, '最新交付 · 第 2 版');
  assert.equal(await panel().locator('.pia-matter-tile[data-thumbnail="true"]').count(), 0);
  assert.deepEqual(thumbnailRequests, [], '交付文字中的 HTML 不能产生网络请求');
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push(
    '事项缩略图展示最新快照的真实文字、纯文本 HTML 字符、白纸多列布局，窄宽降级和文件标签切换正常',
  );
  {
    // Per-version preview actions: same path across two snapshots, draft kept, no auto send, inline open failure.
    const preview = page.locator('section[aria-label="资料版本预览"]:visible');
    await preview.waitFor();
    await button('版本对照', preview).click();
    await eventually(
      async () =>
        (await preview.locator('article.pia-version-content:visible').count()) === 2 &&
        (await preview.locator('.pia-file-text:visible').count()) === 2 &&
        (await preview
          .locator('article.pia-version-content:visible')
          .filter({ hasText: original })
          .count()) === 1,
      '资料版本预览应并排显示两个版本的快照',
    );
    await eventually(
      async () => (await preview.getByRole('button', { name: '引用此版本', exact: true }).count()) === 2,
      '两栏应各自显示引用此版本按钮',
    );
    const oldColumn = preview.locator('article.pia-version-content:visible').filter({ hasText: original });
    const newColumn = preview.locator('article.pia-version-content:visible').filter({ hasText: replacement });
    assert.equal(await oldColumn.count(), 1);
    assert.equal(await newColumn.count(), 1);
    assert.match(await oldColumn.locator('.pia-preview-version').innerText(), /第 1 版/);
    assert.match(await newColumn.locator('.pia-preview-version').innerText(), /第 2 版/);
    const versionActions = ['引用此版本', '在 Finder 中显示当前磁盘文件', '用默认应用打开此版本'];
    for (const column of [oldColumn, newColumn]) {
      for (const name of versionActions) {
        assert.equal(await button(name, column).count(), 1, '每栏应有独立的版本按钮：' + name);
        assert.ok(await button(name, column).isEnabled(), '版本按钮应可用：' + name);
      }
      assert.equal(await column.getByRole('button', { name: /定位到汇报/ }).count(), 1);
    }
    for (const name of ['复制全文', '预览', '源码']) assert.equal(await button(name, preview).count(), 2);
    assert.equal(await button('引用任务', preview).count(), 1);
    await preview.scrollIntoViewIfNeeded();
    await shot('10-delivery-compare-wide');

    const draft = '已有草稿，引用这个版本后继续写';
    await input().fill(draft);
    const storedRef = () =>
      page.evaluate((id) => JSON.parse(localStorage.getItem('friend-pi-task-refs') || '{}')[id], owner);
    async function quoteVersion(column, expected, versionLabel) {
      const calls = modelCalls;
      assert.equal(await page.locator('.pi-task-reference:visible').count(), 0, '引用前不应残留旧引用条');
      await button('引用此版本', column).click();
      await eventually(
        async () =>
          (await page.locator('.pi-task-reference:visible').count()) === 1 &&
          (await storedRef()) === 'delivery:' + JSON.stringify(expected),
        '引用此版本应写入该栏精确的任务/会话/版本',
      );
      assert.ok((await input().inputValue()).includes(draft), '引用此版本应保留已有草稿');
      await page.waitForTimeout(350);
      assert.equal(modelCalls, calls, '引用此版本不得自动发送或调用模型');
      const bar = page.locator('.pi-task-reference:visible').filter({ hasText: filename }).last();
      await bar.waitFor();
      assert.equal(await bar.count(), 1, '引用此版本后只应有一个引用条');
      assert.ok(
        (await bar.innerText()).includes('引用文件 · ' + title.A + ' · ' + filename),
        '文件引用应保留原任务和文件名原文',
      );
      assert.ok(
        (await bar.innerText()).includes(versionLabel),
        '文件引用应显示与 fileVersionLabel 一致的版本：' + versionLabel,
      );
      assert.equal(
        await bar.locator('.pi-reference-locate').getAttribute('title'),
        title.A + ' · ' + filename,
      );
      assert.equal(await button('移除文件引用', bar).count(), 1);
      await button('移除文件引用', bar).click();
      await eventually(
        async () => (await page.locator('.pi-task-reference:visible').count()) === 0,
        '移除文件引用后引用栏应消失',
      );
      assert.ok((await input().inputValue()).includes(draft), '移除文件引用后草稿仍保留');
      await eventually(
        () => input().evaluate((el) => document.activeElement === el),
        '移除文件引用后输入框应恢复焦点',
      );
    }
    await quoteVersion(
      oldColumn,
      [updated.id, oldFile.sessionId, oldFile.version, oldFile.path],
      '历史交付 · 第 1 版',
    );
    await quoteVersion(
      newColumn,
      [updated.id, newFile.sessionId, newFile.version, newFile.path],
      '最新交付 · 第 2 版',
    );

    const reveals = () => app.evaluate(() => globalThis.bunnyReveals);
    async function revealVersion(column) {
      const before = (await reveals()).length;
      await button('在 Finder 中显示当前磁盘文件', column).click();
      await eventually(async () => (await reveals()).length === before + 1, 'Finder 按钮未定位当前磁盘文件');
      assert.equal(
        (await reveals())[before],
        join(first.workspace, filename),
        'Finder 应始终定位当前磁盘文件',
      );
    }
    await revealVersion(oldColumn);
    await revealVersion(newColumn);

    await page.evaluate(() => {
      globalThis.__bunnyCopied = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            globalThis.__bunnyCopied = text;
          },
        },
      });
    });
    const opens = () => app.evaluate(() => globalThis.bunnyOpens);
    const opensBeforeFailure = (await opens()).length;
    const callsBeforeOpen = modelCalls;
    await button('用默认应用打开此版本', oldColumn).click();
    const errorLine = await eventually(async () => {
      const alert = oldColumn.locator('[role="alert"]:visible').filter({ hasText: /无法|变化|失败/ });
      if (await alert.count()) return (await alert.first().innerText()).trim();
      return (
        (await oldColumn.innerText())
          .split('\n')
          .map((line) => line.trim())
          .find((line) => /无法|变化|失败/.test(line)) ?? ''
      );
    }, '过期快照打开失败应展示行内错误');
    assert.ok(errorLine.length <= 120, '行内错误应简短');
    assert.ok(!/无法打开|文件已变化/.test(await newColumn.innerText()), '另一栏不得共享错误');
    await page.waitForTimeout(250);
    assert.equal((await opens()).length, opensBeforeFailure, '快照过期不得调用系统默认应用');
    assert.equal(modelCalls, callsBeforeOpen, '打开失败不得调用模型');
    assert.ok((await oldColumn.locator('.pia-file-text:visible').innerText()).includes(original));
    await button('复制全文', oldColumn).click();
    await eventually(
      async () => (await page.evaluate(() => globalThis.__bunnyCopied)) === original,
      '打开失败后仍应复制该版本快照原文',
    );
    await quoteVersion(
      oldColumn,
      [updated.id, oldFile.sessionId, oldFile.version, oldFile.path],
      '历史交付 · 第 1 版',
    );

    const opensBeforeFresh = (await opens()).length;
    await button('用默认应用打开此版本', newColumn).click();
    await eventually(
      async () => (await opens()).length === opensBeforeFresh + 1,
      '与磁盘一致的最新快照应可打开',
    );
    assert.equal((await opens()).at(-1), join(first.workspace, filename));
    await page.waitForTimeout(250);
    assert.ok(!/无法|失败|变化/.test(await newColumn.innerText()), '成功打开不应显示错误');
    for (const column of [oldColumn, newColumn])
      for (const name of versionActions) assert.ok(await button(name, column).isEnabled());

    await page.evaluate(() =>
      window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark' } } }),
    );
    await eventually(
      () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark'),
      '深色主题未渲染',
    );
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 720));
    for (const column of [oldColumn, newColumn]) {
      for (const name of versionActions) {
        const target = button(name, column);
        await target.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
        const info = await target.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const box = el.closest('article.pia-version-content').getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            inside: rect.left >= box.left - 1 && rect.right <= box.right + 1,
            hit: !!hit && el.contains(hit),
          };
        });
        assert.ok(info.width > 0 && info.height > 0, '窄窗按钮不可见：' + name);
        assert.ok(info.inside, '窄窗按钮越出所属版本栏：' + name);
        assert.ok(info.left >= 0 && info.right <= 1001, '窄窗按钮越出窗口：' + name);
        assert.ok(info.hit, '窄窗按钮被遮挡：' + name);
      }
    }
    await preview.scrollIntoViewIfNeeded();
    await shot('11-delivery-compare-narrow-dark');
    await page.evaluate(() =>
      window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'light' } } }),
    );
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 840));
    await eventually(
      () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'light'),
      '浅色主题未恢复',
    );
    await button('关闭对照', preview).click();
    await eventually(
      async () => (await preview.locator('article.pia-version-content:visible').count()) === 1,
      '应退出双版本对照',
    );
    await input().fill('');
    proof.checks.push(
      '资料版本对照每栏的引用/定位/打开动作独立：分别写入精确版本、保留草稿且不自动发送，过期快照打开失败有简短行内错误且仍可复制引用，窄窗深色按钮不越界不遮挡',
    );
  }
  // Manual @ delivery reference: same path across tasks, exact latest version, no auto send, locate preview.
  await home();
  const previewShown = () =>
    panel()
      .locator('article.pia-version-content')
      .filter({ has: page.locator('.pia-file-text:visible').filter({ hasText: replacement }) });
  await eventually(
    async () =>
      !(await previewShown()
        .isVisible()
        .catch(() => false)),
    '返回列表后预览应隐藏',
    5000,
  );
  const mentionPicker = () => page.getByRole('listbox', { name: '选择引用' });
  const draft = '先引用这份交付，暂不发送';
  await input().fill(draft + ' ');
  await input().focus();
  await input().press('End');
  await page.keyboard.type('@');
  const picker = mentionPicker();
  await picker.waitFor();
  const fileGroup = picker.getByRole('group', { name: '交付文件' });
  await fileGroup.waitFor();
  const fileOptions = fileGroup.getByRole('option');
  await eventually(
    async () => (await fileOptions.count()) >= 2,
    '同路径两任务的交付文件选项应同时存在',
    5000,
  );
  const summaries = await fileOptions.evaluateAll((elements) =>
    elements.map((element) => ({
      aria: element.getAttribute('aria-label') || '',
      text: element.innerText || '',
      desc: element.getAttribute('aria-description') || '',
    })),
  );
  const described = summaries.map((item, index) => ({
    ...item,
    index,
    all: [item.aria, item.text, item.desc].join(' '),
  }));
  assert.ok(
    described.some((item) => item.all.includes(title.A)),
    '交付文件选项应标出任务 A 副标题',
  );
  assert.ok(
    described.some((item) => item.all.includes(title.B)),
    '交付文件选项应标出任务 B 副标题',
  );
  assert.ok(
    new Set(described.map((item) => [item.aria, item.text, item.desc].join('\n'))).size >= 2,
    '同路径不同任务的交付文件选项应可区分',
  );
  const candidates = described.filter((item) => item.all.includes(title.A) && item.all.includes(filename));
  assert.ok(candidates.length > 0, '应找到任务 A 的同路径交付文件选项');
  const versionPattern = new RegExp(
    '(?:第\\s*' + newFile.version + '\\s*版|v' + newFile.version + '(?!\\d))',
  );
  const chosen =
    candidates.find((item) => versionPattern.test(item.all)) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  assert.ok(chosen, '应区分任务 A 的最新交付版本');
  const callsBefore = modelCalls;
  await shot('08-at-delivery-picker');
  await fileOptions.nth(chosen.index).click();
  await picker.waitFor({ state: 'hidden' });
  const chosenDraft = await input().inputValue();
  assert.ok(chosenDraft.includes(draft), '选择交付引用后草稿应保留');
  assert.ok(!chosenDraft.includes('@'), '选择交付引用后应清除 @ 段落');
  const bar = page.locator('.pi-task-reference:visible').filter({ hasText: filename });
  await bar.waitFor();
  assert.equal(await bar.count(), 1, '选择交付引用后只应有一个引用条');
  const barText = await bar.innerText();
  assert.ok(barText.includes('引用文件 · ' + title.A + ' · ' + filename), '文件引用应保留原任务和文件名原文');
  assert.ok(barText.includes('最新交付 · 第 2 版'), '文件引用应显示与 fileVersionLabel 一致的版本');
  assert.equal(await bar.locator('.pi-reference-locate').getAttribute('title'), title.A + ' · ' + filename);
  assert.equal(await button('移除文件引用', bar).count(), 1);
  const raw = await page.evaluate(
    (id) => JSON.parse(localStorage.getItem('friend-pi-task-refs') || '{}')[id],
    owner,
  );
  assert.ok(typeof raw === 'string' && raw.startsWith('delivery:'), '应保存精确交付引用');
  const stored = JSON.parse(raw.slice('delivery:'.length));
  assert.deepEqual(stored, [updated.id, newFile.sessionId, newFile.version, filename]);
  assert.notEqual(stored[2], oldFile.version);
  await page.waitForTimeout(400);
  assert.equal(modelCalls, callsBefore, '选择交付引用不应自动发送或调用模型');
  const locateButton = bar.locator('.pi-reference-locate');
  await locateButton.waitFor();
  await locateButton.click();
  await expectPreview(replacement, '最新交付 · 第 2 版');
  await page.waitForTimeout(300);
  assert.equal(modelCalls, callsBefore, '定位交付引用不应自动发送或调用模型');
  await shot('09-located-delivery');
  await button('移除文件引用', bar).click();
  await bar.waitFor({ state: 'hidden' });
  assert.ok((await input().inputValue()).includes(draft), '移除文件引用后草稿仍保留');
  await eventually(
    () => input().evaluate((el) => document.activeElement === el),
    '移除文件引用后输入框应恢复焦点',
  );
  await input().fill('');
  proof.checks.push(
    '输入 @ 可选择同路径不同任务的最新交付并保存精确 ID/版本，仅清 @ 段落、不自动发送，定位按钮可打开对应版本预览',
  );
  {
    // Single-reference regression: one reference bar at a time, precise remove names, draft/focus restored.
    await home();
    const referenceBars = () => page.locator('.pi-task-reference:visible');
    const reference = () =>
      page.evaluate((id) => JSON.parse(localStorage.getItem('friend-pi-task-refs') || '{}')[id], owner);
    const rowMenuA = `更多文件操作：${title.A} · ${filename}`;
    const cardA = panel()
      .locator('details.pia-matter')
      .filter({ has: page.locator(`.pia-bunny-task[data-task-id="${first.id}"]`) });
    await cardA.waitFor();
    if (!(await cardA.evaluate((el) => el.open))) await cardA.locator(':scope > summary').click();
    await home();
    await row('A').waitFor();
    const matterId = (await cardA.getAttribute('id')).slice('matter-'.length);
    const matterLabel = await cardA.locator(':scope > summary > strong').getAttribute('title');
    const matterTaskCount = (await state()).tasks.filter(
      (task) => (task.matterId || task.id) === matterId,
    ).length;
    assert.ok(matterLabel && matterLabel.includes('山茶资料'), '事项引用名字应来自真实事项');
    assert.ok(matterTaskCount >= 1, '事项应至少包含一个任务');
    const swapDraft = '切换引用时保留这段草稿';
    await input().fill(swapDraft);
    const swapCalls = modelCalls;

    await quote(row('A'), rowMenuA);
    await eventually(async () => (await referenceBars().count()) === 1, '应仅有一个文件引用条');
    const fileBar = referenceBars().first();
    const fileBarText = await fileBar.innerText();
    assert.ok(
      fileBarText.includes('引用文件 · ' + title.A + ' · ' + filename),
      '文件引用应保留原任务和文件名原文',
    );
    assert.ok(fileBarText.includes('最新交付 · 第 2 版'), '文件引用版本应与 fileVersionLabel 一致');
    assert.equal(
      await fileBar.locator('.pi-reference-locate').getAttribute('title'),
      title.A + ' · ' + filename,
    );
    assert.equal(await button('移除文件引用', fileBar).count(), 1);
    assert.equal(await button('移除事项引用', fileBar).count(), 0);
    assert.equal(await button('移除任务引用', fileBar).count(), 0);
    assert.equal(
      await reference(),
      'delivery:' + JSON.stringify([updated.id, newFile.sessionId, newFile.version, newFile.path]),
      '文件引用应保存精确交付版本',
    );
    await shot('30-file-reference');
    const locateCalls = modelCalls;
    await fileBar.locator('.pi-reference-locate').click();
    await expectPreview(replacement, '最新交付 · 第 2 版');
    assert.equal(modelCalls, locateCalls, '定位文件引用不应调用模型');
    assert.ok((await input().inputValue()).includes(swapDraft), '定位文件引用不应清空草稿');
    assert.equal(await referenceBars().count(), 1, '定位后引用条应保留');
    await home();
    await button('移除文件引用', referenceBars().first()).click();
    await eventually(async () => (await referenceBars().count()) === 0, '移除文件引用后引用条应消失');
    assert.ok((await input().inputValue()).includes(swapDraft), '移除文件引用后草稿保留');
    await eventually(
      () => input().evaluate((el) => document.activeElement === el),
      '移除文件引用后输入框应恢复焦点',
    );
    assert.equal(await reference(), undefined, '移除文件引用后应清除存储');
    assert.equal(modelCalls, swapCalls, '文件引用的定位和移除不应调用模型');

    if (!(await cardA.evaluate((el) => el.open))) await cardA.locator(':scope > summary').click();
    await row('A').waitFor();
    await quote(row('A'), rowMenuA);
    await eventually(async () => (await referenceBars().count()) === 1, '应重新出现文件引用条');
    await button('引用整个事项', cardA).click();
    await eventually(
      async () => String((await reference()) ?? '').startsWith('matter:'),
      '事项引用应替换文件引用',
    );
    assert.equal(await referenceBars().count(), 1, '文件引用替换为事项引用后应仅有一个引用条');
    const matterBar = referenceBars().first();
    const matterBarText = await matterBar.innerText();
    assert.ok(
      matterBarText.includes('引用整个事项 · ' + matterLabel),
      '事项引用应保留“引用整个事项 · 名字”原文',
    );
    assert.ok(matterBarText.includes(matterTaskCount + ' 个任务'), '事项引用应显示 N 个任务');
    assert.equal(await matterBar.locator('.pi-reference-locate').getAttribute('title'), matterLabel);
    assert.equal(await button('移除事项引用', matterBar).count(), 1);
    assert.equal(await button('移除文件引用', matterBar).count(), 0);
    assert.equal(await button('移除任务引用', matterBar).count(), 0);
    assert.equal(await reference(), 'matter:' + matterId, '事项引用应保存精确事项 ID');
    assert.ok((await input().inputValue()).includes(swapDraft), '切换为事项引用后草稿保留');
    assert.equal(modelCalls, swapCalls, '事项引用不应自动发送或调用模型');
    await button('移除事项引用', matterBar).click();
    await eventually(async () => (await referenceBars().count()) === 0, '移除事项引用后引用条应消失');
    assert.ok((await input().inputValue()).includes(swapDraft), '移除事项引用后草稿保留');
    await eventually(
      () => input().evaluate((el) => document.activeElement === el),
      '移除事项引用后输入框应恢复焦点',
    );
    assert.equal(await reference(), undefined, '移除事项引用后应清除存储');

    const cardB = panel()
      .locator('details.pia-matter')
      .filter({ has: page.locator(`.pia-bunny-task[data-task-id="${completedB.id}"]`) });
    await cardB.waitFor({ state: 'attached' });
    if (!(await cardB.evaluate((el) => el.open))) await cardB.locator(':scope > summary').click();
    await home();
    await row('B').waitFor();
    await quote(row('A'), rowMenuA);
    await eventually(async () => (await referenceBars().count()) === 1, '应重新出现文件引用条');
    await button('引用任务 ' + title.B, row('B')).click();
    await eventually(async () => (await reference()) === completedB.id, '任务引用应替换文件引用');
    assert.equal(await referenceBars().count(), 1, '文件引用替换为任务引用后应仅有一个引用条');
    const taskBar = referenceBars().first();
    const taskBarText = await taskBar.innerText();
    assert.ok(taskBarText.includes('引用任务 · ' + title.B), '任务引用应保留原文');
    assert.equal(await taskBar.locator('.pi-reference-locate').getAttribute('title'), title.B);
    assert.equal(await button('移除任务引用', taskBar).count(), 1);
    assert.equal(await button('移除文件引用', taskBar).count(), 0);
    assert.equal(await button('移除事项引用', taskBar).count(), 0);
    await shot('30-reference-swap');
    await button('移除任务引用', taskBar).click();
    await eventually(async () => (await referenceBars().count()) === 0, '移除任务引用后引用条应消失');
    assert.ok((await input().inputValue()).includes(swapDraft), '移除任务引用后草稿保留');
    await eventually(
      () => input().evaluate((el) => document.activeElement === el),
      '移除任务引用后输入框应恢复焦点',
    );
    assert.equal(await reference(), undefined, '移除任务引用后应清除存储');
    assert.equal(modelCalls, swapCalls, '切换引用与移除全程不应调用模型');
    await input().fill('');
    proof.checks.push(
      '单引用条按文件/事项/任务精确命名移除，保留“引用整个事项 · 名字”原文并展示文件版本与事项任务数，切换引用互斥、保留草稿与焦点，定位不调用模型',
    );
  }
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(error.stack || String(error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  proof.modelErrors = server.errors;
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
