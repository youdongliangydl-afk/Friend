// Opt-in real model acceptance: one delegated child, wait_agent verification, and a send_message follow-up on distinct files.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, isolatedApp } from './pi-desktop-fixture.mjs';

const args = process.argv.slice(2);
const positional = args.filter((arg) => arg !== '--live');
const target = positional[0];
assert.ok(args.includes('--live') && target, '需要测试入口和 --live');
const exe = target === 'dev' ? undefined : resolve(target);
const out = positional[1]
  ? resolve(positional[1])
  : resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'work-session-live');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
    'utf8',
  ),
);
const result = {
  sourceSha256,
  packaged: !!exe,
  passed: false,
  checks: [],
  counts: {},
  statuses: {},
  screenshots: [],
  errors: [],
};
const code = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
const codeA = code();
const codeB = code();
const fileA = 'evidence-a.txt';
const fileB = 'evidence-b.txt';
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const norm = (text) =>
  String(text ?? '')
    .replace(/[`\s]/g, '')
    .toUpperCase();
const countTools = (messages) => {
  const counts = {};
  for (const message of messages) {
    const name = message.tool ?? 'unknown';
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
};
const prompt = [
  '请严格按顺序完成，且你自己绝不调用 read、不执行命令、不写入、不联网：',
  `1. 调用 spawn_agent 一次，title 填 Evidence，prompt 要求子 Agent 只用 read 读取当前工作目录中的 ${fileA}，只返回文件里的校验码，禁止执行命令、写入、联网或使用其他工具。`,
  '2. 拿到子任务 id 后，调用 wait_agent（timeoutMs 用 60000）等待并核验返回结果确实包含 A 的校验码；若返回 active 或 pending，继续调用 wait_agent，直到拿到包含 A 校验码的结果并记住该 id 和校验码。',
  `3. 用 send_message 给同一个 id 追加消息，要求子 Agent 只用 read 读取当前工作目录中的 ${fileB}，只返回文件里的校验码，禁止执行命令、写入、联网或使用其他工具。`,
  '4. 再次调用 wait_agent（timeoutMs 用 60000）等待并核验；若返回 active 或 pending，继续调用 wait_agent，直到拿到包含 B 校验码的结果。',
  '5. 两次核验都完成后，只回复一行：<A校验码>|<B校验码>，必须同时原样包含两个校验码，不要输出其他内容。',
  '只使用 spawn_agent、wait_agent、send_message，必须复用同一个子任务 id，不要再次 spawn_agent，不要读取文件。',
].join('\n');
assert.ok(!prompt.includes(codeA) && !prompt.includes(codeB), '父提示不得包含随机值');

const client = await isolatedApp(undefined, exe, { live: true });
let workspace;
const secrets = [
  process.env.FRIEND_API_KEY,
  process.env.FRIEND_BASE_URL,
  process.env.FRIEND_MODEL,
  client.root,
  client.data,
  client.workspace,
  codeA,
  codeB,
].filter(Boolean);
function redact(value) {
  let text = String(value ?? '');
  for (const secret of secrets) text = text.split(secret).join('[redacted]');
  return text.replace(/(?:\/Users\/|\/home\/|\/private\/var\/|\/var\/folders\/)[^\s'")]+/g, '[local-path]');
}

const saved = {};
function seedEvidence(folder) {
  workspace = resolve(folder);
  assert.ok(workspace.startsWith(client.root + '/'), '证据必须写入隔离的会话工作区');
  mkdirSync(workspace, { recursive: true });
  for (const [name, value] of [
    [fileA, codeA],
    [fileB, codeB],
  ]) {
    const path = join(workspace, name);
    writeFileSync(path, `证据代号：${value}\n`);
    const before = statSync(path);
    saved[name] = {
      path,
      bytes: readFileSync(path),
      ino: before.ino,
      mtimeMs: before.mtimeMs,
      ctimeMs: before.ctimeMs,
    };
  }
}
function assertFilesUnchanged() {
  for (const [name, before] of Object.entries(saved)) {
    const now = statSync(before.path);
    assert.deepEqual(readFileSync(before.path), before.bytes, `${name} 内容被修改`);
    assert.equal(now.ino, before.ino, `${name} 被替换`);
    assert.equal(now.mtimeMs, before.mtimeMs, `${name} 修改时间变化`);
    assert.equal(now.ctimeMs, before.ctimeMs, `${name} 变更时间变化`);
  }
}

let page;
const action = (payload) => page.evaluate((payload) => window.friendPi.act(payload), payload);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const composer = () =>
  page.locator('.pi-ordinary-chat').first().getByRole('textbox', { name: '输入消息', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  if (!result.screenshots.includes(name + '.png')) result.screenshots.push(name + '.png');
};
function readTargetName(pending, sessionWorkspace) {
  const raw =
    typeof pending.target === 'string' ? pending.target : `${pending.title ?? ''}\n${pending.detail ?? ''}`;
  if (typeof pending.target === 'string') {
    for (const name of [fileA, fileB]) {
      if (
        pending.target === name ||
        resolve(sessionWorkspace, pending.target) === join(sessionWorkspace, name)
      )
        return name;
    }
  }
  return [fileA, fileB].find((name) => raw.includes(name));
}
const answered = new Set();
async function answerPending(sessionId, sessionView, sessionWorkspace) {
  for (const pending of sessionView.pending) {
    if (pending.kind === 'approval' && pending.tool === 'read') {
      if (!readTargetName(pending, sessionWorkspace)) throw new Error('出现未预期的 read 目标');
      if (answered.has(pending.id)) continue;
      const options = pending.options ?? [];
      const allow =
        options.find((option) => /一次|本次|仅/.test(option) && !/拒绝|不允许/.test(option)) ??
        options.find((option) => !/拒绝|不允许|deny|取消/i.test(option));
      const value = allow ?? (options.length ? undefined : true);
      if (value === undefined) throw new Error('没有可用的精确 read 批准选项');
      answered.add(pending.id);
      if ((await action({ type: 'answer', id: sessionId, requestId: pending.id, value }))?.message)
        throw new Error('未能批准精确 read 请求');
      continue;
    }
    throw new Error(
      '出现未预期的权限请求：' + (pending.kind === 'approval' ? (pending.tool ?? '未知工具') : '问答'),
    );
  }
}
async function drive(parentId, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const session of (await snap()).sessions) {
      const sessionView = await view(session.id);
      if (sessionView.pending.length)
        await answerPending(session.id, sessionView, resolve(sessionView.session.workspace || workspace));
    }
    const sessions = (await snap()).sessions;
    if (sessions.some((session) => ['failed', 'interrupted'].includes(session.status)))
      throw new Error('会话出现失败或中断');
    const parentView = await view(parentId);
    const last = parentView.messages.at(-1);
    if (
      !sessions.some((session) => session.status !== 'idle') &&
      !parentView.pending.length &&
      last?.role === 'assistant' &&
      !last.tool
    )
      return parentView;
    await wait(300);
  }
  throw new Error('等待真实模型超时');
}

try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(redact(error.message)));
  await composer().waitFor();
  const parent = await eventually(
    async () => (await snap()).sessions.find((session) => !session.parentId),
    '未找到工作会话',
  );
  seedEvidence((await view(parent.id)).session.workspace);
  await composer().fill(prompt);
  await composer().press('Enter');
  const parentView = await drive(parent.id, 300000);
  const sessions = (await snap()).sessions;
  const children = sessions.filter((session) => session.parentId === parent.id);
  const parentTools = parentView.messages.filter((message) => message.role === 'tool');
  const toolText = (message) => String(message.text ?? '');
  const success = (message) => !message.error && !message.running;
  result.counts = { parent: countTools(parentTools), children: children.length };
  result.statuses = { parent: parentView.session.status };
  assert.equal(children.length, 1, '必须恰好委派一个子任务');
  const child = children[0];
  const childView = await view(child.id);
  const childTools = childView.messages.filter((message) => message.role === 'tool');
  result.counts.child = countTools(childTools);
  result.statuses.child = child.status;
  assert.equal(resolve(childView.session.workspace), workspace, '父子工作区不一致');

  const allowedParentTools = new Set([
    'spawn_agent',
    'list_agent_models',
    'wait_agent',
    'stop_agent',
    'list_agents',
    'send_message',
  ]);
  for (const message of parentTools)
    assert.ok(allowedParentTools.has(message.tool), '父会话出现了本地或未预期的工具调用');
  assert.ok(!parentTools.some((message) => message.tool === 'read'), '父会话不得直接读取文件');
  const spawnCalls = parentTools.filter((message) => message.tool === 'spawn_agent');
  const waitCalls = parentTools.filter((message) => message.tool === 'wait_agent');
  const sendCalls = parentTools.filter((message) => message.tool === 'send_message');
  assert.equal(spawnCalls.filter(success).length, 1, '父会话必须成功调用 spawn_agent 一次');
  assert.ok(sendCalls.filter(success).length >= 1, '父会话必须通过 send_message 追加消息');
  assert.ok(waitCalls.length >= 2, '父会话必须至少两次调用 wait_agent');
  for (const call of waitCalls) {
    assert.ok(success(call), 'wait_agent 不得失败');
    assert.ok(toolText(call).includes(child.id), '每次 wait_agent 都必须核验同一个 child');
  }
  const spawn = spawnCalls.find(success);
  const send = sendCalls.find((message) => success(message) && toolText(message).includes(child.id));
  const waitA = waitCalls.find((message) => success(message) && toolText(message).includes(codeA));
  const waitB = waitCalls.find((message) => success(message) && toolText(message).includes(codeB));
  assert.ok(toolText(spawn).includes(child.id), 'spawn_agent 回执应包含实际 child id');
  assert.ok(send, 'send_message 必须发往同一个 child');
  assert.ok(waitA, 'wait_agent 必须核验到第一个证据值');
  assert.ok(waitB, 'wait_agent 必须核验到第二个证据值');
  const at = (message) => parentView.messages.indexOf(message);
  assert.ok(at(spawn) < at(waitA), '应在 spawn_agent 之后用 wait_agent 核验');
  assert.ok(at(waitA) < at(send), '第一次 wait_agent 核验后才通过 send_message 跟进');
  assert.ok(at(send) < at(waitB), 'send_message 后必须再次用 wait_agent 核验');

  assert.equal(child.status, 'idle', '子任务应已完成');
  for (const message of childTools) {
    assert.equal(message.tool, 'read', '子 Agent 本地工具只能使用 read');
    assert.ok(success(message), '子 Agent 的 read 不得失败');
  }
  const childWorkspace = resolve(childView.session.workspace || workspace);
  const readTarget = (message) => {
    if (typeof message.file !== 'string') return undefined;
    for (const name of [fileA, fileB]) {
      if (message.file === name || resolve(childWorkspace, message.file) === join(childWorkspace, name))
        return name;
    }
    throw new Error('read 目标不是指定的证据文件');
  };
  const childTurns = childView.messages.filter((message) => message.role === 'user');
  assert.equal(childTurns.length, 2, '同一子会话应收到两次任务消息');
  assert.ok(String(childTurns[0].text ?? '').includes(fileA), '首轮任务应要求读取第一个证据文件');
  assert.ok(String(childTurns[1].text ?? '').includes(fileB), '跟进任务应要求读取第二个证据文件');
  const secondUser = childView.messages.indexOf(childTurns[1]);
  const firstReads = childView.messages.slice(0, secondUser).filter((message) => message.role === 'tool');
  const followUpReads = childView.messages.slice(secondUser).filter((message) => message.role === 'tool');
  assert.equal(
    firstReads.length + followUpReads.length,
    childTools.length,
    '子会话工具调用应全部属于两轮任务',
  );
  assert.ok(firstReads.length >= 1, '首轮至少执行一次 read');
  assert.ok(followUpReads.length >= 1, '跟进轮至少执行一次 read');
  for (const message of firstReads) {
    assert.ok(String(message.text ?? '').includes(codeA), '首轮 read 应包含第一个证据值');
    assert.ok(!String(message.text ?? '').includes(codeB), '首轮 read 不得包含第二个证据值');
    const name = readTarget(message);
    if (name) assert.equal(name, fileA, '首轮 read 目标应为第一个证据文件');
  }
  for (const message of followUpReads) {
    assert.ok(String(message.text ?? '').includes(codeB), '跟进轮 read 应包含第二个证据值');
    assert.ok(!String(message.text ?? '').includes(codeA), '跟进轮 read 不得包含第一个证据值');
    const name = readTarget(message);
    if (name) assert.equal(name, fileB, '跟进轮 read 目标应为第二个证据文件');
  }
  assertFilesUnchanged();

  const finalAnswer = parentView.messages.findLast(
    (message) => message.role === 'assistant' && !message.tool,
  )?.text;
  assert.ok(finalAnswer, '父会话缺少最终回复');
  const answer = norm(finalAnswer);
  assert.ok(answer.includes(norm(codeA)), '父回复缺少第一个随机值');
  assert.ok(answer.includes(norm(codeB)), '父回复缺少第二个随机值');
  await shot('work-session-live');
  result.checks.push(
    'parent spawned one real child and verified the first evidence value with wait_agent',
    'send_message followed up on the same child and wait_agent verified the second value',
    'child used only read on two distinct evidence files and both files stayed unchanged',
    'parent final reply contained both random evidence values',
  );
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS work-session-live real model delegation, wait verification, follow-up, two values');
} catch (error) {
  result.errors.push(redact(error?.stack ?? String(error)));
  throw error;
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
}
