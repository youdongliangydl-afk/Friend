// Exercise matter rows against real isolated manager/worker sessions and controlled SSE responses.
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
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'matter-status');
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, errors: [], checks: [], screenshots: [] };
const titles = { A: '晨间简报', B: '项目核查', C: '预算口径' };
const topics = { A: '山茶资料', B: '水杉发布', C: '银杏活动' };
const prompts = { A: '整理一份晨间简报。', B: '另外核查本周发布清单。', C: '再核算本月活动预算。' };
const goals = { A: 'PRIVATE_ASSIGNMENT_A', B: 'PRIVATE_ASSIGNMENT_B', C: 'PRIVATE_ASSIGNMENT_C' };
const question =
  '请确认本月活动经费统计中是否包含已经下单但尚未核销的采购、已经到账的退款及跨月发票，最终以哪一种统计口径作为预算表的结算依据？';
const answer = '按已核销口径';
const step = '核对清单中的发布记录';
const created = {};
const startPlan = deferred();
const finishB = deferred();
const reviewB = deferred();
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const server = await fixture((body, index) => {
  const user = lastUser(body);
  const call = latestCall(body);
  if (toolNames(body).includes('task_create')) {
    if (user.includes('[Friend 任务事件]')) {
      const taskId = JSON.parse(user.split('[Friend 任务事件] ').at(-1))[0].taskId;
      const key = Object.keys(created).find((candidate) => created[candidate].taskId === taskId);
      if (call.startsWith('inspect_')) {
        const detail = receipt(body);
        if (detail.status !== 'review') return '任务继续按实际状态执行。';
        const review = tool(
          'task_review',
          { taskId, runId: detail.runId, verdict: 'done', summary: `${titles[key]}已核验` },
          `review_${index}`,
        );
        return key === 'B' ? { ...review, hold: reviewB.promise } : review;
      }
      if (call.startsWith('review_')) return `${titles[key]}已核验。`;
      return tool('task_inspect', { taskId }, `inspect_${index}`);
    }
    const key = Object.keys(prompts).find((candidate) => user.includes(prompts[candidate]));
    if (!key) throw Error('意外助理请求 ' + user.slice(0, 100));
    if (call.startsWith('create_')) {
      created[key] = receipt(body);
      return `已委派 ${titles[key]}。`;
    }
    return tool(
      'task_create',
      { title: titles[key], topic: topics[key], goal: goals[key] },
      `create_${key}_${index}`,
    );
  }
  const key = Object.keys(goals).find((candidate) => user.includes(goals[candidate]));
  if (!key) throw Error('意外工作请求 ' + user.slice(0, 100));
  if (key === 'B' && !call)
    return {
      ...tool(
        'update_plan',
        {
          steps: [
            { id: '1', text: '整理目录', status: 'completed' },
            { id: '2', text: step, status: 'in_progress' },
            { id: '3', text: '核对交付', status: 'pending' },
          ],
        },
        `plan_${index}`,
      ),
      hold: startPlan.promise,
    };
  if (key === 'C' && !call)
    return tool('ask_user', { question, options: [answer, '按全部支出'] }, `question_${index}`);
  if (call.startsWith('write_'))
    return key === 'B' ? { prefix: '仍在核对', content: '核对完成。', hold: finishB.promise } : '整理完成。';
  if (key === 'C') assert.match(toolText(body).at(-1), new RegExp(answer));
  return tool(
    'write',
    { path: `${titles[key]}.md`, content: `${titles[key]}的核验记录` },
    `write_${key}_${index}`,
  );
});
const client = await isolatedApp(server, executable);
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const panel = () => page.locator('section[aria-label="我的事项"]');
const matter = (task) => panel().locator(`details[id="matter-${task.matterId}"]`);
const row = (task) => matter(task).locator(`.pia-bunny-task[data-task-id="${task.id}"]`);
const header = (task) => matter(task).locator(':scope > summary');
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
const waitTask = (key, predicate) =>
  eventually(
    async () => {
      const task = (await state()).tasks.find((item) => item.id === created[key]?.taskId);
      return task && predicate(task) && task;
    },
    `${key} 未达到预期状态`,
    30_000,
  );
