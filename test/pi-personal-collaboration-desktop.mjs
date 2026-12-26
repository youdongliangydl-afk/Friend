// Run against a built, isolated Electron client with a loopback-only model.
// node test/pi-personal-collaboration-desktop.mjs [absolute packaged executable]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'personal-collaboration');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = {
  passed: false, sourceSha256, usesRealServices: false, checks: [], screenshots: [],
  timeline: [], recalls: {}, errors: [],
};
const oldMatter = '上周报表核对';
const oldWork = '核验上周报表';
const oldMarker = 'R5_OLD_RECIPIENT_DO_NOT_REUSE';
const candidateTitle = '报表项目授权入口';
const otherTitle = '同名报表项目对照';
const oldFile = '上周报表.md';
const draftFile = '本周本地草稿.md';
const currentRecipient = 'R5_CURRENT_RECIPIENT';
const attempts = {
  applied: '本周报表草稿 R5_APPLIED',
  corrected: '更正格式后 R5_CORRECTED',
  otherProject: '同名项目对照 R5_OTHER_PROJECT',
  disabled: '停用范本以后 R5_DISABLED',
  forgotten: '已忘记偏好 R5_FORGOTTEN',
  regranted: '撤权并重新授权以后 R5_REGRANTED',
};
const lookupTool = 'doro_task_template';
const model = await fixture((body, index) => {
  const user = lastUser(body);
  const last = body.messages.at(-1);
  const call = last?.role === 'tool' ? last.tool_call_id : '';
  const latestResult = () => JSON.parse(toolText(body).at(-1));
  if (toolNames(body).includes('task_create')) {
    if (user.includes('[Friend 任务事件]')) {
      const taskId = user.match(/"taskId":"([^"]+)"/)?.[1];
      if (!taskId) throw Error('任务事件缺少当前分工 ID');
      if (call.startsWith('r5_inspect_')) {
        const task = latestResult();
        if (task.status !== 'review') return '已核对当前状态。';
        return tool('task_review', {
          taskId, runId: task.runId, verdict: 'done', summary: '已检查隔离工作区中实际产生的文件。',
        }, 'r5_review_' + index);
      }
      if (call.startsWith('r5_review_')) return '已从本轮记录核对隔离文件。';
      return tool('task_inspect', { taskId }, 'r5_inspect_' + index);
    }
    if (user.includes(oldMatter)) {
      return call.startsWith('r5_old_create_') ? '已委派上周报表核查。' : tool('task_create', {
        title: oldWork,
        goal: 'R5_OLD_WORKER 准备上周历史样例，只存本地文件。' + oldMarker,
        agentId: 'verifier',
      }, 'r5_old_create_' + index);
    }
    const attempt = Object.keys(attempts).find((key) => user.includes(attempts[key]));
    if (attempt) {
      if (call.startsWith('r5_current_create_')) return '已安排本次本地草稿。';
      if (!call.startsWith('r5_template_'))
        return tool(lookupTool, { kind: 'report' }, 'r5_template_' + index);
      const result = latestResult();
      proof.recalls[attempt] = result;
      if (attempt !== 'applied') return result.found ? '已读取当前范本。' : '当前没有可用范本。';
      assert.equal(result.found, true);
      assert.match(result.template.reason, /同一项目/);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(oldMarker));
      return tool('task_create', {
        title: '准备本周本地草稿',
        goal: 'R5_CURRENT_WORKER 只存本次本地草稿。' + JSON.stringify({
          recipient: currentRecipient, channel: '本地草稿',
        }),
      }, 'r5_current_create_' + index);
    }
    return '等待本次隔离测试。';
  }
  assert.ok(!toolNames(body).includes(lookupTool), '执行分工不能调用个人范本查询');
  if (user.includes('R5_OLD_WORKER')) {
    if (call.startsWith('r5_old_write_')) return '上周的隔离样例已经生成。';
    return tool('write', { path: oldFile, content: '# 上周报表\n' + oldMarker }, 'r5_old_write_' + index);
  }
  if (user.includes('R5_CURRENT_WORKER')) {
    if (call.startsWith('r5_current_write_')) return '本次本地草稿已经生成。';
    const input = JSON.parse(user.match(/R5_CURRENT_WORKER 只存本次本地草稿。(\{[^\n]+\})/)?.[1] ?? '{}');
    assert.deepEqual(input, { recipient: currentRecipient, channel: '本地草稿' });
    const facts = body.messages.map(textOf).join('\n');
    assert.doesNotMatch(facts, new RegExp(oldMarker));
    const sections = JSON.parse(facts.match(/按以下栏目顺序组织 (\[[^\n]+?\])。/)?.[1] ?? 'null');
    assert.deepEqual(sections, ['结论', '进展', '风险与后续'], '栏目必须来自本次实际派工上下文');
    const content = sections.map((section) => '## ' + section).join('\n') +
      '\n' + input.recipient + '\n' + input.channel + '\n';
    return tool('write', { path: draftFile, content }, 'r5_current_write_' + index);
  }
  return '隔离工作区。';
});
const client = await isolatedApp(model, executable, { hidden: true });
const secondProject = join(client.root, '对照目录', 'workspace');
mkdirSync(secondProject, { recursive: true });

