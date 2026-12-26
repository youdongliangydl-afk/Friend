// Exercise a Personal question before any Work task exists. The local SSE fixture
// supplies only the ask_user call and its final reply; decisions use the normal UI.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, repo, textOf, tool, toolNames, userTexts } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'personal-project-question');
const resultPath = join(output, 'result.json');
if (existsSync(resultPath)) throw Error('Choose an unused evidence directory.');
mkdirSync(output, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8')).sourceSha256,
  fixtureModel: true, passed: false, checks: [], screens: [], errors: [], browserDialogs: [],
};

const prompt = '请帮我决定这周活动安排，按当前时间估算，核对场地数量后告诉我。';
const question = '人数按哪一档？';
const options = ['按 30 人', '按 60 人'];
const [choice] = options;
const answer = '按 30 人档估算。本周安排两场活动，每场预留一处场地。';
const callId = 'personal_project_question';
const finishReply = deferred();
let initialUsers;
let client;
const endpoint = await fixture((body) => {
  const users = userTexts(body);
  assert.ok(toolNames(body).includes('task_create'), 'the request must come from Personal');
  assert.equal(users.filter((text) => text.includes(prompt)).length, 1);
  if (!initialUsers) {
    const context = users.find((text) => text.startsWith('Friend 当前记录。'));
    assert.ok(context?.includes('"projectForNewTasks":' + JSON.stringify(client.workspace)), 'missing the user-selected default project');
    assert.doesNotMatch(context, /"projectFileRoute"/u);
    initialUsers = users;
    return tool('ask_user', { question, options }, callId);
  }
  assert.deepEqual(users, initialUsers, 'the answer must stay on the original model turn');
  const replies = body.messages.filter((message) => message.role === 'tool' && message.tool_call_id === callId);
  assert.equal(replies.length, 1);
  assert.equal(textOf(replies[0]), choice);
  return { content: answer, hold: finishReply.promise };
});

let page, app, owner;
let stage = 'select project';
const visible = (locator) => locator.filter({ visible: true });
const button = (name, scope = page) => visible(scope.getByRole('button', { name, exact: true })).first();
const editor = () => visible(page.getByRole('textbox', { name: '输入消息', exact: true })).first();
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = () => page.evaluate((id) => window.friendPi.view(id), owner);
const board = (request) => page.evaluate((value) => window.friendPi.personalTasks(value), { ...request, ownerId: owner });
const until = (read, description) => eventually(async () => {
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(proof.errors, []);
  return read();
}, description, 30_000);

async function capture(name) {
  const file = name + '.png';
  await page.screenshot({ path: join(output, file), animations: 'disabled', scale: 'css' });
  proof.screens.push(file);
}

