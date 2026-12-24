import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'message-reply');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const proof = { sourceSha256, passed: false, errors: [], checks: [], screens: [], agentCalls: [] };
const agent = {
  id: 'reviewer-garden',
  name: '资料复核员',
  profileId: 'environment',
  prompt: '按原有材料逐项复核，测试标识 GARDEN_CHECK_907。',
  pinned: false,
};
const draft = '只展开下一次读书会的安排。';
const reply = '周五**书目复核**，周六发放资料。';
const ask = '请按周五和周六分别列出安排';
const collect = '请委派复核员';
const delegated = '子任务核对资料';
const single = '委托普通对话核验书目';
const server = await fixture((body) => {
  const text = lastUser(body);
  const last = body.messages.at(-1);
  const system = body.messages
    .filter((m) => ['system', 'developer'].includes(m.role))
    .map(textOf)
    .join('\n');
  const manager = toolNames(body).includes('task_create');
  const child = text === delegated;
  const assigned = !manager && text.includes(single);
  if (child || assigned) {
    assert.ok(system.includes(agent.prompt));
    proof.agentCalls.push(child ? 'subagent' : 'assistant-task');
    return '已按模板核对材料。';
  }
  assert.ok(!system.includes(agent.prompt), '普通主会话或助理不应继承子任务的模板');
  if (manager) {
    if (text.startsWith('[Friend 任务事件] ')) {
      const [{ taskId }] = JSON.parse(text.slice('[Friend 任务事件] '.length));
      if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'inspect');
      if (last.tool_call_id === 'inspect')
        return tool(
          'task_review',
          { taskId, runId: JSON.parse(last.content).runId, verdict: 'done', summary: '核对通过。' },
          'review',
        );
      return '复核员已完成委托。';
    }
    if (text.startsWith('请安排复核员') && last.role !== 'tool')
      return tool('task_create', { title: '核对书目', goal: single, agentId: agent.id }, 'create');
    if (text.startsWith('再说明周五安排')) {
      assert.ok(text.includes('引用助手消息'));
      return '周五先做书目复核。';
    }
    return '资料已分成两个环节。';
  }
  if (text === collect) {
    if (last.role !== 'tool') return tool('list_agent_models', { includeAgents: true }, 'roles');
    if (last.tool_call_id === 'roles') {
      assert.ok(JSON.parse(last.content).agents.some((a) => a.id === agent.id));
      assert.ok(!last.content.includes('GARDEN_CHECK_907'));
      return tool('spawn_agent', { title: '按模板复核', prompt: delegated, agentId: agent.id }, 'delegate');
    }
    if (last.tool_call_id === 'delegate')
      return tool('wait_agent', { id: JSON.parse(last.content).id, timeoutMs: 30000 }, 'wait');
    return '已收集复核员的结果。';
  }
  if (text === ask) return reply;
  if (text.startsWith(draft)) {
    assert.ok(text.includes('> 书目复核'));
    assert.ok(!text.includes('周六发放资料'));
    return '建议先核对参与人数。';
  }
  throw Error('意外请求');
});
const client = await isolatedApp(server, exe);
let page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const b = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const cards = () => page.locator('.pi-quote-preview');
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(name);
};
const idle = (id) =>
  eventually(async () => (await state()).sessions.find((s) => s.id === id)?.status === 'idle', '未空闲');
