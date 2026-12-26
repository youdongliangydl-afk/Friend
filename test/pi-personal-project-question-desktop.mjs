// Exercise a Personal question before any Work task exists. The local SSE fixture
// supplies only the ask_user call and its final reply; decisions use the normal UI.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, repo, textOf, tool, toolNames, userTexts } from './pi-desktop-fixture.mjs';

const restart = process.argv.includes('--restart');
const temporary = process.argv.includes('--temporary');
const name = (temporary ? 'personal-temporary-question' : 'personal-project-question') + (restart ? '-restart' : '');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), name);
const resultPath = join(output, 'result.json');
if (existsSync(resultPath)) throw Error('Choose an unused evidence directory.');
mkdirSync(output, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8')).sourceSha256,
  fixtureModel: true, restart, temporary, passed: false, checks: [], screens: [], errors: [], browserDialogs: [], launches: [],
  domSurfaces: [], nativePopups: [],
};

const prompt = temporary
  ? '每辆接驳车能坐六人，请先在任务面板让我选人数，收到选择后只答最少几辆车。不读写文件，不创建任务。'
  : '请帮我决定这周活动安排，按当前时间估算，核对场地数量后告诉我。';
const question = '人数按哪一档？';
const options = ['按 30 人', '按 60 人'];
const [choice] = options;
const answer = temporary ? '5 辆' : '按 30 人档估算。本周安排两场活动，每场预留一处场地。';
const projectContext = () => temporary ? '每个新任务使用独立临时项目' : client.workspace;
const callId = 'personal_project_question';
const finishReply = deferred();
let initialUsers;
let client;
let mayResume = false;
const endpoint = await fixture((body) => {
  const users = userTexts(body);
  assert.ok(toolNames(body).includes('task_create'), 'the request must come from Personal');
  if (!initialUsers) {
    assert.equal(users.filter((text) => text.includes(prompt)).length, 1);
    const context = users.find((text) => text.startsWith('Friend 当前记录。'));
    assert.ok(context?.includes('"projectForNewTasks":' + JSON.stringify(projectContext())), 'unexpected project scope');
    if (temporary) assert.doesNotMatch(context, /"(?:selectedProject|projectAccess|defaultProject)":/u);
    assert.doesNotMatch(context, /"projectFileRoute"/u);
    initialUsers = users;
    return tool('ask_user', { question, options }, callId);
  }
  if (restart) {
    assert.ok(mayResume, 'restarting or inspecting the panel started the model without consent');
    assert.equal(endpoint.requests.length, 2, 'the recovered decision started the model more than once');
    const panelReplies = users.filter((text) => text.startsWith('Friend 当前记录。'))
      .map((text) => JSON.parse(text.slice(text.indexOf('{'))))
      .filter((context) => Object.hasOwn(context, 'panelReply'));
    assert.deepEqual(panelReplies.map((context) => context.panelReply.answer), [choice]);
    assert.equal(panelReplies[0].projectForNewTasks, projectContext());
    if (temporary) assert.equal(panelReplies[0].selectedProject, undefined);
    assert.equal(users.at(-1), prompt, 'the recovered turn must continue the original user request');
    assert.ok(!body.messages.some((message) => message.role === 'tool' &&
      message.tool_call_id === callId && textOf(message) === choice), 'a disconnected tool call cannot supply the confirmed answer');
    proof.restoredModelReply = { answer: panelReplies[0].panelReply.answer, matchedOriginalRequest: true };
    return { content: answer, hold: finishReply.promise };
  }
  assert.equal(users.filter((text) => text.includes(prompt)).length, 1);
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

async function launch() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  page.on('dialog', (dialog) => {
    proof.browserDialogs.push(dialog.type());
    void dialog.dismiss().catch(() => {});
  });
  await page.setViewportSize({ width: 1160, height: 820 });
  const identity = await app.evaluate(({ app }) => ({ pid: process.pid, profile: app.getPath('userData') }));
  assert.equal(identity.profile, client.data);
  proof.launches.push(identity);
}

async function watchPopups() {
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
}

async function checkPopups() {
  proof.domSurfaces.push(...await page.evaluate(() => window.projectQuestionSurfaces));
  proof.nativePopups.push(...await app.evaluate(() => globalThis.projectQuestionPopups));
  assert.deepEqual(proof.domSurfaces, []);
  assert.deepEqual(proof.nativePopups, []);
  assert.deepEqual(proof.browserDialogs, []);
}

async function reopen() {
  const closedPage = page;
  const previous = proof.launches.at(-1);
  await checkPopups();
  await client.closeWindow();
  await until(() => closedPage.isClosed(), '关闭后原桌面窗口仍存活');
  await launch();
  const current = proof.launches.at(-1);
  assert.notEqual(current.pid, previous.pid, 'the previous Electron process is still running');
  assert.equal(current.profile, previous.profile);
  await watchPopups();
  assert.equal(await until(async () => (await snap()).assistantId, '同一资料目录的助理未恢复'), owner);
  await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
  await button('主对话').click();
}

async function verifyNoExecution(expectedRequests) {
  const observeUntil = Date.now() + 500;
  await until(async () => {
    assert.equal(endpoint.requests.length, expectedRequests, 'unexpected user-work model request after restart');
    assert.equal((await snap()).tasks.length, 0);
    assert.ok(!['starting', 'running'].includes((await view()).session.status));
    return Date.now() >= observeUntil;
  }, '恢复后无执行的观察窗口没有完成');
}

async function rejectOldDecision(decision, option = decision.choices[0]) {
  await assert.rejects(() => board({
    op: 'resolveDecision', decisionId: decision.id, token: decision.token,
    response: { kind: 'choice', choiceId: option.id },
  }), /失效|已处理|过期/u);
}

async function checkMainQuestionHidden() {
  assert.equal(await visible(page.getByText(question, { exact: true })).count(), 0);
  assert.equal(await visible(page.locator('.pi-pending-card')).count(), 0);
  assert.equal(await visible(page.getByText('等待你的回复', { exact: true })).count(), 0);
  assert.equal(await visible(page.getByRole('region', { name: '待我处理 1', exact: true })).count(), 0);
}

async function singleDecision() {
  const { decisions } = await board({ op: 'decisions' });
  assert.equal(decisions.length, 1);
  const [decision] = decisions;
  assert.equal(decision.title, question);
  assert.deepEqual(decision.choices.map((item) => item.label), options);
  return decision;
}

try {
  client = await isolatedApp(endpoint, process.env.FRIEND_TEST_CANDIDATE, { hidden: true });
  await launch();
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, client.workspace);
  await button('Personal Agent').click();
  await button('主对话').click();
  owner = await until(async () => (await snap()).assistantId, 'Personal 主对话未打开');
  if (temporary) {
    await button('委派项目').waitFor();
    assert.equal((await view()).session.delegationRoot, undefined);
    assert.match(await button('委派项目').innerText(), /临时项目/u);
  } else {
    await button('委派项目').click();
    await button('选择项目文件夹').click();
    await until(async () => (await button('委派项目').getAttribute('title')) === client.workspace, '默认委派目录未生效');
  }
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 0 });
  const earlierMessages = new Set((await view()).messages.map((message) => message.id));
  await watchPopups();

  stage = 'main chat remains quiet';
  await editor().fill(prompt);
  await editor().press('Enter');
  await until(async () => (await board({ op: 'decisionCount' })).count === 1, '问题没有进入 Personal 待办');
  await button('Personal Agent · 待我处理 1').waitFor();
  await checkMainQuestionHidden();
  assert.equal((await snap()).tasks.length, 0);
  assert.equal(endpoint.requests.length, 1);
  await capture('01-quiet-personal-chat');
  proof.checks.push('派工前的真实待答只增加入口计数，主对话未显示问题卡');

  const originalDecision = await singleDecision();
  if (temporary) {
    stage = 'same temporary decision from Work';
    await button('Work Agent').click();
    await button('主对话').waitFor({ state: 'hidden' });
    await button('Personal Agent · 待我处理 1').waitFor();
    await checkMainQuestionHidden();
    assert.equal((await singleDecision()).token, originalDecision.token);
    await capture('01b-work-count');
    await button('Personal Agent · 待我处理 1').click();
    await button('主对话').click();
    assert.equal((await view()).session.delegationRoot, undefined);
    assert.equal(endpoint.requests.length, 1);
    proof.checks.push('临时项目在 Work 只显示入口计数，切换后仍是原先的问题，未增加目录权限');
  }
  let decision = originalDecision;
  if (restart) {
    stage = 'restart with an unanswered question';
    await button('任务面板').click();
    await page.getByRole('region', { name: '待我处理 1', exact: true }).getByText(question, { exact: true }).waitFor();
    await capture('02-before-restart');
    await reopen();
    await until(async () => (await board({ op: 'decisionCount' })).count === 1, '重启未恢复未答问题');
    await button('Personal Agent · 待我处理 1').waitFor();
    await editor().waitFor();
    await checkMainQuestionHidden();
    await visible(page.getByText(prompt, { exact: true })).first().waitFor();
    assert.equal(await visible(page.getByText(prompt, { exact: true })).count(), 1);
    decision = await singleDecision();
    assert.match(decision.detail, temporary
      ? /此前的会话因退出中断[。\s]*提交答复后，将沿用临时项目设置继续原交办/u
      : /此前的会话因退出中断[。\s]*提交答复后，将在同一项目继续原交办/u);
    assert.ok(decision.detail.includes(prompt));
    assert.deepEqual(decision.choices, originalDecision.choices);
    assert.notEqual(decision.token, originalDecision.token);
    await rejectOldDecision(originalDecision, originalDecision.choices[1]);
    assert.equal(await button('恢复执行').count(), 0, 'the generic resume button would submit a new request');
    await assert.rejects(() => page.evaluate(id => window.friendPi.act({type:'resume',id}),owner), /任务面板/u);
    assert.equal((await singleDecision()).token, decision.token);
    proof.checks.push('不显示通用恢复执行，旧窗口请求也不能替代原决定或创建新指令');
    assert.deepEqual(await board({ op: 'decisionCount' }), { count: 1 });
    await verifyNoExecution(1);
    proof.checks.push('关闭进程后，原问题和原选项在同一资料目录恢复，旧决定失效，未自动启动模型或任务');
  }

  stage = 'answer in the task panel';
  await button('任务面板').click();
  const pending = page.getByRole('region', { name: '待我处理 1', exact: true });
  const row = pending.getByRole('listitem').filter({ hasText: question });
  await row.getByRole('radio', { name: choice, exact: true }).check();
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 1 });
  assert.equal(endpoint.requests.length, 1);
  await capture('02-original-question-in-panel');
  if (restart) mayResume = true;
  await button('提交决定', row).click();
  await until(async () => (await board({ op: 'decisionCount' })).count === 0, '成功提交后入口计数未清空');
  await pending.waitFor({ state: 'hidden' });
  await until(() => endpoint.requests.length === 2, '原模型轮次未收到面板决定');
  await rejectOldDecision(decision);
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
  const replies = newMessages.filter((message) => message.role === 'assistant' && message.text?.trim());
  assert.deepEqual(replies.map((message) => message.text), [answer]);
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 0 });
  assert.equal((await snap()).tasks.length, 0);
  assert.equal(endpoint.requests.length, 2);
  if (restart) {
    stage = 'restart after the confirmed continuation';
    await reopen();
    await visible(page.getByText(answer, { exact: true })).first().waitFor();
    assert.equal(await visible(page.getByText(answer, { exact: true })).count(), 1);
    assert.equal(await visible(page.getByText(prompt, { exact: true })).count(), 1);
    assert.deepEqual(await board({ op: 'decisionCount' }), { count: 0 });
    assert.deepEqual((await board({ op: 'decisions' })).decisions, []);
    await rejectOldDecision(originalDecision);
    await rejectOldDecision(decision);
    const restored = await view();
    if (temporary) assert.equal(restored.session.delegationRoot, undefined);
    assert.deepEqual(restored.messages.filter((message) => message.role === 'assistant' && message.text === answer)
      .map((message) => message.id), [replies[0].id]);
    await verifyNoExecution(2);
    proof.checks.push('再次重启后保留同一条终答，已处理问题不会重新出现');
    proof.auxiliaryRequests = { titles: endpoint.titles.length, suggestions: endpoint.suggestions.length,
      reviews: endpoint.reviews.length, visualReviews: endpoint.visualReviews.length };
  }
  await checkPopups();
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