try {
  client = await isolatedApp(endpoint, process.env.FRIEND_TEST_CANDIDATE, { hidden: true });
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  page.on('dialog', (dialog) => {
    proof.browserDialogs.push(dialog.type());
    void dialog.dismiss().catch(() => {});
  });
  await page.setViewportSize({ width: 1160, height: 820 });
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, client.workspace);
  await button('Personal Agent').click();
  await button('主对话').click();
  owner = await until(async () => (await snap()).assistantId, 'Personal 主对话未打开');
  await button('委派项目').click();
  await button('选择项目文件夹').click();
  await until(async () => (await button('委派项目').getAttribute('title')) === client.workspace, '默认委派目录未生效');
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 0 });
  const earlierMessages = new Set((await view()).messages.map((message) => message.id));

  await app.evaluate(({ app, dialog }) => {
    globalThis.projectQuestionPopups = [];
    app.on('browser-window-created', () => globalThis.projectQuestionPopups.push('window'));
    const show = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = (...args) => {
      globalThis.projectQuestionPopups.push('native dialog');
      return show(...args);
    };
  });
  await page.evaluate(() => {
    window.projectQuestionSurfaces = [];
    const check = () => {
      for (const element of document.querySelectorAll('.pi-pending-card,dialog[open],[role="dialog"],[role="alertdialog"]')) {
        if (!element.getClientRects().length) continue;
        const text = element.textContent.trim().slice(0, 200);
        if (!window.projectQuestionSurfaces.includes(text)) window.projectQuestionSurfaces.push(text);
      }
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, attributes: true });
    check();
  });

  stage = 'main chat remains quiet';
  await editor().fill(prompt);
  await editor().press('Enter');
  await until(async () => (await board({ op: 'decisionCount' })).count === 1, '问题没有进入 Personal 待办');
  await button('Personal Agent · 待我处理 1').waitFor();
  assert.equal(await visible(page.getByText(question, { exact: true })).count(), 0);
  assert.equal(await visible(page.locator('.pi-pending-card')).count(), 0);
  assert.equal(await visible(page.getByText('等待你的回复', { exact:true })).count(),0);
  assert.equal(await visible(page.getByRole('region', { name: '待我处理 1', exact: true })).count(), 0);
  assert.equal((await snap()).tasks.length, 0);
  assert.equal(endpoint.requests.length, 1);
  await capture('01-quiet-personal-chat');
  proof.checks.push('派工前的真实待答只增加入口计数，主对话未显示问题卡');

  stage = 'answer in the task panel';
  const { decisions } = await board({ op: 'decisions' });
  assert.equal(decisions.length, 1);
  const [decision] = decisions;
  assert.equal(decision.title, question);
  assert.deepEqual(decision.choices.map((item) => item.label), options);
  await button('任务面板').click();
  const pending = page.getByRole('region', { name: '待我处理 1', exact: true });
  const row = pending.getByRole('listitem').filter({ hasText: question });
  await row.getByRole('radio', { name: choice, exact: true }).check();
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 1 });
  assert.equal(endpoint.requests.length, 1);
  await capture('02-original-question-in-panel');
  await button('提交决定', row).click();
  await until(async () => (await board({ op: 'decisionCount' })).count === 0, '成功提交后入口计数未清空');
  await pending.waitFor({ state: 'hidden' });
  await until(() => endpoint.requests.length === 2, '原模型轮次未收到面板决定');
  await assert.rejects(() => board({
    op: 'resolveDecision', decisionId: decision.id, token: decision.token,
    response: { kind: 'choice', choiceId: decision.choices[0].id },
  }), /失效|已处理|过期/u);
  proof.checks.push('原模型轮次只消费一次所选答案，旧决定无法再次提交');

  stage = 'single final reply in the same chat';
  finishReply.resolve();
  await button('主对话').click();
  await visible(page.getByText(answer, { exact: true })).first().waitFor();
  const final = await until(async () => {
    const current = await view();
    return current.session.status === 'idle' && current;
  }, '原 Personal 轮次未结束');
  const newMessages = final.messages.filter((message) => !earlierMessages.has(message.id));
  assert.deepEqual(newMessages.filter((message) => message.role === 'user').map((message) => message.text), [prompt]);
  assert.deepEqual(newMessages.filter((message) => message.role === 'assistant' && message.text?.trim())
    .map((message) => message.text), [answer]);
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 0 });
  assert.equal((await snap()).tasks.length, 0);
  assert.equal(endpoint.requests.length, 2);
  proof.domSurfaces = await page.evaluate(() => window.projectQuestionSurfaces);
  proof.nativePopups = await app.evaluate(() => globalThis.projectQuestionPopups);
  assert.deepEqual(proof.domSurfaces, []);
  assert.deepEqual(proof.nativePopups, []);
  assert.deepEqual(proof.browserDialogs, []);
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('原对话只有本人最初的一条输入和一份最终回复，期间未弹窗');
  await capture('03-single-final-reply');
  proof.passed = true;
} catch (error) {
  process.exitCode = 1;
  proof.failedAt = stage;
  proof.error = String(error.stack ?? error).slice(0, 1600);
  if (page && !page.isClosed()) await capture('diagnostic').catch(() => {});
} finally {
  finishReply.resolve();
  await client?.close().catch(() => {});
  await endpoint.close();
  writeFileSync(resultPath, JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify({ passed: proof.passed, checks: proof.checks, error: proof.error, errors: proof.errors }));
}
