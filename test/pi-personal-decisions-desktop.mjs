import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const out = join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'personal-decisions');
const build = JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8'));
mkdirSync(out, { recursive: true });

const question = {
  format: { text: 'PDF 和 Excel 共用组件，选择本版的处理方式。', options: ['保留共用部分', '暂停组件改动'] },
  stop: { text: '独立校验是否修改已冻结的示例数据？', options: ['采用新样本'] },
  label: { text: '请提供本版 PDF 的批次名称。' },
};
const taskInfo = {
  main: { title: '制作隔离版报表', goal: 'DECISION_FIXTURE_EXPORT 制作一份测试报表。', matter: '隔离报表交付' },
  peer: { title: '核对隔离样本', goal: 'DECISION_FIXTURE_SAMPLE 核对独立样本。', matter: '隔离样本核对' },
};
const beforeAsk = { format: deferred(), stop: deferred(), label: deferred() };
const choose = question.format.options[0];
const supplement = '试行批次 12 月';
const progressText = '后台澄清回执，等待用户选择。';
const file = '面板决定回执.txt';
const ask = (key) => ({
  ...tool('ask_user', { question: question[key].text, ...(question[key].options && { options: question[key].options }) }, `decision_ask_${key}`),
  hold: beforeAsk[key].promise,
});

const endpoint = await fixture((body, index) => {
  const user = lastUser(body);
  const last = body.messages.at(-1);
  if (toolNames(body).includes('task_create')) {
    const eventMarker = '[Friend 任务事件]';
    const eventPosition = user.indexOf(eventMarker);
    if (eventPosition >= 0) {
      const events = JSON.parse(user.slice(eventPosition + eventMarker.length).trim());
      const event = events.find((item) => item.eventKind !== 'context');
      if (!event) return '已核对本轮执行状态。';
      if (last.role !== 'tool') return tool('task_inspect', { taskId: event.taskId }, `decision_inspect_${index}`);
      if (last.tool_call_id.startsWith('decision_inspect_')) {
        const detail = JSON.parse(toolText(body).at(-1));
        const pending = detail.pending?.find((item) => item.kind === 'question');
        if (pending) return tool('task_request', {
          taskId: event.taskId, requestId: pending.id, reason: 'missingUserFact', detail: '当前选择只影响这条分工。',
        }, `decision_offer_${index}`);
        if (detail.status === 'review') return tool('task_review', {
          taskId: event.taskId, runId: detail.runId, verdict: 'done', summary: '已核对本次执行回执。',
        }, `decision_review_${index}`);
      }
      return last.tool_call_id?.startsWith('decision_offer_') ? progressText : '已核对隔离执行结果。';
    }
    const work = Object.values(taskInfo).find((item) => user.includes(item.goal));
    if (work && last.role !== 'tool')
      return tool('task_create', { title: work.title, topic: work.matter, goal: work.goal }, `decision_dispatch_${index}`);
    return '隔离测试的事项已提交。';
  }
  if (user.includes(taskInfo.main.goal)) {
    if (last.role !== 'tool') return ask('format');
    if (last.tool_call_id === 'decision_ask_format') {
      assert.equal(toolText(body).at(-1), choose);
      return ask('label');
    }
    if (last.tool_call_id === 'decision_ask_label') {
      assert.equal(toolText(body).at(-1), supplement);
      return tool('write', { path: file, content: `${choose}\n${supplement}\n` }, 'decision_write_once');
    }
    if (last.tool_call_id === 'decision_write_once') return '已生成并记录本版测试报表。';
  }
  if (user.includes(taskInfo.peer.goal)) {
    if (last.role !== 'tool') return ask('stop');
    assert.match(toolText(body).at(-1), /用户已取消回答/);
    return '本人拒绝修改，示例数据已保留。';
  }
  return '普通项目会话可以继续。';
});

