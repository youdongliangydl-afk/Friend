// Automatic internal continuation summary for ordinary subagents in a native Pi chat:
// spawn_agent x2 -> main ends with 已派发 (no wait_agent) -> children settle after main idle ->
// a single tool-less continuation turn summarizes both child markers. Isolated client.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  repo,
  textOf,
  tool,
  toolNames,
  userTexts,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-child-report-desktop.mjs [App 可执行文件绝对路径]');
const base = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json'), 'utf8'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'child-report');
mkdirSync(out, { recursive: true });
const prompts = {
  main: '请用 spawn_agent 同时派发两个普通子任务核对本地样本；派发后直接回复已派发，不要调用 wait_agent 或查询子任务。',
  childA: '独立核对任务甲，只返回核对码。',
  childB: '独立核对任务乙，只返回核对码。',
};
const markerA = 'MAPLE_7319';
const markerB = 'WILLOW_4826';
const childAnswerA = `任务甲完成：核对码 ${markerA}。`;
const childAnswerB = `任务乙完成：核对码 ${markerB}。`;
const dispatchedAnswer = '已派发两个独立子任务，稍后汇总。';
const finalAnswer = `两个子任务均已完成：甲 ${markerA}，乙 ${markerB}。`;
const draft = '主会话未发送的草稿，续轮汇总后应保留。';
const proof = {
  passed: false,
  sourceSha256,
  errors: [],
  stages: [],
  checks: [],
  continuationRequests: 0,
  parentRequests: [],
  childRequests: { A: 0, B: 0 },
};
const release = { A: deferred(), B: deferred() };

