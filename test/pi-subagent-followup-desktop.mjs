// Same-child follow-up in a native Pi ordinary chat: spawn_agent -> wait_agent ->
// list_agents -> send_message({mode:"followUp"}) -> wait_agent. Isolated client.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  repo,
  textOf,
  tool,
  toolNames,
  toolText,
  userTexts,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-subagent-followup-desktop.mjs [App 可执行文件绝对路径]');
const base = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json'), 'utf8'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'subagent-followup');
mkdirSync(out, { recursive: true });
const prompts = {
  main: '请用 spawn_agent 派一个子 Agent 核对本地资料样本 CEDAR_3921，先等第一轮结果，再用 list_agents 确认子任务，然后用 send_message 让同一个子任务再检查一次，最后汇总两轮校验码。不要新建其他子会话。',
  child: '独立核对任务样本 CEDAR_3921，只返回校验码。',
  followup: '再检查一次',
};
const firstAnswer = '首轮核对完成：校验码 CEDAR_3921。';
const secondAnswer = '复查完成：校验码 BIRCH_5083，首轮 CEDAR_3921 已复核。';
const finalAnswer = '父会话汇总：首轮 CEDAR_3921，复查 BIRCH_5083。';
const proof = { passed: false, sourceSha256, errors: [], stages: [] };
const secondGate = deferred();

const server = await fixture((body) => {
  if (userTexts(body).includes(prompts.child)) {
    const users = userTexts(body);
    assert.ok(!users.includes(prompts.main), '子会话不得复制父会话历史');
    assert.ok(!toolNames(body).includes('spawn_agent'), '子会话不递归派发');
    if (users.at(-1) === prompts.child) {
      assert.deepEqual(users, [prompts.child], '首轮子任务只收到自身提示');
      assert.equal(body.messages.at(-1).role, 'user');
      proof.stages.push('child-first');
      return firstAnswer;
    }
    assert.equal(users.at(-1), prompts.followup);
    assert.deepEqual(users, [prompts.child, prompts.followup], '复查沿用同一子会话并追加要求');
    assert.ok(
      body.messages.some((m) => m.role === 'assistant' && textOf(m).includes('CEDAR_3921')),
      '复查请求须携带同一子会话首轮上下文',
    );
    proof.stages.push('child-followup');
    // Keep the follow-up turn running briefly so a stale first result is observable.
    setTimeout(() => secondGate.resolve(), 500);
    return { content: secondAnswer, hold: secondGate.promise };
  }
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  if (!receipt) {
    assert.deepEqual(userTexts(body), [prompts.main], '父会话只收到原始请求');
    for (const name of ['spawn_agent', 'wait_agent', 'list_agents', 'send_message'])
      assert.ok(toolNames(body).includes(name), `主会话工具清单缺少 ${name}`);
    proof.stages.push('parent-spawn');
    return tool('spawn_agent', { title: '同子会话复查', prompt: prompts.child }, 'spawn_main');
  }
  if (receipt === 'spawn_main') {
    const child = JSON.parse(toolText(body).at(-1));
    assert.ok(child.id, 'spawn_agent 须返回真实子会话标识');
    proof.childId = child.id;
    proof.stages.push('parent-wait-first');
    return tool('wait_agent', { id: child.id, timeoutMs: 30000 }, 'wait_first');
  }
  if (receipt === 'wait_first') {
    const first = JSON.parse(toolText(body).at(-1));
    assert.equal(first.id, proof.childId);
    assert.equal(first.status, 'idle');
    assert.ok(first.summary?.includes('CEDAR_3921'), '首次等待须返回首轮结果');
    assert.ok(!first.summary?.includes('BIRCH_5083'), '首轮结果不应混入复查结果');
    proof.firstWait = first;
    proof.stages.push('parent-list-agents');
    return tool('list_agents', {}, 'list_agents_1');
  }
  if (receipt === 'list_agents_1') {
    const listed = toolText(body).at(-1);
    assert.ok(listed.includes(proof.childId), 'list_agents 须列出同一子会话');
    proof.listAgents = listed;
    proof.stages.push('parent-send-message');
    return tool(
      'send_message',
      { id: proof.childId, text: prompts.followup, mode: 'followUp' },
      'send_followup',
    );
  }
  if (receipt === 'send_followup') {
    proof.sendMessage = toolText(body).at(-1);
    proof.stages.push('parent-wait-second');
    return tool('wait_agent', { id: proof.childId, timeoutMs: 30000 }, 'wait_second');
  }
  if (receipt === 'wait_second') {
    const second = JSON.parse(toolText(body).at(-1));
    assert.equal(second.id, proof.childId);
    assert.equal(second.status, 'idle');
    assert.notEqual(second.summary, proof.firstWait.summary, '第二次等待不得返回陈旧首轮结果');
    assert.ok(second.summary?.includes('BIRCH_5083'), '第二次结果须包含复查校验码');
    assert.ok(second.summary?.includes('CEDAR_3921'), '第二次结果须保留首轮校验码');
    proof.secondWait = second;
    proof.stages.push('parent-final');
    return finalAnswer;
  }
  throw new Error('未声明的父会话请求：' + receipt);
});