const client = await isolatedApp(endpoint, undefined, { hidden: true });
const proof = { passed: false, usedRealServices: false, source: build.sourceSha256, checks: [], screens: [], counts: [], errors: [] };
let page;
let owner;
let stage = '启动';
const visible = (locator) => locator.filter({ visible: true }).first();
const button = (name, scope = page) => visible(scope.getByRole('button', { name, exact: true }));
const editor = () => visible(page.getByRole('textbox', { name: '输入消息', exact: true }));
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const profileView = (sessionId) => page.evaluate((id) => window.friendPi.view(id), sessionId);
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const board = (request) => page.evaluate((arg) => window.friendPi.personalTasks(arg), { ...request, ownerId: owner });
const personalLabel = (count) => count ? `Personal Agent · 待我处理 ${count}` : 'Personal Agent';
const region = (count) => page.getByRole('region', { name: `待我处理 ${count}`, exact: true });

async function step(name, action) {
  stage = name;
  await action();
  proof.checks.push(name);
}
async function expectCount(count, scope = page) {
  await eventually(async () => (await board({ op: 'decisionCount' })).count === count, `主进程应返回 ${count}`);
  assert.deepEqual(await board({ op: 'decisionCount' }), { count });
  await button(personalLabel(count), scope).waitFor();
  proof.counts.push(count);
}
async function capture(name) {
  await page.screenshot({ path: join(out, `${name}.png`), scale: 'css', animations: 'disabled' });
  proof.screens.push(`${name}.png`);
}
const focused = (locator) => locator.evaluate((element) => document.activeElement === element);
const requestFor = (card, response) => ({ op: 'resolveDecision', decisionId: card.id, token: card.token, response });

