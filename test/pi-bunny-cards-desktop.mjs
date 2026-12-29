// Actual Pi assistant/task sessions backed by a controlled model. Native clipboard and Finder are stubbed.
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
  'bunny-cards',
);
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, errors: [], screenshots: [], checks: [] };
const title = { A: '山茶简报 A', B: '山茶简报 B' };
const goal = { A: 'BUNNY_WORKER_A', B: 'BUNNY_WORKER_B' };
const filename = 'bunny-summary.md';
const original = 'ALDER_BUNNY_OLD';
const replacement = 'ALDER_BUNNY_NEW';
const unrelated = 'BETULA_BUNNY_OTHER';
const created = {};
const finishB = deferred();
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const server = await fixture((body, index) => {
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
    if (call.startsWith('write_')) return 'A 初次交付 ' + original;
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
async function locate(key, expectedFile) {
  const messageId = await expectedFile.evaluate((element) => {
    const report = element.closest('.pia-report-links');
    const message = report?.previousElementSibling;
    return message?.matches('.pi-message-assistant') ? message.getAttribute('data-message-id') : undefined;
  });
  assert.ok(messageId, '汇报卡片需要关联消息 ID');
  await row(key).hover();
  await button('在对话中定位 ' + title[key], row(key)).click();
  await page.locator(`[id="msg-${messageId}"].pi-message-highlight`).waitFor({ timeout: 3000 });
}
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.bunnyReveals = [];
    shell.showItemInFolder = (path) => globalThis.bunnyReveals.push(path);
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 840);
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.bunnyClipboard = value;
        },
      },
    });
  });
  await button('个人助理').click();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  await send('BUNNY_DISPATCH_A 请立即派发一个独立任务。');
  const first = await waitTask('A', (task) => task.status === 'done' && task.files.length > 0);
  await waitIdle(owner);
  const oldFile = first.files.find((file) => file.path === filename);
  assert.ok(oldFile?.version);
  const oldCard = reportFile(first, oldFile);
  await oldCard.waitFor();
  await send('BUNNY_DISPATCH_B 请立即派发一个独立任务。');
  const second = await waitTask('B', (task) => task.status === 'running' && task.files.length > 0);
  const bFile = second.files.find((file) => file.path === filename);
  assert.ok(bFile?.version && bFile.sessionId !== oldFile.sessionId);
  await home();
  await row('A').waitFor();
  await row('B').waitFor();
  for (const [key, file] of [
    ['A', oldFile],
    ['B', bFile],
  ]) {
    const fileButton = row(key).locator('.pia-bunny-file-link');
    assert.equal(await fileButton.count(), 1);
    assert.equal(await fileButton.getAttribute('data-file-session-id'), file.sessionId);
    assert.equal(await fileButton.getAttribute('data-file-version'), file.version);
  }
  await row('B').hover();
  await shot('running-and-completed');
  await button('打开任务对话 ' + title.B, row('B')).click();
  await panel()
    .getByRole('textbox', { name: '侧栏输入消息 · ' + title.B, exact: true })
    .waitFor();
  await home();
  await button('查看任务 ' + title.A, row('A')).click();
  await panel().getByRole('heading', { name: title.A, exact: true }).waitFor();
  await home();
  proof.checks.push('标题直接进入任务原对话，详情入口保持');
  await row('A').hover();
  const taskMenu = button('任务操作：' + title.A, row('A'));
  await taskMenu.click();
  await page.getByRole('menuitem', { name: '复制会话链接', exact: true }).waitFor();
  await shot('task-menu');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '复制会话链接');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.bunnyClipboard), 'friend://conversation/' + first.sessionId);
  await taskMenu.click();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('menu', { name: '任务操作：' + title.A }).count(), 0);
  await locate('A', oldCard);
  await row('A').hover();
  await button('预览任务交付 ' + title.A + ' ' + filename, row('A')).click();
  await panel().locator('.pia-file-text').filter({ hasText: original }).waitFor();
  await home();
  await reveal(row('B'), `更多文件操作：${title.B} · ${filename}`, join(second.workspace, filename));
  await quote(row('A'), `更多文件操作：${title.A} · ${filename}`);
  const rowBar = page.locator('.pi-task-reference:visible').filter({ hasText: filename });
  await rowBar.waitFor();
  assert.equal(await rowBar.count(), 1, '文件引用应只有一个引用条');
  assert.ok(
    (await rowBar.innerText()).includes('引用文件 · ' + title.A + ' · ' + filename),
    '文件引用应保留原任务和文件名原文',
  );
  assert.ok(
    (await rowBar.innerText()).includes('最新交付 · 第 1 版'),
    '文件引用版本应与 fileVersionLabel 一致',
  );
  assert.equal(
    await rowBar.locator('.pi-reference-locate').getAttribute('title'),
    title.A + ' · ' + filename,
  );
  assert.equal(await button('移除文件引用', rowBar).count(), 1);
  await button('移除文件引用', rowBar).click();
  await eventually(
    async () => (await page.locator('.pi-task-reference:visible').count()) === 0,
    '移除文件引用后引用条应消失',
  );
  proof.checks.push('键盘菜单、会话 ID、定位指定汇报、同名交付、文件引用版本及 Finder 宿主');
  finishB.resolve();
  await waitTask('B', (task) => task.status === 'done');
  await waitIdle(owner);
  await send('BUNNY_UPDATE_A 修订 A 的原任务交付文件。');
  const updated = await waitTask(
    'A',
    (task) => task.status === 'done' && task.files.some((file) => file.version !== oldFile.version),
  );
  await waitIdle(owner);
  const newFile = updated.files.filter((file) => file.path === filename).sort((a, b) => b.at - a.at)[0];
  assert.notEqual(newFile.version, oldFile.version);
  const newCard = reportFile(updated, newFile);
  await newCard.waitFor();
  await home();
  await locate('A', newCard);
  const oldWrap = oldCard.locator('..');
  const oldMenu = `更多文件操作：${title.A} · ${filename} 第 1 版`;
  await button(oldMenu, oldWrap).click();
  await shot('report-file-menu');
  await page.getByRole('menuitem', { name: '预览', exact: true }).click();
  await panel().locator('.pia-file-text').filter({ hasText: original }).waitFor();
  await quote(oldWrap, oldMenu);
  const oldBar = page.locator('.pi-task-reference:visible').filter({ hasText: filename });
  await oldBar.waitFor();
  assert.equal(await oldBar.count(), 1, '历史交付引用应只保留一个引用条');
  assert.ok(
    (await oldBar.innerText()).includes('引用文件 · ' + title.A + ' · ' + filename),
    '历史交付引用应保留原任务和文件名原文',
  );
  assert.ok(
    (await oldBar.innerText()).includes('历史交付 · 第 1 版'),
    '历史引用版本应与 fileVersionLabel 一致',
  );
  assert.equal(
    await oldBar.locator('.pi-reference-locate').getAttribute('title'),
    title.A + ' · ' + filename,
  );
  assert.equal(await button('移除文件引用', oldBar).count(), 1);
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
  await button('移除文件引用', oldBar).click();
  await eventually(
    async () => (await page.locator('.pi-task-reference:visible').count()) === 0,
    '移除文件引用后引用条应消失',
  );
  await reveal(oldWrap, oldMenu, join(first.workspace, filename));
  proof.checks.push('修订后旧汇报保持旧版本预览、引用及揭示，新定位命中最新汇报');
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