async function open() {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
}
async function send(id, text, answer) {
  await input().fill(text);
  await input().press('Enter');
  await page.locator('.pi-message-assistant').getByText(answer, { exact: true }).last().waitFor();
  await idle(id);
}
try {
  await open();
  const ordinary = (await state()).sessions.find((s) => s.kind === 'chat').id;
  await act({ type: 'agentProfile', op: 'save', agent });
  await input().fill(ask);
  await input().press('Enter');
  const words = page.locator('.pi-message-assistant strong').getByText('书目复核', { exact: true });
  await words.waitFor();
  await idle(ordinary);
  const source = (await view(ordinary)).messages.find((m) => m.role === 'assistant');
  assert.ok(source);
  await assert.rejects(
    act({
      type: 'send',
      id: ordinary,
      text: '伪造引用',
      replyTo: { id: source.id, text: '不存在的句子', role: 'assistant' },
    }),
    /引用|原消息/,
  );
  await input().fill(draft);
  await words.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  });
  const response = page.locator('[data-message-id="' + source.id + '"]');
  await response.getByRole('button', { name: '引用', exact: true }).click();
  await cards().waitFor();
  assert.equal(await cards().locator('.pi-quote-excerpt').innerText(), '书目复核');
  assert.equal(await input().inputValue(), draft);
  await shot('01-selection');
  await b('移除引用').click();
  assert.equal(await input().inputValue(), draft);
  await words.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  });
  await response.getByRole('button', { name: '引用', exact: true }).click();
  await cards().waitFor();
  await eventually(
    async () => (await state()).sessions.find((s) => s.id === ordinary).draft === draft,
    '草稿未保存',
  );
  await client.closeWindow();
  await open();
  await cards().waitFor();
  assert.equal(await input().inputValue(), draft);
  await input().press('Enter');
  await page.getByText('建议先核对参与人数。', { exact: true }).waitFor();
  await idle(ordinary);
  await page.locator('.pi-quote-sent button').click();
  const sent = (await view(ordinary)).messages.filter((m) => m.role === 'user').at(-1);
  assert.equal(sent.text, draft);
  assert.equal(sent.replyTo.id, source.id);
  assert.equal(await page.locator('.pi-message-highlight').getAttribute('data-message-id'), source.id);
  await shot('02-reply');
  assert.equal(await cards().count(), 0);
  proof.checks.push('消息原文定位、精确选区、取消、冷启动和请求内容');
  await send(ordinary, collect, '已收集复核员的结果。');
  const child = (await state()).sessions.find((s) => s.isChild && s.parentId === ordinary);
  assert.equal(child.agent.id, agent.id);
  assert.equal(child.permission, 'ask');
  await shot('03-child-agent');
  proof.checks.push('独立 Pi 子任务获取模板，保持独立授权');
  await b('Doro助理').click();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  await send(owner, '列出现有资料', '资料已分成两个环节。');
  await input().fill('再说明周五安排');
  await page
    .locator('.pi-manager-chat .pi-message-assistant')
    .last()
    .getByRole('button', { name: '引用', exact: true })
    .click();
  await cards().waitFor();
  assert.equal(await input().inputValue(), '再说明周五安排');
  await shot('04-assistant-quote');
  await input().press('Enter');
  await page.getByText('周五先做书目复核。', { exact: true }).waitFor();
  await idle(owner);
  await page.locator('.pi-quote-sent button').click();
  await page.locator('.pi-manager-chat .pi-message-highlight').waitFor();
  await shot('05-assistant-jump');
  await input().fill('请安排复核员核对书目');
  await input().press('Enter');
  const completed = await eventually(
    async () => (await state()).tasks.find((t) => t.status === 'done'),
    '助理未核验角色任务',
    35000,
  );
  const worker = (await state()).sessions.find((s) => s.id === completed.sessionId);
  assert.equal(worker.agent.id, agent.id);
  await page.getByText('复核员已完成委托。', { exact: true }).waitFor();
  await shot('06-assistant-delivery');
  await client.closeWindow();
  await open();
  assert.equal((await view(ordinary)).messages.filter((m) => m.role === 'user')[1].replyTo.text, '书目复核');
  assert.equal(
    (await view(owner)).messages.filter((m) => m.role === 'user')[1].replyTo.text,
    '资料已分成两个环节。',
  );
  assert.deepEqual(proof.agentCalls, ['subagent', 'assistant-task']);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('助理引用与持久化、真实模板委派并重新验收');
  proof.passed = true;
  console.log('PASS', proof.checks);
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