const waitIdle = (id) =>
  eventually(async () => (await view(id)).session.status === 'idle', '助理没有恢复空闲', 30_000);
async function dispatch(key, status, owner) {
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill(prompts[key]);
  await input.press('Enter');
  const task = await waitTask(key, (task) => task.status === status);
  await waitIdle(owner);
  return task;
}
const home = () => button('我的事项', panel()).click();
const visibleFile = (task, path) => matter(task).locator(`[data-file-path="${path}"]:visible`);
const label = (task, expected) =>
  eventually(
    async () => (await row(task).locator('.pia-bunny-state').innerText()).trim() === expected,
    `${task.title} 未显示 ${expected}`,
  );
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 840));
  await button('Doro助理').click();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  const a = await dispatch('A', 'done', owner);
  assert.equal(await matter(a).locator('.pia-completed').getAttribute('open'), null);
  await visibleFile(a, `${titles.A}.md`).waitFor();
  const b = await dispatch('B', 'running', owner);
  await label(b, '执行中');
  assert.ok(!(await row(b).innerText()).includes(goals.B));
  assert.equal(await row(b).locator('.pia-bunny-task-note').count(), 0);
  startPlan.resolve();
  await waitTask('B', (task) => task.status === 'running' && task.files.length > 0);
  await row(b)
    .getByText('计划 1/3 · ' + step, { exact: true })
    .waitFor();
  // The plan label and file card arrive in separate renderer updates.
  await visibleFile(b, titles.B + '.md').waitFor();
  assert.equal(await visibleFile(b, `${titles.B}.md`).count(), 1);
  assert.equal(await matter(b).locator('.pia-matter-tiles:visible').count(), 0);
  proof.checks.push('执行中从真实任务状态与本轮计划异步更新；原委派指令不出现在任务行，活动文件只显示一次');
  const c = await dispatch('C', 'waiting', owner);
  await label(c, '待回答');
  await row(c).getByText(question, { exact: true }).waitFor();
  assert.equal(new Set([a.matterId, b.matterId, c.matterId]).size, 3);
  await shot('01-ready');
  const tasks = { a, b, c };
  const filterSelect = page.locator('select[aria-label="筛选事项"]');
  const sortSelect = page.locator('select[aria-label="事项排序"]');
  const searchToggle = button('打开事项搜索');
  const findInput = panel().getByRole('searchbox', { name: '搜索事项', exact: true });
  const matterOrder = () =>
    panel()
      .locator('details[id^="matter-"]')
      .evaluateAll((nodes) => nodes.map((node) => node.id));
  const visibleKeys = async () => {
    const keys = [];
    for (const [key, task] of Object.entries(tasks)) if (await matter(task).isVisible()) keys.push(key);
    return keys;
  };
  const showsOnly = (expected) =>
    eventually(
      async () => {
        const keys = await visibleKeys();
        return keys.length === expected.length && expected.every((key) => keys.includes(key));
      },
      `筛选结果应仅为 ${expected.join(',') || '无'}`,
      10_000,
    );
  const openState = async (task) => (await matter(task).getAttribute('open')) !== null;
  const originalOpen = { a: await openState(a), b: await openState(b), c: await openState(c) };
  const groupButton = (name) => button(name, panel());
  const groupState = async (name) => groupButton(name).getAttribute('aria-expanded');
  const groupOf = (task) =>
    matter(task).evaluate((node) => {
      const id = node.getAttribute('aria-describedby');
      if (!id) return null;
      const owner = document.getElementById(id);
      if (!(owner instanceof HTMLButtonElement) || !owner.dataset.group) return null;
      return owner.getAttribute('aria-label');
    });
  await button('事项视图').click();
  await filterSelect.waitFor();
  const originalFilter = await filterSelect.inputValue();
  const originalSort = await sortSelect.inputValue();
  await showsOnly(['a', 'b', 'c']);
  const originalOrder = await matterOrder();
  const newestFirst = [c, b, a].map((task) => `matter-${task.matterId}`);
  assert.deepEqual(originalOrder, newestFirst);
  await eventually(
    async () => (await groupButton('有动态').count()) === 1 && (await groupButton('暂无动态').count()) === 1,
    '分组标题 button 的可访问名称应严格为有动态与暂无动态',
    10_000,
  );
  await eventually(
    async () =>
      (await groupState('有动态')) === 'true' &&
      (await groupState('暂无动态')) === 'true' &&
      (await groupOf(a)) === '暂无动态' &&
      (await groupOf(b)) === '有动态' &&
      (await groupOf(c)) === '有动态',
    '默认优先级下应有有动态（等待/执行）与暂无动态（已结束）两个分组',
    10_000,
  );
  await groupButton('暂无动态').click();
  await eventually(
    async () =>
      (await groupState('暂无动态')) === 'false' &&
      (await groupState('有动态')) === 'true' &&
      !(await matter(a).isVisible()) &&
      (await matter(b).isVisible()) &&
      (await matter(c).isVisible()),
    '折叠暂无动态应只隐藏已结束卡片 A',
    10_000,
  );
  await shot('01b-group-closed');
  await searchToggle.click();
  await findInput.waitFor();
  await eventually(
    async () => (await visibleKeys()).length === 3,
    '搜索时应忽略折叠分组显示全部命中事项',
    10_000,
  );
  await findInput.fill('晨间');
  await showsOnly(['a']);
  await shot('01c-search-closed-group');
  await findInput.press('Escape');
  await eventually(
    async () =>
      (await findInput.isVisible()) &&
      (await findInput.inputValue()) === '' &&
      (await searchToggle.getAttribute('aria-expanded')) === 'true' &&
      (await visibleKeys()).length === 3,
    '首个 Esc 应只清空搜索词并保留搜索与分组忽略',
    10_000,
  );
  await findInput.press('Escape');
  await findInput.waitFor({ state: 'hidden' });
  await eventually(
    async () =>
      (await searchToggle.getAttribute('aria-expanded')) === 'false' &&
      (await groupState('有动态')) === 'true' &&
      (await groupState('暂无动态')) === 'false' &&
      !(await matter(a).isVisible()) &&
      (await matter(b).isVisible()) &&
      (await matter(c).isVisible()),
    '第二个 Esc 应退出搜索并恢复暂无动态折叠偏好',
    10_000,
  );
  await shot('01d-groups-restored');
  await button('关闭我的事项').click();
  await panel().waitFor({ state: 'hidden' });
  await button('查看任务动态').click();
  await button('全部事项', panel()).waitFor();
  await button('全部事项', panel()).click();
  await groupButton('有动态').waitFor();
  await eventually(
    async () =>
      (await groupState('有动态')) === 'true' &&
      (await groupState('暂无动态')) === 'false' &&
      !(await matter(a).isVisible()) &&
      (await matter(b).isVisible()) &&
      (await matter(c).isVisible()),
    '重新打开后未保留分组折叠偏好',
    10_000,
  );
  await groupButton('暂无动态').click();
  await eventually(
    async () =>
      (await groupState('有动态')) === 'true' &&
      (await groupState('暂无动态')) === 'true' &&
      (await matter(a).isVisible()),
    '重新展开暂无动态分组失败',
    10_000,
  );
  for (const [key, task] of Object.entries(tasks))
    await eventually(
      async () => (await openState(task)) === originalOpen[key],
      `${key} 卡片折叠状态未在重新打开后保留`,
      10_000,
    );
  assert.equal(await matter(a).locator('.pia-completed').getAttribute('open'), null);
  await visibleFile(a, `${titles.A}.md`).waitFor();
  assert.equal(await visibleFile(b, `${titles.B}.md`).count(), 1);
  await row(c).getByText(question, { exact: true }).waitFor();
  assert.deepEqual(await matterOrder(), originalOrder);
  proof.checks.push(
    '默认优先级下有动态/暂无动态分组标题为严格可访问名称且独立 aria-expanded；折叠暂无动态只隐藏已结束卡片，搜索忽略分组可找到隐藏卡片，两次 Esc 退出恢复原组偏好；重新打开后分组偏好与卡片内素材、折叠状态保留',
  );
  for (const [option, expected] of [
    ['需处理', ['c']],
    ['执行中', ['b']],
    ['已结束', ['a']],
    ['有资料', ['a', 'b']],
  ]) {
    await filterSelect.selectOption({ label: option });
    await showsOnly(expected);
  }
  await filterSelect.selectOption({ label: '需处理' });
  await showsOnly(['c']);
  await shot('01c-filter-attention');
  await searchToggle.click();
  await findInput.waitFor();
  assert.equal(await findInput.inputValue(), '');
  await findInput.fill('晨间');
  await showsOnly([]);
  await shot('01d-filter-empty');
  await findInput.fill('预算');
  await showsOnly(['c']);
  await button('清除筛选').click();
  await eventually(
    async () =>
      (await findInput.inputValue()) === '' &&
      (await filterSelect.inputValue()) === originalFilter &&
      (await sortSelect.inputValue()) === originalSort,
    '清除筛选未恢复搜索、筛选与排序',
    10_000,
  );
  await showsOnly(['a', 'b', 'c']);
  await button('清空事项搜索').click();
  await findInput.waitFor({ state: 'hidden' });
  await eventually(
    async () => (await searchToggle.getAttribute('aria-expanded')) === 'false',
    '清空事项搜索未退出搜索',
    10_000,
  );
  await sortSelect.selectOption({ label: '最近创建' });
  await eventually(
    async () =>
      (await sortSelect.inputValue()) === 'created' &&
      JSON.stringify(await matterOrder()) === JSON.stringify(newestFirst),
    '最近创建未按创建时间倒序排列或选中值不正确',
    10_000,
  );
  assert.deepEqual(await matterOrder(), newestFirst);
  await shot('01e-sort-created');
  await sortSelect.selectOption({ value: originalSort });
  await eventually(
    async () =>
      (await sortSelect.inputValue()) === originalSort &&
      JSON.stringify(await matterOrder()) === JSON.stringify(originalOrder),
    '排序未恢复默认',
    10_000,
  );
  await filterSelect.selectOption({ label: '有资料' });
  await showsOnly(['a', 'b']);
  await button('全部收起').click();
  await eventually(
    async () => !(await openState(a)) && !(await openState(b)),
    '当前过滤可见的一级事项未全部收起',
    10_000,
  );
  await shot('01f-fold-collapsed');
  await button('全部展开').click();
  await eventually(
    async () => (await openState(a)) && (await openState(b)),
    '当前过滤可见的一级事项未全部展开',
    10_000,
  );
  await shot('01g-fold-expanded');
  await filterSelect.selectOption({ value: originalFilter });
  await showsOnly(['a', 'b', 'c']);
  assert.equal(await openState(c), originalOpen.c);
  for (const [key, task] of Object.entries(tasks)) {
    if ((await openState(task)) !== originalOpen[key]) await header(task).click();
  }
  for (const [key, task] of Object.entries(tasks))
    await eventually(
      async () => (await openState(task)) === originalOpen[key],
      `${key} 折叠状态未恢复`,
      10_000,
    );
  assert.equal(await filterSelect.inputValue(), originalFilter);
  assert.equal(await sortSelect.inputValue(), originalSort);
  proof.checks.push(
    '事项视图支持按需处理/执行中/已结束/有资料筛选，搜索与筛选取交并可清除；最近创建准确倒序且可恢复优先级，全部收起展开只影响当前可见事项，搜索退出恢复原折叠',
  );
  const tracking = button('查看任务动态');
  await eventually(
    async () => (await tracking.innerText()).includes('1 项待处理 · 1 项执行中'),
    '底栏状态须与任务动态一致',
  );
  const draft = page.getByRole('textbox', { name: '输入消息', exact: true });
  await draft.fill('先保留这一行。');
  await button('关闭我的事项').click();
  await panel().waitFor({ state: 'hidden' });
  await tracking.click();
  await button('全部事项', panel()).waitFor();
  await panel().getByRole('list', { name: '当前动态' }).waitFor();
  assert.equal(await draft.inputValue(), '先保留这一行。');
  await shot('01b-activity');
  await button('全部事项', panel()).click();
  await draft.fill('');
  proof.checks.push('从收起工作台的输入栏直达当前任务动态，保留草稿');
  for (const task of [a, b, c]) await header(task).click();
  await header(a).getByText('1 已完成', { exact: true }).waitFor();
  await header(b).getByText('1 执行中', { exact: true }).waitFor();
  await button('1 待回答', header(c)).waitFor();
  await shot('02-folded');
  await button('查看事项资料 ' + topics.A, header(a)).click();
  await panel().getByRole('tabpanel', { name: '事项资料' }).waitFor();
  await button('返回我的事项', panel()).click();
  await header(a).click();
  await matter(a).locator('.pia-completed > summary').click();
  await label(a, '已完成');
  assert.equal(await visibleFile(a, `${titles.A}.md`).count(), 1);
  await row(a).hover();
  await button('更多文件操作：' + titles.A + ' · ' + titles.A + '.md', row(a)).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '引用到对话框', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(
    await page.evaluate(() => document.activeElement.getAttribute('aria-label')),
    '更多文件操作：' + titles.A + ' · ' + titles.A + '.md',
  );
  proof.checks.push('折叠事项显示各类状态和资料入口；展开已结束后文件不重复，原文件菜单可使用键盘');
  await page.evaluate(() => window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark' } } }));
  await eventually(async () => (await state()).settings.desktop?.theme === 'dark', '深色主题未生效');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1000, 720));
  await header(c).click();
  const questionNote = row(c).locator('.pia-bunny-task-note');
  await questionNote.waitFor();
  assert.ok(
    await questionNote.evaluate(
      (el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
    ),
    '长问题被截断',
  );
  await shot('03-dark-narrow');
  await eventually(
    async () =>
      (await groupOf(a)) === '暂无动态' && (await groupOf(b)) === '有动态' && (await groupOf(c)) === '有动态',
    '回答前等待/执行中的事项应位于有动态分组',
    10_000,
  );
  await button('待回答 · ' + titles.C, row(c)).click();
  await panel()
    .getByRole('textbox', { name: '侧栏输入消息 · ' + titles.C, exact: true })
    .waitFor();
  await button(answer, panel()).click();
  await home();
  await waitTask('C', (task) => task.status === 'done');
  await waitIdle(owner);
  await eventually(
    async () => !(await row(c).isVisible()) && (await visibleFile(c, `${titles.C}.md`).isVisible()),
    '回答完成后任务行未进入已结束折叠组或成果卡不可见',
    10_000,
  );
  assert.equal(await row(c).isVisible(), false);
  await visibleFile(c, `${titles.C}.md`).waitFor();
  await eventually(
    async () =>
      (await groupOf(a)) === '暂无动态' &&
      (await groupOf(b)) === '有动态' &&
      (await groupOf(c)) === '暂无动态',
    '任务 C 完成后未由有动态移入暂无动态分组',
    10_000,
  );
  await shot('03b-answer-folded');
  await header(b).locator('strong').click();
  await eventually(
    async () => (await matter(b).getAttribute('open')) !== null && (await row(b).isVisible()),
    '点击事项标题后应该展开任务',
  );
  finishB.resolve();
  await waitTask('B', (task) => task.status === 'review');
  await label(b, '待核验');
  await eventually(async () => (await groupOf(b)) === '有动态', '待核验任务 B 应仍位于有动态分组', 10_000);
  assert.equal(await row(b).locator('.pia-bunny-task-note').count(), 0);
  assert.equal(await visibleFile(b, `${titles.B}.md`).count(), 1);
  await shot('04-review');
  reviewB.resolve();
  await waitTask('B', (task) => task.status === 'done');
  await waitIdle(owner);
  await eventually(async () => !(await row(b).isVisible()), '完成后没有进入已结束折叠组');
  await visibleFile(b, `${titles.B}.md`).waitFor();
  await eventually(
    async () =>
      (await groupOf(a)) === '暂无动态' &&
      (await groupOf(b)) === '暂无动态' &&
      (await groupOf(c)) === '暂无动态',
    '任务 B 完成后未由有动态移入暂无动态分组',
    10_000,
  );
  await tracking.waitFor({ state: 'hidden' });
  await shot('05-completed');
  proof.checks.push('深色窄窗完整展示长问题，一键进入回答；执行→待核验→已完成及资料位置随真实状态刷新');
  // Search completed delivery filenames and task titles, hit counts, Escape clearing/closing, and fold restore.
  await eventually(
    async () => (await openState(a)) && (await openState(b)) && (await openState(c)),
    '新检查前事项未处于展开状态',
    10_000,
  );
  assert.equal(await row(a).isVisible(), true);
  await header(a).click();
  await eventually(async () => !(await openState(a)), '搜索前收起事项 A 失败', 10_000);
  const hits = panel().locator('.pia-search-hits');
  const hitCount = (count) =>
    eventually(
      async () => (await hits.innerText()).trim() === `命中 ${count} 个事项`,
      `搜索命中数应为 ${count}`,
      10_000,
    );
  await searchToggle.click();
  await findInput.waitFor();
  await hitCount(3);
  await findInput.fill('.md');
  await showsOnly(['a', 'b', 'c']);
  await hitCount(3);
  await findInput.fill(titles.B);
  await showsOnly(['b']);
  await hitCount(1);
  await shot('06-search-title');
  await findInput.fill(`${titles.A}.md`);
  await showsOnly(['a']);
  await hitCount(1);
  await eventually(async () => await openState(a), '搜索命中时未展开对应事项', 10_000);
  await visibleFile(a, `${titles.A}.md`).first().waitFor();
  await shot('06b-search-file');
  await findInput.press('Escape');
  await eventually(
    async () =>
      (await findInput.isVisible()) &&
      (await findInput.inputValue()) === '' &&
      (await searchToggle.getAttribute('aria-expanded')) === 'true',
    '第一个 Esc 应只清空搜索词并保留搜索',
    10_000,
  );
  await showsOnly(['a', 'b', 'c']);
  await hitCount(3);
  await shot('06c-search-cleared');
  await findInput.press('Escape');
  await findInput.waitFor({ state: 'hidden' });
  await eventually(
    async () => (await searchToggle.getAttribute('aria-expanded')) === 'false' && !(await openState(a)),
    '第二个 Esc 应退出搜索并还原搜索前折叠',
    10_000,
  );
  assert.equal(await hits.count(), 0);
  await shot('06d-search-exit');
  await header(a).click();
  await eventually(async () => await openState(a), '搜索退出后重新展开事项 A 失败', 10_000);
  await row(a).waitFor();
  assert.equal(await filterSelect.inputValue(), originalFilter);
  assert.equal(await sortSelect.inputValue(), originalSort);
  proof.checks.push(
    '搜索命中任务标题与已结束交付文件名并显示命中数；首个 Esc 清词、第二个 Esc 关闭搜索，退出后还原原折叠',
  );
  // Continue conversation from the row menu; verify focus, placeholder, per-task drafts, and cleanup.
  const threadSection = (task) =>
    page.locator(`section.pia-task-thread[aria-label="任务对话 ${task.title}"]`);
  const sideInput = (task) =>
    threadSection(task).getByRole('textbox', { name: '侧栏输入消息 · ' + task.title, exact: true });
  const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  const requestsBefore = server.requests.length;
  await row(a).hover();
  await row(a)
    .locator(`button[title="任务操作"], button[aria-label="任务操作：${titles.A}"]`)
    .first()
    .click();
  await page.getByRole('menuitem', { name: '继续对话', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '继续对话', exact: true }).click();
  await threadSection(a).waitFor();
  assert.equal(await button('切换到任务对话 ' + titles.A).getAttribute('aria-pressed'), 'true');
  const inputA = sideInput(a);
  await inputA.waitFor();
  await eventually(
    async () => (await focusedLabel()) === '侧栏输入消息 · ' + titles.A,
    '继续对话未聚焦任务 A 的侧栏输入框',
    10_000,
  );
  assert.equal(await inputA.getAttribute('placeholder'), '补充给这个任务…');
  const draftA = '给晨间简报的补充草稿。';
  await inputA.fill(draftA);
  await shot('07-thread-draft');
  await home();
  await eventually(async () => (await threadSection(a).count()) === 0, '返回主页后任务 A 对话未收起', 10_000);
  const completedB = matter(b).locator('.pia-completed');
  if ((await completedB.getAttribute('open')) === null) await completedB.locator(':scope > summary').click();
  await row(b).waitFor({ state: 'visible' });
  await button('补充给任务 ' + titles.B, row(b)).click();
  await threadSection(b).waitFor();
  assert.equal(await button('切换到任务对话 ' + titles.B).getAttribute('aria-pressed'), 'true');
  const inputB = sideInput(b);
  await inputB.waitFor();
  await eventually(
    async () => (await focusedLabel()) === '侧栏输入消息 · ' + titles.B,
    '补充未聚焦任务 B 的侧栏输入框',
    10_000,
  );
  assert.equal(await inputB.getAttribute('placeholder'), '补充给这个任务…');
  assert.equal(await inputB.inputValue(), '');
  const draftB = '给项目核查的补充草稿。';
  await inputB.fill(draftB);
  await shot('07b-supplement-other');
  await button('切换到任务对话 ' + titles.A).click();
  await threadSection(a).waitFor();
  await eventually(
    async () => (await inputA.inputValue()) === draftA && draftA !== draftB,
    '返回任务 A 后草稿未保留或混入其他任务草稿',
    10_000,
  );
  await inputA.fill('');
  await eventually(async () => (await inputA.inputValue()) === '', '任务 A 草稿未清空', 10_000);
  await button('切换到任务对话 ' + titles.B).click();
  await threadSection(b).waitFor();
  await eventually(async () => (await inputB.inputValue()) === draftB, '任务 B 草稿未保留', 10_000);
  await inputB.fill('');
  await eventually(async () => (await inputB.inputValue()) === '', '任务 B 草稿未清空', 10_000);
  await button('关闭任务标签 ' + titles.B).click();
  await button('关闭任务标签 ' + titles.A).click();
  await eventually(
    async () =>
      (await page.getByRole('button', { name: '关闭任务标签 ' + titles.A, exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: '关闭任务标签 ' + titles.B, exact: true }).count()) === 0,
    '新增任务标签未关闭',
    10_000,
  );
  await home();
  await eventually(
    async () => (await button('我的事项', panel()).getAttribute('aria-pressed')) === 'true',
    '清空草稿后未返回主页',
    10_000,
  );
  if ((await completedB.getAttribute('open')) !== null) await completedB.locator(':scope > summary').click();
  await eventually(async () => !(await row(b).isVisible()), '任务 B 已结束折叠组未恢复', 10_000);
  assert.equal(await filterSelect.inputValue(), originalFilter);
  assert.equal(await sortSelect.inputValue(), originalSort);
  assert.equal(server.requests.length, requestsBefore);
  await shot('07c-thread-restored');
  proof.checks.push(
    '任务行「继续对话」打开任务标签并聚焦对应侧栏输入框，补充给这个任务占位与草稿按任务隔离；返回、切换确认不串并在清空后恢复原状态，未发送消息',
  );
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
