// Doro 主对话通过 doro_brief_schedule 设置/关闭每日简报，使用隔离 fixture 断言真实工具回执。
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
  toolText,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const output = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'),
  'doro-automation',
);
mkdirSync(output, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const tag = String(randomInt(100000, 999999));
const briefMarker = 'BRIEF_' + tag;
const qaMarker1 = 'QNA_ONE_' + tag;
const qaMarker2 = 'QNA_TWO_' + tag;

function futureTime() {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  // 选当天稍晚的时间，不依赖到点，也不受跨时区影响；后续用受控的立即生成验证简报。
  const target = Math.min(minutes + 60, 23 * 60 + 59);
  return `${String(Math.floor(target / 60)).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`;
}

const scheduleTime = futureTime();
const rejectTime = scheduleTime === '07:15' ? '07:16' : '07:15';
const enableAsk = `请每天 ${scheduleTime} 为我生成每日简报，我明确授权开启。`;
const rejectAsk = '今天午饭吃什么好呢？';
const rejectQuote = `每天 ${rejectTime} 为我生成每日简报`;
const closeAsk = '请关闭每日简报。';
const qaAsk1 = '你好，请用一句话介绍你自己。';
const qaAsk2 = '再确认一下，你能直接帮我做哪些事？';
const enableFinal = '已按你的明确要求开启每日简报。';
const rejectFinal = '未更改每日简报设置：本轮用户消息没有这样的明确授权。';
const closeFinal = '已按你的要求关闭每日简报。';
const qaReply1 = qaMarker1 + ' 我是 Doro，可以帮你整理简报和处理事项。';
const qaReply2 = qaMarker2 + ' 我可以整理简报、安排事项并在你授权时调整设置。';
const briefText = '今日简报：' + briefMarker + ' 目前没有需要特别处理的安排。';

function parseReceipt(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const failureText =
  /error|fail|reject|denied|invalid|forbidden|unauthori[sz]ed|失败|拒绝|无法|不允许|未授权|无效|错误|只能|必须|缺少|未找到|不匹配|仅支持|不在本轮|未出现|没有出现|不包含|未在.{0,8}找到|需要.{0,8}(?:授权|原话)/i;

function failedReceipt(value) {
  if (value == null) return true;
  if (typeof value === 'string') return !value.trim() || failureText.test(value);
  if (typeof value !== 'object') return true;
  if (
    value.ok === false ||
    value.success === false ||
    value.accepted === false ||
    value.rejected === true ||
    value.denied === true ||
    value.allowed === false ||
    value.valid === false ||
    value.changed === false ||
    value.skipped === true ||
    value.ignored === true ||
    value.unchanged === true ||
    value.applied === false
  )
    return true;
  if (value.error) return true;
  const text = [value.message, value.reason].filter((item) => typeof item === 'string').join(' ');
  return Boolean(text) && failureText.test(text);
}

function mentionsEnabled(node, enabled, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 3) return false;
  if (node.enabled === enabled) return true;
  return Object.values(node).some((item) => mentionsEnabled(item, enabled, depth + 1));
}

function expectedStateReceipt(value, time, enabled) {
  if (failedReceipt(value)) return false;
  if (typeof value === 'string')
    return value.includes(time) || /已|成功|enabled|disabled|saved|ok/i.test(value);
  if (!value || typeof value !== 'object') return false;
  return (
    mentionsEnabled(value, enabled) ||
    value.ok === true ||
    value.success === true ||
    value.accepted === true ||
    value.saved === true ||
    value.status === (enabled ? 'enabled' : 'disabled')
  );
}

const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  checks: [],
  screenshots: [],
};
const receipts = { enable: [], reject: [], close: [] };
const callTurns = new Map();
let briefAllowed = false;
let briefCalls = 0;
let endpoint, client, page, app;

const state = () => page.evaluate(() => window.friendPi.snapshot());
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const button = (name) => page.getByRole('button', { name, exact: true }).first();
const view = async () => {
  const id = (await state()).assistantId;
  assert.ok(id, 'Doro 助理尚未创建');
  return page.evaluate((session) => window.friendPi.view(session), id);
};

async function start() {
  ({ page, app } = await client.launch());
  await input().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await button('Doro助理').click();
  await button('助理设置').waitFor();
}

async function ask(text) {
  const before = (await view()).messages.length;
  await input().fill(text);
  await input().press('Enter');
  return eventually(
    async () => {
      const x = await view();
      if (x.session.status === 'failed' || x.pending?.length) throw Error('Doro 主对话失败');
      const added = x.messages.slice(before);
      const last = added.at(-1);
      if (x.session.status !== 'idle' || !last || last.role !== 'assistant' || !last.text) return undefined;
      return { before, added, final: last, view: x };
    },
    '等待 Doro 回复',
    90000,
  );
}

const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screenshots.push(name + '.png');
};

