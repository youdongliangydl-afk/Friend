// Exercise task activity with real manager/worker sessions and deterministic isolated SSE responses.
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
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'activity');
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, errors: [], screenshots: [], checks: [] };
const title = { A: '晨间简报', B: '项目核查', C: '预算问题' };
const topic = { A: '山茶动态', B: '水杉动态', C: '银杏动态' };
const goal = { A: '整理今天的晨间简报。', B: '核对本周发布清单。', C: '核算本月活动经费。' };
const prompts = {
  A: '整理一份晨间简报，优先列出今天需要处理的事项。',
  B: '另开一个事项核对水杉项目的发布清单。',
  C: '再帮我汇总银杏活动的本月预算，确认统计口径后再做。',
};
const created = {};
const finishB = deferred();
const reviewB = deferred();
const question = '本期预算按哪套口径汇总？';
const answer = '按已核销口径';
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const server = await fixture((body, index) => {
  const user = lastUser(body);
  const call = latestCall(body);
  if (toolNames(body).includes('task_create')) {
    if (user.includes('[Friend 任务事件]')) {
      const events = JSON.parse(user.split('[Friend 任务事件] ').at(-1));
      const taskId = events[0].taskId;
      const key = Object.keys(created).find((candidate) => created[candidate].taskId === taskId);
      if (call.startsWith('inspect_')) {
        const detail = receipt(body);
        if (detail.status !== 'review') return '任务目前尚未交付，保留实际状态。';
        const review = tool(
          'task_review',
          { taskId, runId: detail.runId, verdict: 'done', summary: `${title[key]}已核验` },
          `review_${index}`,
        );
        return key === 'B' ? { ...review, hold: reviewB.promise } : review;
      }
      if (call.startsWith('review_')) {
        assert.equal(receipt(body).status, 'done');
        return `${title[key]}已核验，文件放在下方。`;
      }
      return tool('task_inspect', { taskId }, `inspect_${index}`);
    }
    const key = Object.keys(title).find((candidate) => user.includes(prompts[candidate]));
    if (key) {
      if (call.startsWith('create_')) {
        created[key] = receipt(body);
        return `已委派 ${title[key]}。`;
      }
      return tool(
        'task_create',
        { title: title[key], topic: topic[key], goal: goal[key] },
        `create_${key}_${index}`,
      );
    }
    throw Error('意外助理请求 ' + user.slice(0, 200));
  }
  const key = Object.keys(goal).find((candidate) => user.includes(goal[candidate]));
  if (!key) throw Error('意外任务请求 ' + user.slice(0, 200));
  if (key === 'C' && !call) {
    return tool('ask_user', { question, options: [answer, '按预算口径'] }, `question_${index}`);
  }
  if (call.startsWith('write_')) {
    const content = `${title[key]}已经整理完成。`;
    return key === 'B' ? { prefix: '正在核对发布清单', content, hold: finishB.promise } : content;
  }
  if (key === 'C') assert.match(toolText(body).at(-1), /按已核销口径/);
  return tool(
    'write',
    { path: `${title[key]}.md`, content: `${title[key]}的核验记录` },
    `write_${key}_${index}`,
  );
});
const client = await isolatedApp(server, executable);
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const panel = () => page.locator('section[aria-label="我的事项"]');
const toggle = () => button('任务动态', panel());
const recent = () => panel().getByRole('list', { name: '最近更新', exact: true });
const active = () => panel().getByRole('list', { name: '当前动态', exact: true });
const row = (key, list = panel()) => list.locator(`li[data-task-id="${created[key].taskId}"]`);
const matter = (task) => panel().locator(`details[id="matter-${task.matterId}"]`);
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
const waitTask = (key, status) =>
  eventually(
    async () => {
      const task = (await state()).tasks.find((task) => task.id === created[key]?.taskId);
      return task?.status === status && task;
    },
    `${key} 未达到 ${status}`,
    30_000,
  );
const waitIdle = (id) =>
  eventually(async () => (await view(id)).session.status === 'idle', '助理没有恢复空闲', 30_000);
