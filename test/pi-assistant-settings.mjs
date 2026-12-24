import assert from 'node:assert/strict';
import { join, resolve, dirname } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  fixture,
  isolatedApp,
  repo,
  tool,
  lastUser,
  toolNames,
  eventually,
  model,
} from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'assistant-settings');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  packaged: !!exe,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  steps: [],
  errors: [],
  requests: [],
};
const filenames = ['邀请.md', '议程.md'];
const value = ['本周读书会，欢迎报名。', '导读 10 分钟，讨论 20 分钟。'];
const ordinary = await fixture(() => '普通会话收到。');
const worker = await fixture((body) => {
  if (!toolNames(body).includes('write')) return '连接通过';
  const last = body.messages.at(-1);
  if (lastUser(body).includes('再核实')) return '两项时长合计 30 分钟。';
  const step = last.role === 'tool' ? (last.tool_call_id === 'a' ? 1 : 2) : 0;
  if (step === 2) return '已完成邀请和议程。';
  return tool('write', { path: filenames[step], content: value[step] }, step ? 'b' : 'a');
}, 'Friend-Worker');
const manager = await fixture((body) => {
  const user = lastUser(body),
    last = body.messages.at(-1);
  if (!toolNames(body).includes('task_create')) return '连接通过';
  if (user.includes('[Friend 任务事件]')) {
    const taskId = user.match(/"taskId":"([^"]+)"/)[1];
    if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'inspect');
    if (last.tool_call_id === 'inspect')
      return tool(
        'task_review',
        { taskId, runId: JSON.parse(last.content).runId, verdict: 'done', summary: '读书会资料已核对。' },
        'review',
      );
    return '两份读书会资料都已核对。';
  }
  if (user.includes('请核对这一份')) return '引用的是报名邀请。';
  if (user.includes('新任务测试')) {
    if (last.role === 'tool') return '已经按新设置安排。';
    return tool('task_create', { title: '独立核算', goal: '核实读书会人数。' }, 'new-task');
  }
  if (last.role === 'tool') return '已派发读书会资料。';
  return tool(
    'task_create',
    { title: '读书会资料', topic: '青榆读书会', goal: '请准备报名邀请和议程两份文件。' },
    'dispatch',
  );
}, 'Friend-Planner');
const client = await isolatedApp(ordinary, exe);
let app, page;
const b = (name) => page.getByRole('button', { name, exact: true });
const sel = (name) => page.getByRole('combobox', { name, exact: true });
const sw = (name) => page.getByRole('switch', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const owner = async () => {
  const s = await state();
  return s.sessions.find((t) => t.id === s.assistantId);
};
const shot = async (label) => {
  await page.screenshot({ path: join(out, label + '.png'), animations: 'disabled', scale: 'css' });
  proof.steps.push(label);
};
const launch = async () => {
  ({ app, page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await page.locator('textarea[aria-label="输入消息"]').first().waitFor();
  await app.evaluate(({ shell }) => {
    shell.showItemInFolder = (path) => {
      globalThis.revealed = path;
    };
  });
};
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
const waitTask = async (title, runs = 1) =>
  eventually(
    async () => {
      const s = await state();
      const task = s.tasks.find((t) => t.title === title && t.status === 'done' && t.runs.length >= runs);
      return task && s.sessions.find((t) => t.id === s.assistantId)?.status === 'idle' && task;
    },
    '等待助理核验 ' + title,
    27000,
  );
async function select(label, v) {
  if (label === '模型模式') {
    await sel(label).selectOption(v);
    return eventually(async () => (await sel(label).inputValue()) === v, '设置未生效 ' + label);
  }
  const effort = label.endsWith('思考模式');
  const role = label.replace('思考模式', '');
  await b(role).click();
  if (effort) {
    const range = page.getByRole('slider', { name: '推理等级' });
    await range.waitFor();
    await range.press(v === 'low' ? 'ArrowLeft' : 'ArrowRight');
  } else {
    await page.locator('.pi-choose-profile').click();
    await page.locator('[role="option"][data-profile-id="' + v + '"]').click();
  }
  await eventually(async () => {
    const record = await owner();
    const binding =
      role === '任务模型'
        ? record.assignmentModel
        : { profileId: record.profileId, choice: record.thinkingChoice };
    return (effort ? binding.choice : binding.profileId) === v;
  }, '设置未生效 ' + label);
  await page.locator('.pmp-quick').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.pmp-panel').waitFor({ state: 'hidden' });
}
async function toggle(label, on) {
  await sw(label).click();
  await eventually(
    async () => (await sw(label).getAttribute('aria-checked')) === String(on),
    '布局未保存 ' + label,
  );
}
const tasksToggle = '在左侧栏显示助理任务',
  collapse = '进入助理时收起左侧栏';
try {
  await launch();
  await send('普通会话测试');
  await page.getByText('普通会话收到。', { exact: true }).waitFor();
  const initial = (await state()).sessions.find((s) => s.kind === 'chat');
  for (const [server, name] of [
    [manager, 'Friend-Planner'],
    [worker, 'Friend-Worker'],
  ]) {
    await act({
      type: 'model',
      op: 'testAndSave',
      model: name,
      baseUrl: server.origin + '/v1',
      apiKey: 'friend-pi-desktop-fixture-key',
      provider: 'openai-compatible',
      api: 'openai-completions',
      thinkingMode: 'reasoning-effort',
      reasoningEffort: 'medium',
    });
  }
  const { profiles } = (await state()).settings;
  const plan = profiles.find((p) => p.model === 'Friend-Planner'),
    work = profiles.find((p) => p.model === 'Friend-Worker');
  assert.ok(plan && work && plan.status === 'passed' && work.status === 'passed');
  await b('Doro助理').click();
  await input().fill('助理草稿，暂不发送。');
  await b('助理设置').click();
  await sel('模型模式').waitFor();
  assert.equal(await sel('模型模式').inputValue(), 'shared');
  assert.equal(await sw(collapse).getAttribute('aria-checked'), 'true');
  assert.equal(await sw(tasksToggle).getAttribute('aria-checked'), 'false');
  await shot('01-defaults');
  await select('助理模型', plan.id);
  await select('助理模型思考模式', 'high');
  await select('模型模式', 'custom');
  await select('任务模型', work.id);
  await select('任务模型思考模式', 'low');
  await shot('02-models');
  await toggle(collapse, false);
  await b('收起侧栏').waitFor();
  await toggle(tasksToggle, true);
  await shot('03-layout');
  await b('管理模型').click();
  await page.getByRole('heading', { name: '模型', exact: true, level: 1 }).waitFor();
  await page.keyboard.press('Escape');
  await b('任务模型').waitFor();
  assert.equal(await input().inputValue(), '助理草稿，暂不发送。');
  await b('关闭助理设置').click();
  await send('把读书会资料交给一个普通会话完成。');
  const t = await waitTask('读书会资料');
  const existing = await view(t.sessionId);
  const aid = (await owner()).id;
  assert.equal(existing.session.profileId, work.id);
  assert.equal(existing.session.thinkingChoice, 'low');
  assert.equal((await owner()).profileId, plan.id);
  assert.equal((await owner()).thinkingChoice, 'high');
  assert.equal(t.files.length, 2);
  const row = page.locator('[data-session-id="' + t.sessionId + '"]');
  const group = page.locator('.pi-matter-group button[title="青榆读书会"]');
  await group.waitFor();
  if ((await group.getAttribute('aria-expanded')) === 'false') await group.click();
  await row.waitFor();
  await shot('04-delivery');
  await b('任务动态').click();
  await page.getByRole('list', { name: '最近更新' }).getByText('读书会资料', { exact: true }).waitFor();
  await shot('04a-recent');
  await b('从动态打开任务 读书会资料').click();
  await page.getByRole('textbox', { name: '侧栏输入消息 · 读书会资料' }).waitFor();
  await b('我的事项').click();
  await b('任务动态').click();
  await b('助理设置').click();
  await toggle(tasksToggle, false);
  await row.waitFor({ state: 'hidden' });
  await select('模型模式', 'shared');
  assert.equal((await owner()).assignmentModel, undefined);
  assert.equal((await view(t.sessionId)).session.profileId, work.id);
  await b('关闭助理设置').click();
  await b('打开任务对话 读书会资料').last().click();
  const side = page.getByRole('textbox', { name: '侧栏输入消息 · 读书会资料' });
  await side.fill('再核实总时长，不修改文件。');
  await side.press('Enter');
  await waitTask('读书会资料', 2);
  await b('我的事项').click();
  const tile = page.locator('.pia-matter-tile').filter({ hasText: filenames[0] });
  await tile.hover();
  await tile.locator('summary').click();
  await tile.getByRole('button', { name: '预览', exact: true }).waitFor();
  await shot('05-menu');
  await tile.getByRole('button', { name: '打开所在文件夹' }).click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.revealed)) === join(t.workspace, filenames[0]),
    'Finder 定位错误',
  );
  await input().fill('请核对这一份');
  await tile.hover();
  await tile.locator('summary').click();
  await tile.getByRole('button', { name: '引用到对话框' }).click();
  await page.locator('.pi-task-reference').filter({ hasText: filenames[0] }).waitFor();
  assert.equal(await input().inputValue(), '请核对这一份');
  await shot('06-quote');
  assert.ok(t.workspace.startsWith(client.root + '/'));
  writeFileSync(join(t.workspace, filenames[0]), '文件已被后续修改。');
  const chosen = t.files.find((f) => f.path === filenames[0]);
  await assert.rejects(
    act({
      type: 'send',
      id: aid,
      text: '错误版本',
      taskId: t.id,
      fileRef: { sessionId: t.sessionId, path: filenames[1], version: chosen.version },
    }),
    /不匹配/,
  );
  await input().press('Enter');
  const refReq = await manager.waitFor((body) => lastUser(body).includes('请核对这一份'), '引用未发送');
  assert.ok(lastUser(refReq.body).includes(value[0]));
  assert.ok(
    !lastUser(refReq.body).includes('文件已被后续修改。') && !lastUser(refReq.body).includes(value[1]),
  );
  await page.getByText('引用的是报名邀请。', { exact: true }).waitFor();
  const sent = (await view(aid)).messages.findLast((m) => m.role === 'user');
  assert.equal(sent.taskReference.file.version, chosen.version);
  assert.equal(sent.materials[0].text, value[0]);
  await shot('07-quoted');
  await send('新任务测试');
  const second = await waitTask('独立核算');
  assert.equal((await view(second.sessionId)).session.profileId, plan.id);
  assert.equal((await view(second.sessionId)).session.thinkingChoice, 'high');
  await b('助理设置').click();
  await select('模型模式', 'custom');
  await select('任务模型', work.id);
  await select('任务模型思考模式', 'low');
  const after = await state();
  assert.equal(after.sessions.find((s) => s.id === initial.id).profileId, 'environment');
  assert.equal(after.settings.profiles.find((p) => p.active).id, 'environment');
  for (const [endpoint, name, effort] of [
    [manager, 'Friend-Planner', 'high'],
    [worker, 'Friend-Worker', 'low'],
  ]) {
    const req = endpoint.requests.filter((x) => x.body.tools?.length);
    assert.ok(req.length >= 2);
    for (const { body } of req) {
      assert.equal(body.model, name);
      assert.equal(body.reasoning_effort, effort);
    }
    proof.requests.push({ model: name, effort, count: req.length });
  }
  assert.ok(ordinary.requests.every((x) => x.body.model === model));
  assert.ok(worker.requests.some((x) => lastUser(x.body).includes('再核实')));
  assert.ok(
    manager.requests.some(
      (x) => !toolNames(x.body).includes('task_create') && lastUser(x.body).includes('核实读书会人数'),
    ),
  );
  await client.closeWindow();
  await launch();
  if ((await b('助理设置').count()) === 0) await b('Doro助理').click();
  await b('助理设置').click();
  const reloaded = await owner();
  assert.equal(reloaded.id, aid);
  assert.equal(reloaded.assignmentModel.profileId, work.id);
  assert.equal(reloaded.assignmentModel.choice, 'low');
  assert.equal(await sel('模型模式').inputValue(), 'custom');
  assert.equal(await sw(collapse).getAttribute('aria-checked'), 'false');
  assert.equal(await sw(tasksToggle).getAttribute('aria-checked'), 'false');
  await shot('08-restarted');
  await assert.rejects(
    act({ type: 'assignmentModel', id: aid, binding: { profileId: work.id, model: work.model } }),
    /解锁/,
  );
  await b('解锁任务模型 · Friend-Worker').click();
  await eventually(
    async () => !(await state()).settings.profiles.find((p) => p.id === work.id).locked,
    '独立解锁任务模型失败',
  );
  assert.equal((await state()).settings.profiles.find((p) => p.id === plan.id).locked, true);
  await b('解锁助理模型 · Friend-Planner').click();
  await eventually(
    async () => !(await state()).settings.profiles.find((p) => p.id === plan.id).locked,
    '独立解锁助理模型失败',
  );
  await assert.rejects(act({ type: 'assignmentModel', id: initial.id, binding: null }), /助理已变化/);
  await act({ type: 'model', op: 'remove', profileId: work.id });
  await assert.rejects(
    act({ type: 'assignmentModel', id: aid, binding: { profileId: work.id, model: work.model } }),
    /变更/,
  );
  await b('任务模型').getByText('型号已变更，请重选').waitFor();
  await select('模型模式', 'shared');
  assert.equal((await owner()).assignmentModel, undefined);
  assert.deepEqual(proof.errors, []);
  for (const s of [worker, manager, ordinary]) assert.deepEqual(s.errors, []);
  proof.passed = true;
  console.log(
    'PASS independent Pi model bindings, role efforts, continuity, immutable file quote, layout and restart',
    proof.requests,
  );
} catch (error) {
  proof.failure = String(error);
  await shot('failed').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await Promise.all([worker, manager, ordinary].map((s) => s.close()));
}