try {
  ({ page } = await client.launch());
  await page.setViewportSize({ width: 1140, height: 800 });
  page.on('pageerror', (error) => proof.errors.push(String(error)));
  await button('Work Agent').click();
  await editor().waitFor();
  const draft = '隔离草稿，后台工作不得更改焦点。';
  await editor().fill(draft);
  await button('Personal Agent').click();
  owner = await eventually(async () => (await snapshot()).assistantId, '个人主会话就绪');

  await step('两个隔离分工已真实启动，普通执行不会产生决定', async () => {
    for (const task of Object.values(taskInfo)) {
      await act({ type: 'createMatter', id: owner, requestId: randomUUID(), title: task.matter,
        goal: task.goal, projects: [], files: [], dispatch: true });
      await endpoint.waitFor((body) => !toolNames(body).includes('task_create') && lastUser(body).includes(task.goal), task.title);
    }
    await button('Work Agent').click();
    await editor().waitFor();
    assert.equal(await editor().inputValue(), draft);
    await editor().focus();
    await expectCount(0);
  });

  await step('展开与折叠侧栏各有一个静默入口，新增决定保留 Work 焦点', async () => {
    beforeAsk.format.resolve();
    await expectCount(1, page.locator('.pi-sidebar-mode'));
    assert.equal(await focused(editor()), true);
    assert.equal(await page.getByText(question.format.text, { exact: true }).count(), 0);
    await capture('01-work-expanded');
    await button('收起侧栏').click();
    await editor().focus();
    beforeAsk.stop.resolve();
    await expectCount(2, page.locator('.pi-titlebar'));
    assert.equal(await focused(editor()), true);
    assert.equal(await editor().inputValue(), draft);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByRole('button', { name: personalLabel(2), exact: true }).filter({ visible: true }).count(), 1);
    await capture('02-work-collapsed');
  });

  await step('键盘进入任务面板，查看本身不处理决定', async () => {
    const tasks = (await snapshot()).tasks.length;
    await button('Work Agent', page.locator('.pi-titlebar')).focus();
    await page.keyboard.press('Tab');
    assert.equal(await focused(button(personalLabel(2))), true);
    await page.keyboard.press('Enter');
    await region(2).waitFor();
    assert.equal((await board({ op: 'decisions' })).decisions.length, 2);
    assert.equal((await snapshot()).tasks.length, tasks);
    assert.equal(await editor().count(), 0);
    const personal = await profileView(owner);
    assert.equal(personal.messages.some((item) => item.role === 'assistant' && item.text.includes(progressText)), false);
    await capture('03-two-decisions');
  });

  await step('同意一项后原分工自动续做，旧卡重交失败', async () => {
    const cards = await board({ op: 'decisions' });
    const first = cards.decisions.find((card) => card.title === question.format.text);
    assert.ok(first);
    const firstRow = region(2).getByRole('listitem').filter({ hasText: first.title });
    await firstRow.getByRole('radio', { name: choose, exact: true }).check();
    await button('提交决定', firstRow).click();
    await expectCount(1);
    await region(1).waitFor();
    await assert.rejects(() => board(requestFor(first, { kind: 'choice', choiceId: first.choices[0].id })), /失效/);
    await endpoint.waitFor((body) => toolText(body).includes(choose), '原执行会话消费一次面板选择');
    assert.match(await region(1).innerText(), /已冻结的示例数据/);
  });

  await step('同时提交同一拒绝最多生效一次，独立分工保留原数据', async () => {
    const [second] = (await board({ op: 'decisions' })).decisions;
    assert.equal(second.title, question.stop.text);
    const request = { ...requestFor(second, { kind: 'reject' }), ownerId: owner };
    const receipts = await page.evaluate(async (value) => Promise.allSettled([
      window.friendPi.personalTasks(value), window.friendPi.personalTasks(value),
    ]), request);
    assert.equal(receipts.filter((item) => item.status === 'fulfilled').length, 1);
    await expectCount(0);
    await endpoint.waitFor((body) => lastUser(body).includes(taskInfo.peer.goal) && toolText(body).some((text) => text.includes('用户已取消回答')),
      '原会话消费拒绝，后续使用已授权的保留分支');
    assert.equal(endpoint.requests.filter(({ body }) => lastUser(body).includes(taskInfo.peer.goal) &&
      body.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'decision_ask_stop')).length, 1);
  });

  await step('在面板补充条件，原执行用本次回答生成可读取结果', async () => {
    beforeAsk.label.resolve();
    await expectCount(1);
    const row = region(1).getByRole('listitem').filter({ hasText: question.label.text });
    await row.getByRole('radio', { name: '补充要求', exact: true }).check();
    await row.getByRole('textbox', { name: '补充要求', exact: true }).fill(supplement);
    await button('提交决定', row).click();
    await expectCount(0);
    const task = await eventually(async () => (await snapshot()).tasks.find((item) => item.title === taskInfo.main.title && item.files.some((f) => f.path === file)),
      '同一原分工写入实际产物');
    const path = relative(client.root, task.workspace);
    assert.ok(path && !path.startsWith('..') && !isAbsolute(path), '产物必须位于隔离目录');
    assert.ok(existsSync(join(task.workspace, file)));
    assert.equal(readFileSync(join(task.workspace, file), 'utf8'), `${choose}\n${supplement}\n`);
    assert.equal((await snapshot()).tasks.length, 2);
  });

  assert.deepEqual(proof.errors, []);
  assert.deepEqual(endpoint.errors, []);
  proof.passed = true;
} catch (error) {
  proof.failedAt = stage;
  proof.error = String(error?.stack || error).slice(0, 3000);
  console.error('FAILED', stage, proof.error, endpoint.errors);
  if (page && !page.isClosed()) await capture('diagnostic').catch(() => {});
  process.exitCode = 1;
} finally {
  for (const wait of Object.values(beforeAsk)) wait.resolve();
  await client.close().catch(() => {});
  await endpoint.close().catch(() => {});
  writeFileSync(join(out, 'result.json'), `${JSON.stringify(proof, null, 2)}\n`);
  console.log(JSON.stringify(proof));
}
