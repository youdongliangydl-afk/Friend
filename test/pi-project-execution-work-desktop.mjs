import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames } from './pi-desktop-fixture.mjs';

const output = join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'project-execution-work');
mkdirSync(output, { recursive: true });
const titles = { dev: '开发报表导出', qa: '核对报表导出', login: '修登录页' };
const goals = { dev: '开发 PDF 与 Excel 导出。', qa: '独立测试 PDF 与 Excel 导出。' };
const matter = '报表助手导出';
const correction = '这版只做 PDF';
const holdDevelopment = deferred();
const holdTesting = deferred();
const model = await fixture((body, index) => {
  const user = lastUser(body);
  const last = body.messages.at(-1);
  if (toolNames(body).includes('task_create')) {
    if (user.includes(matter) && !user.includes('[Friend 任务事件]')) {
      if (last.role !== 'tool')
        return tool('task_create', { title: titles.dev, goal: goals.dev, projectIndex: 1 }, 'work_dev_' + index);
      if (last.tool_call_id.startsWith('work_dev_'))
        return tool('task_create', { title: titles.qa, goal: goals.qa, projectIndex: 1 }, 'work_qa_' + index);
      return '开发和测试已分派。';
    }
    return '等到执行和核验齐全再汇报。';
  }
  if (user.includes(correction)) return '开发会话收到本人更新，当前只继续做 PDF。';
  if (user.includes(goals.dev)) return { prefix: '开发已开始。', content: '已记录目前开发进度。', hold: holdDevelopment.promise };
  if (user.includes(goals.qa)) return { prefix: '测试已开始。', content: '已记录目前测试进度。', hold: holdTesting.promise };
  return '未收到导出任务。';
});
const app = await isolatedApp(model, undefined, { hidden: true });
const proof = { sourceSha256: JSON.parse(readFileSync(join(repo,"dist-pi/build-info.json"),"utf8")).sourceSha256, passed: false, checks: [], errors: [], usedRealServices: false };
let page;
const visible = (locator) => locator.filter({ visible: true }).first();
const button = (name) => visible(page.getByRole('button', { name, exact: true }));
const editor = () => visible(page.getByRole('textbox', { name: '输入消息', exact: true }));
const row = (id) => visible(page.locator(`[data-session-id="${id}"] > button[aria-current]`));
const chat = (id) => visible(page.locator(`[data-visible-session="${id}"]`));
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((input) => window.friendPi.act(input), action);
const board = (request) => page.evaluate((input) => window.friendPi.personalTasks(input), request);