const client = await isolatedApp(server, exe);
let page;
try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const shot = (name) =>
    page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });

  await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  await input().waitFor();
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const parent = await eventually(
    async () => (await snapshot()).sessions.find((s) => !before.has(s.id) && s.kind === 'chat'),
    '新建普通会话未持久化',
  );
  await page.locator(`[data-session-id="${parent.id}"] button[aria-current="true"]`).waitFor();
  await input().fill(prompts.main);
  await input().press('Enter');

  const parentView = await eventually(
    async () => {
      if (server.errors.length) throw Error(server.errors.join('\n'));
      const current = await view(parent.id);
      return current.session.status === 'idle' &&
        current.messages.some((m) => m.role === 'assistant' && m.text.includes(finalAnswer))
        ? current
        : false;
    },
    '父会话未完成复查汇总',
    60000,
  );
  const parentTools = parentView.messages.filter((m) => m.role === 'tool' && !m.error);
  for (const name of ['spawn_agent', 'wait_agent', 'list_agents', 'send_message'])
    assert.ok(
      parentTools.some((m) => m.tool === name),
      `父会话缺少 ${name} 工具记录`,
    );
  assert.equal(parentTools.filter((m) => m.tool === 'spawn_agent').length, 1, '只派发一次子任务');
  const waits = parentTools.filter((m) => m.tool === 'wait_agent');
  assert.equal(waits.length, 2, '父会话应有两次 wait_agent');
  assert.ok(
    waits[0].text.includes('CEDAR_3921') && !waits[0].text.includes('BIRCH_5083'),
    '首次等待只拿到首轮结果',
  );
  assert.ok(
    waits[1].text.includes('BIRCH_5083') && waits[1].text.includes('CEDAR_3921'),
    '第二次等待拿到同一子任务的新结果',
  );
  assert.deepEqual(
    parentView.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [prompts.main],
    '父会话只保留一条原始用户请求',
  );
  const finalMessage = parentView.messages.findLast((m) => m.role === 'assistant');
  assert.ok(
    finalMessage?.text.includes('CEDAR_3921') && finalMessage.text.includes('BIRCH_5083'),
    '父会话最终答复须汇总两轮校验码',
  );

  const sessions = (await snapshot()).sessions;
  const children = sessions.filter((s) => s.parentId === parent.id);
  assert.equal(children.length, 1, '复查不得产生新子会话');
  assert.equal(children[0].id, proof.childId, '同一子会话标识保持不变');

  const childView = await eventually(
    async () => {
      const current = await view(proof.childId);
      const answers = current.messages.filter((m) => m.role === 'assistant');
      return current.session.status === 'idle' &&
        answers.length === 2 &&
        answers[1].text.includes('BIRCH_5083')
        ? current
        : false;
    },
    '同一子会话未完成第二轮复查',
    30000,
  );
  assert.notEqual(childView.session.managed, true);
  const childAnswers = childView.messages.filter((m) => m.role === 'assistant').map((m) => m.text);
  assert.ok(childAnswers[0].includes(firstAnswer), '子会话首轮答复保持不变');
  assert.ok(childAnswers[1].includes(secondAnswer), '子会话第二轮答复为新结果');
  assert.deepEqual(
    childView.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [prompts.child, prompts.followup],
    '同一子会话追加复查请求',
  );

  await page.locator('.pi-message-assistant').filter({ hasText: 'BIRCH_5083' }).last().waitFor();
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await shot('01-parent-aggregation');
  await page.locator(`[data-session-id="${proof.childId}"]`).locator('button').first().click();
  await page.locator(`[data-session-id="${proof.childId}"]`).locator('button[aria-current="true"]').waitFor();
  await page.locator('.pi-message-assistant').filter({ hasText: 'BIRCH_5083' }).last().waitFor();
  await shot('02-same-child-followup');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.parentId = parent.id;
  proof.passed = true;
  console.log('PASS 同一 Pi 子会话复查：无新子会话，第二次结果非陈旧，父会话完成汇总');
} finally {
  if (page && !proof.passed)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  proof.errors.push(...server.errors);
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