let app, page, owner, projectId, stage = '启动';
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const act = (request) => page.evaluate((data) => window.friendPi.act(data), request);
const board = (request) => page.evaluate((data) => window.friendPi.personalTasks(data), { ...request, ownerId: owner });
const collaboration = (request) => page.evaluate(
  (data) => window.friendPi.personalCollaboration(data), { ownerId: owner, ...request },
);
const sessionView = () => page.evaluate((id) => window.friendPi.view(id), owner);
const visible = (locator) => locator.filter({ visible: true }).first();
const button = (label, root = page) => visible(root.getByRole('button', { name: label, exact: true }));
const panel = () => page.locator('.pi-collaboration');
const scope = () => page.locator('.pi-aux-section').filter({ has: page.getByText('可见范围', { exact: true }) });
const scopeSwitch = () => scope().locator('li').filter({
  has: page.getByText(candidateTitle, { exact: true }),
}).getByRole('switch', { name: '允许助理只读查看本项目状态' });
const projectGrant = () => page.evaluate((id) => window.friendPi.localDesk({ op: 'read', sessionId: id }), projectId);
async function mainMode(name) {
  const item = visible(page.getByRole('button', { name, exact: true }).or(page.getByRole('menuitem', { name, exact: true })));
  if (!await item.count()) {
    const trigger = visible(page.getByRole('button', { name: /选择工作模式|切换工作区|切换产品模式/ }));
    if (await trigger.count()) await trigger.click();
  }
  await item.click();
}

async function openBoard() {
  await button('任务面板').click();
  await page.getByRole('heading', { name: '任务面板', exact: true }).waitFor();
  if ((await panel().getAttribute('open')) === null) await panel().locator(':scope > summary').click();
  await panel().getByRole('heading', { name: '办事范本', exact: true }).waitFor();
}

async function setProjectGrant(enabled) {
  if ((await scope().getAttribute('open')) === null) await scope().locator(':scope > summary').click();
  const control = scopeSwitch();
  await control.waitFor();
  if (await control.isChecked() !== enabled) await control.click();
  await eventually(async () => await control.isChecked() === enabled,'授权开关未回显');
  await eventually(async () => (await projectGrant()).projectAllowed === enabled, '项目授权状态未生效');
}

async function start() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.setViewportSize({ width: 1200, height: 900 });
  await mainMode('Personal Agent');
  owner = await eventually(async () => (await snapshot()).assistantId, '个人助理尚未初始化');
}

async function capture(name) {
  await page.mouse.move(4, 4);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name + '.png');
}

async function step(name, operation) {
  stage = name;
  await operation();
  proof.checks.push(name);
}

const waitIdle = () => eventually(async () => (await sessionView()).session.status === 'idle', '等待主助理空闲', 30_000);
const waitCompleted = (itemId) => eventually(async () => {
  const result = await board({ op: 'detail', itemId });
  return result.item.phase === 'done' && result;
}, '事项尚未在 Personal 面板真实结案', 45_000);
const dispatch = (title, workspace, goal) => act({
  type: 'createMatter', id: owner, title, requestId: randomUUID(), projects: [workspace], files: [],
  goal, dispatch: true,
});

async function query(attempt, workspace = client.workspace) {
  await waitIdle();
  const { id } = await dispatch(
    attempts[attempt], workspace, '请整理本周周报，只在本地准备草稿，收件人标记使用 ' + currentRecipient,
  );
  await eventually(() => proof.recalls[attempt], '没有本次实际查询工具回执', 30_000);
  if (attempt !== 'applied') await waitIdle();
  return id;
}