try {
  endpoint = await fixture((body, index) => {
    const briefRequest = !body.tools?.length && String(body.messages[0]?.content ?? '').includes('每日简报');
    if (briefRequest) {
      assert.ok(briefAllowed, '每日简报未启用前不应生成');
      assert.equal(body.tools?.length ?? 0, 0, '简报生成请求不得携带工具');
      assert.equal(briefCalls, 0, '只允许一次受控的无工具简报生成');
      assert.ok(!JSON.stringify(body.messages).includes(qaMarker1), '问答内容不得混入简报请求');
      assert.ok(!JSON.stringify(body.messages).includes(enableAsk), '设置对话不得混入简报请求');
      briefCalls++;
      return briefText;
    }
    assert.ok(toolNames(body).includes('doro_brief_schedule'), '主对话未收到 doro_brief_schedule');
    const last = body.messages.at(-1);
    const turn = last?.role === 'tool' ? callTurns.get(last.tool_call_id) : undefined;
    if (turn) {
      const raw = toolText(body).at(-1) ?? '';
      const value = parseReceipt(raw);
      receipts[turn].push({ raw, value });
      if (turn === 'enable') return enableFinal;
      if (turn === 'reject') return rejectFinal;
      if (turn === 'close') {
        if (!failedReceipt(value)) briefAllowed = false;
        return closeFinal;
      }
    }
    const user = lastUser(body);
    if (user === enableAsk) {
      // 开启指令发出后允许一次受控的无工具简报；真实配置仍由后续回执与快照断言。
      briefAllowed = true;
      const id = `enable_${index}`;
      callTurns.set(id, 'enable');
      return tool('doro_brief_schedule', { enabled: true, time: scheduleTime, quote: enableAsk }, id);
    }
    if (user === rejectAsk) {
      const id = `reject_${index}`;
      callTurns.set(id, 'reject');
      // quote 故意取自本轮用户原话之外，必须由宿主拒绝。
      return tool('doro_brief_schedule', { enabled: true, time: rejectTime, quote: rejectQuote }, id);
    }
    if (user === closeAsk) {
      const id = `close_${index}`;
      callTurns.set(id, 'close');
      return tool('doro_brief_schedule', { enabled: false, time: scheduleTime, quote: closeAsk }, id);
    }
    if (user === qaAsk1) return qaReply1;
    if (user === qaAsk2) return qaReply2;
    throw Error('未预料的用户消息: ' + user);
  });

  client = await isolatedApp(endpoint, exe);
  await start();
  await page.locator('.doro-welcome').waitFor();
  assert.equal((await state()).doroBrief.enabled, false, '初始不应启用每日简报');
  await shot('01-welcome');

  // 明确授权开启：模型按用户原话调用工具，回执写入真实持久配置。
  const enableTurn = await ask(enableAsk);
  assert.ok(enableTurn.final.text.includes(enableFinal));
  const enableTool = enableTurn.added.find((m) => m.tool === 'doro_brief_schedule');
  assert.ok(enableTool && !enableTool.error, '主对话缺少成功的 doro_brief_schedule 工具记录');
  const enableReceipt = receipts.enable[0];
  assert.ok(enableReceipt, '缺少开启每日简报的真实工具回执');
  assert.equal(failedReceipt(enableReceipt.value), false, '开启回执失败: ' + enableReceipt.raw);
  assert.equal(
    expectedStateReceipt(enableReceipt.value, scheduleTime, true),
    true,
    '开启回执未确认启用: ' + enableReceipt.raw,
  );
  const enabled = await eventually(async () => {
    const b = (await state()).doroBrief;
    return b.enabled && b.time === scheduleTime && b;
  }, '每日简报未持久启用');
  assert.equal(enabled.time, scheduleTime);
  await shot('02-enabled-chat');
  result.checks.push('主对话按用户原话调用 doro_brief_schedule，真实回执确认并写入持久启用配置');

  // 设置流程不污染问答：普通问答仍走正常回复，且不带简报内容。
  const qa1 = await ask(qaAsk1);
  assert.ok(qa1.final.text.includes(qaMarker1), '问答回复异常');
  assert.equal(qa1.final.text.includes(briefMarker), false, '简报内容泄漏进问答');
  assert.equal((await state()).doroBrief.enabled, true);
  assert.equal((await state()).doroBrief.time, scheduleTime);
  result.checks.push('设置每日简报后问答保持独立，未携带简报内容');

  // 不依赖到点：启用后用受控的立即生成走真实无工具简报 worker。
  const chatBeforeBrief = (await view()).messages.length;
  await button('助理设置').click();
  const briefSettings = page.locator('.doro-brief-settings');
  await briefSettings.waitFor();
  assert.equal(
    await briefSettings.getByLabel('生成时间', { exact: true }).inputValue(),
    scheduleTime,
    '设置面板未显示工具写入的时间',
  );
  await button('立即生成').waitFor();
  const beforeManual = (await state()).doroBrief;
  if (beforeManual.status === 'idle' || beforeManual.status === 'failed') await button('立即生成').click();
  const brief = await eventually(
    async () => {
      const b = (await state()).doroBrief;
      if (b.status === 'failed') throw Error('每日简报生成失败');
      return b.status === 'ready' && b;
    },
    '等待受控无工具简报',
    100000,
  );
  assert.ok(brief.text?.includes(briefMarker), '简报未返回预期内容');
  assert.equal(brief.enabled, true);
  assert.equal(briefCalls, 1, '应恰好生成一次受控简报');
  await button('关闭助理设置').click();
  await page.locator('.doro-brief-result').getByText(new RegExp(briefMarker)).first().waitFor();
  const afterBrief = await view();
  assert.equal(afterBrief.messages.length, chatBeforeBrief, '简报不应写入主对话');
  assert.equal(JSON.stringify(afterBrief).includes(briefMarker), false, '简报文本不得污染主对话');
  await shot('03-tool-less-brief');
  result.checks.push('启用后受控生成一次无工具简报，主对话历史未被简报写入');

  // 简报生成之后再次问答，确认日常设置与后台简报没有污染问答。
  const qa2 = await ask(qaAsk2);
  assert.ok(qa2.final.text.includes(qaMarker2), '简报后的问答回复异常');
  assert.equal(qa2.final.text.includes(briefMarker), false, '简报内容泄漏进后续问答');
  assert.equal(JSON.stringify(qa2.added).includes(briefMarker), false, '后续问答记录被简报污染');
  assert.equal((await state()).doroBrief.text, brief.text);
  result.checks.push('简报生成后继续问答正常，主对话与简报内容互不污染');

  // 重启确认启用配置和简报结果持久化。
  const assistantId = (await state()).assistantId;
  await client.closeWindow();
  await start();
  const persisted = (await state()).doroBrief;
  assert.equal((await state()).assistantId, assistantId);
  assert.equal(persisted.enabled, true, '重启后启用配置丢失');
  assert.equal(persisted.time, scheduleTime);
  assert.ok(persisted.text?.includes(briefMarker), '重启后简报结果丢失');
  assert.equal(briefCalls, 1, '重启不应重复生成简报');
  result.checks.push('重启后每日简报启用配置与最近结果保留，未重复生成');

  // 无关 quote 被拒：模型伪造不在用户本轮原话中的安排，真实回执必须拒绝。
  const rejectTurn = await ask(rejectAsk);
  assert.ok(rejectTurn.final.text.includes(rejectFinal));
  const rejectTool = rejectTurn.added.find((m) => m.tool === 'doro_brief_schedule');
  assert.ok(rejectTool?.error, '主对话未记录 doro_brief_schedule 拒绝错误');
  const rejectReceipt = receipts.reject[0];
  assert.ok(rejectReceipt?.raw, '缺少无关 quote 的真实工具回执');
  assert.equal(failedReceipt(rejectReceipt.value), true, '无关 quote 未被拒绝: ' + rejectReceipt.raw);
  const afterReject = (await state()).doroBrief;
  assert.equal(afterReject.enabled, true, '拒绝后不应改动启用状态');
  assert.equal(afterReject.time, scheduleTime, '拒绝后不应改动简报时间');
  assert.equal(afterReject.text, brief.text, '拒绝后不应改动简报内容');
  assert.equal(briefCalls, 1, '拒绝后不应触发生成');
  await shot('04-unrelated-quote-rejected');
  result.checks.push('无关 quote 被真实工具回执拒绝，原每日简报配置与内容保持不变');

  // 用户明确要求关闭：写入禁用配置，重启后确认不再启用。
  const closeTurn = await ask(closeAsk);
  assert.ok(closeTurn.final.text.includes(closeFinal));
  const closeTool = closeTurn.added.find((m) => m.tool === 'doro_brief_schedule');
  assert.ok(closeTool && !closeTool.error, '主对话缺少成功的关闭工具记录');
  const closeReceipt = receipts.close[0];
  assert.ok(closeReceipt, '缺少关闭每日简报的真实工具回执');
  assert.equal(failedReceipt(closeReceipt.value), false, '关闭回执失败: ' + closeReceipt.raw);
  assert.equal(
    expectedStateReceipt(closeReceipt.value, scheduleTime, false),
    true,
    '关闭回执未确认禁用: ' + closeReceipt.raw,
  );
  const disabled = await eventually(async () => {
    const b = (await state()).doroBrief;
    return b.enabled === false && b;
  }, '每日简报未关闭');
  assert.equal(disabled.time, scheduleTime);
  assert.equal(briefCalls, 1);
  await client.closeWindow();
  await start();
  const closed = (await state()).doroBrief;
  assert.equal(closed.enabled, false, '重启后每日简报仍处于启用状态');
  assert.equal(closed.time, scheduleTime);
  assert.equal(briefCalls, 1, '关闭后不应再生成简报');
  await shot('05-restart-disabled');
  result.checks.push('用户要求关闭后真实回执确认禁用，重启确认不再启用且无额外简报生成');

  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  result.passed = true;
  console.log('PASS Doro automation', result.checks);
} catch (error) {
  result.error = error.name;
  result.line = error.stack
    ?.split('\n')
    .find((line) => line.includes('pi-doro-automation-desktop.mjs:'))
    ?.split('mjs:')
    .at(-1);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client?.close();
  await endpoint?.close();
}