const server = await fixture((body) => {
  const users = userTexts(body);
  for (const [kind, prompt] of [
    ['A', prompts.childA],
    ['B', prompts.childB],
  ]) {
    if (!(users.length === 1 && users[0] === prompt)) continue;
    assert.equal(body.messages.at(-1)?.role, 'user', '子任务首轮须由自身提示启动');
    assert.ok(!toolNames(body).includes('spawn_agent'), '普通子任务不递归派发');
    proof.childRequests[kind] += 1;
    assert.equal(proof.childRequests[kind], 1, '每个普通子任务只启动一次');
    proof.stages.push(`child-${kind}-held`);
    return {
      prefix: `正在核对${kind === 'A' ? '甲' : '乙'}。`,
      content: kind === 'A' ? childAnswerA : childAnswerB,
      hold: release[kind].promise,
    };
  }

  // Recognize the automatic continuation only by the two independent markers, never by the
  // original task instruction that is already present in the parent history.
  const history = body.messages.map(textOf).join('\n');
  const hasA = history.includes(markerA);
  const hasB = history.includes(markerB);
  if (hasA || hasB) {
    assert.ok(hasA && hasB, '内部续轮须同时收到两个子任务的摘要证据');
    proof.continuationRequests += 1;
    assert.equal(proof.continuationRequests, 1, '子任务完成只能触发一次内部续轮汇总');
    proof.parentRequests.push('continuation');
    assert.ok(users.includes(prompts.main), '内部续轮须保留原会话历史');
    assert.equal(users.filter((text) => text === prompts.main).length, 1, '原会话历史不得重复或伪造用户指令');
    for (const receipt of body.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id))
      assert.ok(['spawn_a', 'spawn_b'].includes(receipt), '内部续轮不得经过 wait_agent 等额外工具');
    proof.stages.push('parent-continuation');
    return finalAnswer;
  }

  const completions = body.messages.filter((message) => message.role === 'tool');
  if (completions.length) {
    assert.equal(completions.length, 2, '主会话只收回两个派发回执');
    const results = Object.fromEntries(
      completions.map((message) => [message.tool_call_id, JSON.parse(textOf(message))]),
    );
    assert.ok(results.spawn_a?.id && results.spawn_b?.id, '两个 spawn_agent 都返回真实子代理');
    assert.deepEqual(users, [prompts.main], '派发阶段没有新增用户指令');
    proof.childIds = [results.spawn_a.id, results.spawn_b.id];
    assert.notEqual(proof.childIds[0], proof.childIds[1], '两个子代理会话彼此独立');
    proof.parentRequests.push('dispatched');
    proof.stages.push('parent-dispatched');
    return dispatchedAnswer;
  }

  assert.deepEqual(users, [prompts.main], '主会话初始只有一条用户请求');
  assert.ok(toolNames(body).includes('spawn_agent'), '主会话获得真实 spawn_agent 工具');
  proof.parentRequests.push('spawn');
  proof.stages.push('parent-spawn');
  return {
    tool: [
      tool('spawn_agent', { title: '核对甲', prompt: prompts.childA }, 'spawn_a').tool,
      tool('spawn_agent', { title: '核对乙', prompt: prompts.childB }, 'spawn_b').tool,
    ],
  };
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
  const failServer = () => {
    if (server.errors.length) throw Error(server.errors.join('\n'));
  };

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

  await eventually(
    async () => {
      failServer();
      return proof.stages.includes('child-A-held') && proof.stages.includes('child-B-held');
    },
    '两个普通子任务未分别启动并保持延迟',
    60000,
  );
  const dispatched = await eventually(
    async () => {
      failServer();
      const current = await view(parent.id);
      const lastAssistant = current.messages.findLast((message) => message.role === 'assistant');
      return current.session.status === 'idle' && lastAssistant?.text.includes(dispatchedAnswer)
        ? current
        : false;
    },
    '主会话未以已派发收尾并进入空闲',
    60000,
  );
  const dispatchedTools = dispatched.messages.filter((message) => message.role === 'tool' && !message.error);
  assert.equal(
    dispatchedTools.filter((message) => message.tool === 'spawn_agent').length,
    2,
    '主会话须真实派发两个子代理',
  );
  for (const name of ['wait_agent', 'list_agents', 'send_message'])
    assert.ok(!dispatchedTools.some((message) => message.tool === name), '派发后不得主动调用 ' + name);
  assert.deepEqual(
    dispatched.messages.filter((message) => message.role === 'user').map((message) => message.text),
    [prompts.main],
    '派发阶段只有原始用户请求',
  );
  const sessionsDispatched = (await snapshot()).sessions;
  const children = sessionsDispatched.filter((session) => session.parentId === parent.id);
  assert.equal(children.length, 2, '主会话应有两个普通子代理会话');
  assert.deepEqual(
    children.map((session) => session.id).sort(),
    [...proof.childIds].sort(),
    '两个子代理标识与 spawn_agent 回执一致',
  );
  assert.ok(
    children.every((session) => session.kind === 'chat' && session.managed !== true),
    '子代理应为普通会话',
  );

  proof.stages.push('main-idle-before-release');
  await page.locator(`[data-session-id="${parent.id}"] button[aria-current="true"]`).waitFor();
  await input().fill(draft);
  assert.equal(await input().inputValue(), draft);
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await shot('01-dispatched-draft');

  proof.stages.push('released-after-idle');
  release.A.resolve();
  release.B.resolve();

  await eventually(
    async () => {
      failServer();
      const current = await view(parent.id);
      const summary = current.messages.filter(
        (message) =>
          message.role === 'assistant' && message.text.includes(markerA) && message.text.includes(markerB),
      );
      return current.session.status === 'idle' && summary.length ? current : false;
    },
    '主会话未完成内部续轮汇总',
    60000,
  );
  const childViews = await Promise.all(
    proof.childIds.map((id, index) => {
      const marker = index === 0 ? markerA : markerB;
      return eventually(
        async () => {
          const current = await view(id);
          const answered = current.messages.some(
            (message) => message.role === 'assistant' && message.text.includes(marker),
          );
          return current.session.status === 'idle' && answered ? current : false;
        },
        `普通子任务 ${index === 0 ? '甲' : '乙'} 未完成`,
        30000,
      );
    }),
  );
  for (const [index, childView] of childViews.entries()) {
    const prompt = index === 0 ? prompts.childA : prompts.childB;
    const marker = index === 0 ? markerA : markerB;
    const other = index === 0 ? markerB : markerA;
    assert.notEqual(childView.session.managed, true);
    assert.deepEqual(
      childView.messages.filter((message) => message.role === 'user').map((message) => message.text),
      [prompt],
      '子任务只保留自身提示',
    );
    assert.ok(
      childView.messages.some(
        (message) =>
          message.role === 'assistant' && message.text.includes(marker) && !message.text.includes(other),
      ),
      '子任务只返回自身核对码',
    );
  }

  await delay(800);
  failServer();
  const settled = await view(parent.id);
  assert.equal(settled.session.status, 'idle', '汇总后主会话保持空闲');
  assert.equal(proof.continuationRequests, 1, '只触发一次内部续轮汇总');
  const summaryMessages = settled.messages.filter(
    (message) =>
      message.role === 'assistant' && message.text.includes(markerA) && message.text.includes(markerB),
  );
  assert.equal(summaryMessages.length, 1, '只产生一次汇总消息');
  const finalMessage = settled.messages.findLast((message) => message.role === 'assistant');
  assert.ok(
    finalMessage?.text.includes(markerA) && finalMessage.text.includes(markerB),
    '最终汇总包含两个独立核对码',
  );
  assert.ok(
    settled.messages.some(
      (message) => message.role === 'assistant' && message.text.includes(dispatchedAnswer),
    ),
    '派发收尾消息保留',
  );
  const userMessages = settled.messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    userMessages.map((message) => message.text),
    [prompts.main],
    '内部续轮不得新增用户气泡或伪造指令',
  );
  assert.ok(
    userMessages.every((message) => !message.text.includes(markerA) && !message.text.includes(markerB)),
    '子任务摘要不得伪造为用户指令',
  );

  const sessionsAfter = (await snapshot()).sessions;
  const added = sessionsAfter.filter((session) => !before.has(session.id)).map((session) => session.id);
  assert.deepEqual(added.slice().sort(), [parent.id, ...proof.childIds].sort(), '内部续轮不得新建会话');
  await page.locator(`[data-session-id="${parent.id}"] button[aria-current="true"]`).waitFor();
  assert.equal(
    await page.locator('[data-session-id] button[aria-current="true"]').count(),
    1,
    '内部续轮不得切换当前会话',
  );
  assert.equal(await input().inputValue(), draft, '内部续轮不得清空未发送草稿');
  assert.equal(await input().isEditable(), true);

  await page
    .locator('.pi-message-assistant')
    .filter({ hasText: markerA })
    .filter({ hasText: markerB })
    .last()
    .waitFor();
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await shot('02-internal-summary');

  assert.deepEqual(proof.errors, [], '页面不得出现错误');
  assert.deepEqual(server.errors, [], '模拟模型请求不得出错');
  proof.checks.push(
    '主会话真实 spawn_agent 两个普通子代理后以已派发收尾并进入 idle，未调用 wait_agent',
    '释放两个延迟子任务后只触发一次内部续轮汇总',
    '汇总请求同时收到两条独立核对码摘要，最终回复包含两个标记',
    '未新增用户气泡或伪造指令，原会话保持激活且未新建/切换会话，草稿保留',
  );
  proof.parentId = parent.id;
  proof.markers = [markerA, markerB];
  proof.passed = true;
  console.log('PASS 子任务自动汇总：一次内部续轮，两个标记，原会话与草稿保留');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack : String(error));
  throw error;
} finally {
  if (page && !proof.passed)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  proof.errors.push(...server.errors);
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