try {
  const client = await app.launch();
  page = client.page;
  await client.app.evaluate(({dialog},workspace) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[workspace]});
  },app.workspace);
  page.on('pageerror', (error) => proof.errors.push(String(error)));
  await page.setViewportSize({ width: 1220, height: 840 });
  await button('Work Agent').click();
  await editor().waitFor();
  const login = (await act({ type: 'new', choose: true, fromWork: true, title: titles.login })).id;
  assert.ok(login);
  await row(login).click();
  await chat(login).waitFor();
  const ownDraft = '独立登录页草稿';
  await editor().fill(ownDraft);

  await button('Personal Agent').click();
  await button('主对话').click();
  const ownerId = await eventually(async () => (await snapshot()).assistantId, '未打开个人助理');
  const personalDraft = '助理主对话草稿';
  await editor().fill(personalDraft);
  await act({ type: 'createMatter', id: ownerId, requestId: randomUUID(), title: matter,
    goal: '分派开发和测试，完成 PDF 和 Excel 导出。', projects: [app.workspace], files: [], dispatch: true });
  await model.waitFor((body) => lastUser(body).includes(goals.dev), '未启动真实开发会话');
  await model.waitFor((body) => lastUser(body).includes(goals.qa), '未启动真实测试会话');
  const initial = await snapshot();
  const dev = initial.tasks.find((task) => task.title === titles.dev);
  const qa = initial.tasks.find((task) => task.title === titles.qa);
  assert.ok(dev && qa && dev.matterId === qa.matterId);
  assert.equal(dev.workspace, app.workspace);
  assert.equal(qa.workspace, app.workspace);
  assert.deepEqual(initial.workExecutions.map((link) => link.taskId).sort(), [dev.id, qa.id].sort());
  const history = await page.evaluate((id) => window.friendPi.view(id), dev.sessionId);

  await button('任务面板').click();
  await button('查看任务详情：' + matter).click();
  await button('查看执行会话：' + titles.dev).click();
  const preview = await board({ op: 'thread', ownerId, itemId: dev.matterId, sessionId: dev.sessionId });
  const openRequest = { op: 'openWork', ownerId, itemId: dev.matterId, sessionId: dev.sessionId, token: preview.workToken };
  const link = await board(openRequest);
  assert.equal(link.taskId, dev.id);
  await assert.rejects(() => board({ ...openRequest, sessionId: qa.sessionId }), /入口已失效/);
  await button('在 Work 打开').click();
  await chat(dev.sessionId).waitFor();
  await row(qa.sessionId).waitFor();
  await row(login).waitFor();
  assert.equal(await page.locator('.pi-personal-board-page:visible').count(), 0);
  assert.equal(await page.getByRole('button', { name: '主对话', exact: true }).filter({ visible: true }).count(), 0);
  assert.equal((await snapshot()).tasks.length, initial.tasks.length);

  const devDraft = '开发会话草稿';
  await editor().fill(devDraft);
  await button('返回任务面板').click();
  await page.getByRole('region', { name: '执行会话内容', exact: true }).waitFor();
  await button('主对话').click();
  assert.equal(await editor().inputValue(), personalDraft);
  await button('Work Agent').click();
  await chat(dev.sessionId).waitFor();
  assert.equal(await editor().inputValue(), devDraft);
  const afterRead = await page.evaluate((id) => window.friendPi.view(id), dev.sessionId);
  assert.deepEqual(afterRead.messages, history.messages);
  assert.equal(afterRead.session.permission, history.session.permission);
  assert.deepEqual(afterRead.session.agent, history.session.agent);
  proof.checks.push('同一开发会话从 Personal 和 Work 双入口打开，并保留两处草稿与历史');
  await page.screenshot({ path: join(output, '01-original-project-session.png'), animations: 'disabled' });

  await row(login).click();
  await chat(login).waitFor();
  assert.equal(await editor().inputValue(), ownDraft);
  await row(dev.sessionId).click();
  await chat(dev.sessionId).waitFor();
  await editor().fill(correction);
  await editor().press('Enter');
  await eventually(async () => (await editor().inputValue()) === '', '原执行会话未接收本人输入');
  holdDevelopment.resolve();
  await model.waitFor((body) => lastUser(body).includes(correction), '没有在原会话执行本人输入');
  const updated = await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), dev.sessionId);
    return view.messages.some((message) => message.role === 'user' && message.text.includes(correction)) && view;
  }, '没有提交本人消息记录');
  const message = updated.messages.find((entry) => entry.role === 'user' && entry.text.includes(correction));
  assert.equal(message.taskOrigin, undefined);
  assert.equal(updated.session.takeover, false);
  assert.equal(updated.session.taskId, dev.id);
  assert.equal((await page.evaluate((id) => window.friendPi.view(id), login)).messages.length, 0);
  proof.checks.push('运行中可在 Work 直接插话并保留委托，无关会话不受影响');

  await button('助理托管 · 我来接管').click();
  await button('你已接管 · 交还个人助理').waitFor();
  await assert.rejects(() => board(openRequest), /入口已失效/);
  await assert.rejects(() => act({ type: 'send', id: dev.sessionId, text: '过期输入', workExecution: link }), /入口已失效/);
  await button('你已接管 · 交还个人助理').click();
  await button('助理托管 · 我来接管').waitFor();
  await assert.rejects(() => board(openRequest), /入口已失效/);
  await button('当前会话操作').click();
  await button('排除本会话').click();
  await row(dev.sessionId).waitFor({ state: 'hidden' });
  const afterExclusion=await snapshot();
  assert.ok(!afterExclusion.sessions.some((s)=>s.id===dev.sessionId));
  assert.ok(!afterExclusion.tasks.some((t)=>t.id===dev.id));
  await assert.rejects(page.evaluate((id)=>window.friendPi.view(id),dev.sessionId),/协作权限/);
  await assert.rejects(page.evaluate((id)=>window.friendPi.trajectory(id),dev.sessionId),/协作权限/);
  await assert.rejects(page.evaluate((id)=>window.friendPi.list(id,'.'),dev.sessionId),/协作权限/);
  await row(qa.sessionId).click();
  await chat(qa.sessionId).waitFor();
  assert.equal((await snapshot()).tasks.find((task) => task.id === qa.id).projectParticipation.withdrawn, undefined);
  await button('当前会话操作').click();
  await button('撤回本项目协作权限').click();
  await row(qa.sessionId).waitFor({ state: 'hidden' });
  await row(login).waitFor();
  const afterRevocation=await snapshot();
  assert.ok(!afterRevocation.tasks.some((t)=>t.id===qa.id));
  assert.ok(!afterRevocation.sessions.some((s)=>s.id===qa.sessionId));
  assert.ok(!afterRevocation.workExecutions.some((link)=>link.taskId===qa.id));
  await assert.rejects(page.evaluate((id)=>window.friendPi.view(id),qa.sessionId),/协作权限/);
  assert.ok(afterRevocation.sessions.some((s)=>s.id===login));
  proof.checks.push('排除及撤权后，桌面快照、旧会话编号与轨迹、文件入口均不再返回对应私有内容');
  proof.checks.push('接管、排除和项目撤权使对应的旧操作失效，保留无关会话');
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(model.errors, []);
  proof.passed = true;
} catch (error) {
  proof.error = String(error?.stack || error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, 'diagnostic.png'), animations: 'disabled' }).catch(() => {});
    proof.visible = (await page.locator('body').innerText().catch(() => '')).slice(0, 3000);
  }
  process.exitCode = 1;
} finally {
  holdDevelopment.resolve();
  holdTesting.resolve();
  await app.close().catch(() => {});
  await model.close().catch(() => {});
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof));
}