const dispatch = async (key, status, owner) => {
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill(prompts[key]);
  await input.press('Enter');
  const task = await waitTask(key, status);
  if (status !== 'review') await waitIdle(owner);
  return task;
};
const assertLabel = async (value) =>
  eventually(async () => (await toggle().innerText()).includes(value), `动态统计未显示 ${value}`);
const home = () => button('我的事项', panel()).click();
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 840));
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  const a = await dispatch('A', 'done', owner);
  await assertLabel('1 项已完成');
  await toggle().click();
  await row('A', recent()).waitFor();
  await shot('01-completed-only');
  await button('全部事项', panel()).click();
  await matter(a).locator('.pia-completed:not([open]) > summary').click();
  await matter(a).locator('.pia-bunny-task:visible').waitFor();
  const b = await dispatch('B', 'running', owner);
  const c = await dispatch('C', 'waiting', owner);
  assert.equal(new Set([a.matterId, b.matterId, c.matterId]).size, 3);
  await assertLabel('1 项待处理 · 1 项执行中 · 1 项已完成');
  await toggle().click();
  assert.equal(await active().getByRole('listitem').first().getAttribute('data-task-id'), c.id);
  await row('A', recent()).waitFor();
  assert.equal(await matter(a).isVisible(), false);
  await shot('02-mixed-activity');
  await button('执行中 1', panel()).click();
  await row('B', active()).waitFor();
  assert.equal(await active().getByRole('listitem').count(), 1);
  assert.equal(await recent().count(), 0);
  await button('从动态打开任务 ' + title.B, row('B')).click();
  await panel()
    .getByRole('textbox', { name: '侧栏输入消息 · ' + title.B, exact: true })
    .waitFor();
  await home();
  assert.equal(await button('执行中 1', panel()).getAttribute('aria-pressed'), 'true');
  await button('查看动态详情 ' + title.B, row('B')).click();
  await panel().getByRole('heading', { name: title.B, exact: true }).waitFor();
  await home();
  await button('全部', panel()).click();
  proof.checks.push('只有已结束任务时摘要有效，混合动态按待处理优先；可筛选并直达原任务会话及任务详情');
  const draft = { B: '给项目核查的草稿', C: '给预算问题的草稿' };
  const inputOf = (key) =>
    panel().getByRole('textbox', { name: '侧栏输入消息 · ' + title[key], exact: true });
  const tabs = panel().getByRole('navigation', { name: '工作台标签', exact: true });
  const tab = (key) => tabs.getByRole('button', { name: '切换到任务对话 ' + title[key], exact: true });
  await button('从动态打开任务 ' + title.B, row('B')).click();
  await inputOf('B').waitFor();
  await inputOf('B').fill(draft.B);
  await home();
  await button('从动态打开任务 ' + title.C, row('C')).click();
  await inputOf('C').waitFor();
  await inputOf('C').fill(draft.C);
  await tab('B').waitFor();
  await tab('C').waitFor();
  assert.equal(await inputOf('C').inputValue(), draft.C);
  const pickerTrigger = page.getByRole('button', { name: '切换工作台标签', exact: true });
  await pickerTrigger.click();
  const pickerSearch = page.getByLabel('搜索工作台标签', { exact: true });
  await pickerSearch.waitFor();
  await shot('02b-tab-picker');
  await pickerSearch.fill(title.B);
  await shot('02c-tab-search');
  await pickerSearch.press('Enter');
  await inputOf('B').waitFor();
  assert.equal(await tab('B').getAttribute('aria-pressed'), 'true');
  assert.equal(await inputOf('B').inputValue(), draft.B);
  const statusAfterSwitch = Object.fromEntries((await state()).tasks.map((task) => [task.id, task.status]));
  assert.equal(statusAfterSwitch[created.B.taskId], 'running');
  assert.equal(statusAfterSwitch[created.C.taskId], 'waiting');
  await pickerSearch.waitFor({ state: 'hidden' });
  await shot('02d-tab-return');
  await pickerTrigger.click();
  await pickerSearch.waitFor({ state: 'visible' });
  await pickerSearch.fill(title.C);
  const picker = page.getByRole('dialog', { name: '工作台标签切换面板', exact: true });
  await eventually(
    async () => (await picker.innerText()).includes(title.C) && !(await picker.innerText()).includes(title.B),
    '第二个任务未单独命中',
  );
  await pickerSearch.press('Escape');
  await eventually(async () => (await pickerSearch.inputValue()) === '', '首次 Esc 未清空工作台标签搜索');
  await pickerSearch.waitFor({ state: 'visible' });
  assert.ok((await picker.innerText()).includes(title.B));
  await pickerSearch.press('Escape');
  await pickerSearch.waitFor({ state: 'hidden' });
  await eventually(
    async () => pickerTrigger.evaluate((element) => element === document.activeElement),
    '关闭工作台切换器后焦点未返回',
  );
  await tab('C').click();
  await inputOf('C').waitFor();
  assert.equal(await inputOf('C').inputValue(), draft.C);
  assert.equal(await tab('B').count(), 1);
  await home();
  proof.checks.push(
    '可从动态分别打开多个任务并在原顶部标签间切换，切换器支持任务标题搜索、Enter 返回、保留各任务草稿，Esc 逐级清查询并关闭且焦点返回',
  );
  finishB.resolve();
  await waitTask('B', 'review');
  await assertLabel('1 项待处理 · 1 项待核验 · 1 项已完成');
  await button('待核验 1', panel()).click();
  await row('B', active()).waitFor();
  await shot('03-review');
  reviewB.resolve();
  await waitTask('B', 'done');
  await waitIdle(owner);
  await assertLabel('1 项待处理 · 2 项已完成');
  await panel().getByText('暂无此状态的任务', { exact: true }).waitFor();
  await button('已完成 2', panel()).click();
  assert.equal(await recent().getByRole('listitem').first().getAttribute('data-task-id'), b.id);
  await row('A', recent()).waitFor();
  proof.checks.push('运行、待核验、已完成变化自动刷新，已完成结果以实际更新时间排序');
  await button('全部事项', panel()).click();
  await matter(a).waitFor();
  const outer = matter(a);
  const completed = outer.locator('details.pia-completed');
  if ((await completed.getAttribute('open')) !== null) await completed.locator('summary').click();
  if ((await outer.getAttribute('open')) !== null) await outer.locator(':scope > summary').click();
  await button('打开事项搜索', panel()).click();
  const search = panel().getByRole('searchbox', { name: '搜索事项', exact: true });
  await search.fill(title.A);
  await outer.locator('.pia-bunny-task:visible').waitFor();
  assert.equal(await matter(b).count(), 0);
  assert.equal(await matter(c).count(), 0);
  await shot('04-search-completed-task');
  await search.press('Escape');
  await eventually(async () => (await search.inputValue()) === '', '首次 Esc 未清空搜索框');
  await search.waitFor({ state: 'visible' });
  assert.equal(await search.isEditable(), true);
  await shot('04b-cleared-search');
  await search.press('Escape');
  await search.waitFor({ state: 'hidden' });
  await outer.waitFor();
  assert.equal(await outer.getAttribute('open'), null);
  assert.equal(await completed.getAttribute('open'), null);
  await matter(b).waitFor();
  await matter(c).waitFor();
  proof.checks.push('以任务名称搜索命中父事项及已结束任务，退出后恢复原折叠状态与全部事项');
  await toggle().click();
  await button('待处理 1', panel()).click();
  await button('从动态打开任务 ' + title.C, row('C')).click();
  await panel()
    .getByRole('textbox', { name: '侧栏输入消息 · ' + title.C, exact: true })
    .waitFor();
  await panel().getByRole('button', { name: answer, exact: true }).click();
  await home();
  await waitTask('C', 'done');
  await waitIdle(owner);
  await assertLabel('3 项已完成');
  await button('已完成 3', panel()).click();
  assert.equal(await recent().getByRole('listitem').count(), 3);
  await page.evaluate(() => window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark' } } }));
  await eventually(async () => (await state()).settings.desktop?.theme === 'dark', '深色主题未生效');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 720));
  await shot('05-completed-narrow-dark');
  proof.checks.push('待处理任务可进入原会话回答，完成后活动统计准确更新');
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