try {
  await start();
  await step('建立隔离的同名项目与一份经主助理核验的历史来源', async () => {
    await app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.shift()] });
    }, [client.workspace, secondProject]);
    projectId = (await act({ type: 'new', choose: true, title: candidateTitle })).id;
    await act({ type: 'new', choose: true, title: otherTitle });
    await waitIdle();
    const { id } = await dispatch(oldMatter, client.workspace, '核对上周独立样例 ' + oldMarker);
    const completed = await waitCompleted(id);
    assert.match(readFileSync(join(client.workspace, oldFile), 'utf8'), new RegExp(oldMarker));
    const history = completed.executions[0];
    assert.ok(history?.files?.some((file) => file.path === oldFile && file.version));
    proof.timeline.push({ sourceMatterId: id, sourceTaskId: history.taskId, sourceSessionId: history.sessionId });
    await waitIdle();
  });

  await step('通过面板授权和确认可追溯的格式偏好', async () => {
    await openBoard();
    assert.equal((await collaboration({ op: 'read' })).sources.length, 0);
    await setProjectGrant(true);
    await button('新建范本', panel()).click();
    const source = (await collaboration({ op: 'read' })).sources[0];
    assert.equal(source.matterTitle, oldMatter);
    assert.equal(source.role, 'Verifier');
    await panel().getByLabel('已完成的来源').selectOption(source.token);
    await button('保存范本', panel()).click();
    await panel().getByRole('button', { name: /查看来源.*上周报表核对/ }).waitFor();
    const saved = (await collaboration({ op: 'read' })).templates[0];
    assert.ok(saved.enabled);
    assert.equal(saved.source.runId, source.runId);
    assert.equal(saved.layout, 'summary-first');
    await button('标记已查看', panel()).click();
    await eventually(async () => (await collaboration({ op: 'read' })).lastSeen, '查看标记没有持久化');
    await capture('01-来源与已确认格式');
  });

  await step('同项目后续事项实际采用格式，收件人与交付保持本次要求', async () => {
    await button('主对话').click();
    const id = await query('applied');
    const completed = await waitCompleted(id);
    await waitIdle();
    assert.equal(completed.executions[0]?.files?.some((file) => file.path === draftFile && file.version), true);
    const draft = readFileSync(join(client.workspace, draftFile), 'utf8');
    assert.deepEqual(draft.split('\n').filter((line) => line.startsWith('## ')), ['## 结论', '## 进展', '## 风险与后续']);
    assert.match(draft, new RegExp(currentRecipient));
    assert.match(draft, /本地草稿/);
    assert.doesNotMatch(draft, new RegExp(oldMarker));
    await openBoard();
    const issues = panel().getByRole('region', { name: '上次查看后的变化' });
    await issues.getByRole('button', { name: new RegExp(attempts.applied) }).waitFor();
    await panel().getByText(/最近读取/).waitFor();
    const used = (await collaboration({ op: 'read' })).templates[0];
    assert.equal(used.lastRead.matterId, id);
    assert.equal(used.uses.length, 1);
    assert.equal(used.uses[0].matterId, id);
    assert.equal(used.uses[0].revision, used.revision);
    assert.deepEqual(used.uses[0].sections, ['结论', '进展', '风险与后续']);
    await issues.getByRole('button', { name: /范本来自.*上周报表核对/ }).waitFor();
    const history = panel().locator('.pi-collaboration-uses');
    await history.locator('summary').click();
    await history.getByRole('button', { name: /R5_APPLIED.*范本第 1 版/ }).waitFor();
    proof.timeline.push({ appliedMatterId: id, templateId: used.id, sourceRunId: used.source.runId, draft });
    await capture('02-回来查看变化与读取来源');
  });

  await step('纠正格式并重启，随后查询采用新版本', async () => {
    await button('修改范本', panel()).click();
    await panel().getByLabel('交付结构').selectOption('table');
    await panel().getByLabel('复用核验步骤').uncheck();
    await button('保存范本', panel()).click();
    await eventually(async () => (await collaboration({ op: 'read' })).templates[0]?.layout === 'table', '纠正未持久保存');
    const previousOwner = owner;
    await client.closeWindow();
    await start();
    assert.equal(owner, previousOwner);
    await openBoard();
    await panel().getByText(/进展报告 · 表格对照/).waitFor();
    assert.ok((await collaboration({ op: 'read' })).changes.some(({ title }) => title === attempts.applied));
    await query('corrected');
    assert.equal(proof.recalls.corrected.template.layout, 'table');
    assert.deepEqual(proof.recalls.corrected.template.checks, []);
    const corrected = (await collaboration({ op: 'read' })).templates[0];
    assert.equal(corrected.uses.length, 1, '只查范本没有派工，不增加收件记录');
    assert.equal(corrected.uses[0].matterId, proof.timeline[1].appliedMatterId);
    assert.equal(corrected.uses[0].revision, 1, '更正不改写旧记录');
    assert.equal(corrected.revision, 2);
    await page.setViewportSize({ width: 740, height: 715 });
    for (const label of ['修改范本', '停用范本']) await button(label, panel()).waitFor();
    assert.ok(await panel().evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      '窄窗口的来源、长路径和按钮需要完整留在面板内');
    await capture('03-窄窗口重启后保留更正');
    await page.setViewportSize({ width: 1200, height: 900 });
  });

  await step('同名项目、停用、撤权重授及错误助理均无法复用旧范本', async () => {
    await query('otherProject', secondProject);
    assert.deepEqual(proof.recalls.otherProject, { found: false });
    await button('停用范本', panel()).click();
    await panel().getByText(/进展报告 · 表格对照 · 已停用/).waitFor();
    await query('disabled');
    assert.deepEqual(proof.recalls.disabled, { found: false });
    await button('恢复复用', panel()).click();
    const active = await eventually(async () => {
      const view = await collaboration({ op: 'read' });
      return view.templates[0]?.enabled && view.templates[0];
    }, '范本未恢复启用');
    await button('忘记范本', panel()).click();
    await button('取消', panel()).click();
    assert.equal((await collaboration({ op: 'read' })).templates.length, 1);
    await button('忘记范本', panel()).click();
    await button('确认忘记', panel()).click();
    await eventually(async () => !(await collaboration({ op: 'read' })).templates.length, '忘记后范本仍存在');
    await query('forgotten');
    assert.deepEqual(proof.recalls.forgotten, { found: false });
    assert.equal(readFileSync(join(client.workspace, draftFile), 'utf8'), proof.timeline[1].draft);
    const oldSource = (await collaboration({ op: 'read' })).sources.find(row => row.runId === active.source.runId);
    assert.ok(oldSource && oldSource.token !== active.source.token);
    await button('新建范本', panel()).click();
    await panel().getByLabel('已完成的来源').selectOption(oldSource.token);
    await button('保存范本', panel()).click();
    await panel().getByRole('button', { name: /查看来源.*上周报表核对/ }).waitFor();
    const recreated = (await collaboration({ op: 'read' })).templates[0];
    assert.notEqual(recreated.id, active.id);
    assert.deepEqual(recreated.uses, []);
    await setProjectGrant(false);
    await setProjectGrant(true);
    await assert.rejects(collaboration({
      op: 'create', sourceTaskId: oldSource.taskId, sourceRunId: oldSource.runId,
      sourceToken: oldSource.token, kind: 'report', layout: 'summary-first', verify: true,
    }), /来源已变化/);
    await query('regranted');
    assert.deepEqual(proof.recalls.regranted, { found: false });
    assert.equal((await collaboration({ op: 'read' })).templates.length, 0);
    await assert.rejects(collaboration({
      op: 'setEnabled', id: recreated.id, revision: recreated.revision, enabled: true,
    }));
    await assert.rejects(collaboration({ op: 'read', ownerId: 'different-owner-fixture' }));
    await capture('04-撤权后没有旧范本');
  });

  assert.deepEqual(proof.errors, []);
  assert.deepEqual(model.errors, []);
  assert.ok(model.requests.length > 0);
  assert.equal((await snapshot()).tasks.length, 2, '查询范本不会重复派工');
  proof.modelRequests = model.requests.length;
  proof.passed = true;
} catch (error) {
  proof.failedAt = stage;
  proof.failure = String(error.stack ?? error).slice(0, 4000);
  proof.modelErrors = model.errors;
  if (page && !page.isClosed()) await capture('diagnostic').catch(() => {});
  console.error(stage, proof.failure);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  await model.close().catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof));
}
