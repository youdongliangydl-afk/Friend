import { isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomInt } from 'node:crypto';

const exe = process.argv[2] === 'dev' ? undefined : resolve(process.argv[2]);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-capabilities');
assert.ok(process.argv.includes('--live'));
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
  ),
);
const capabilityId = 'dedupe-strings';
const cl = await isolatedApp(undefined, exe, { live: true }),
  result = { sourceSha256, capabilityId, passed: false, checks: [] };
const check = (t) => result.checks.push(t);

function balancedEnd(text, start) {
  const close = text[start] === '{' ? '}' : ']';
  let depth = 0,
    quoted = false,
    escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return ch === close ? i : -1;
    }
  }
  return -1;
}

const startsJson = (text) => text.length > 1 && (text[0] === '{' || text[0] === '[' || text[0] === '"');

function* jsonObjects(value, depth = 0) {
  if (depth > 12 || value == null) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (startsJson(text)) {
      try {
        yield* jsonObjects(JSON.parse(text), depth + 1);
        return;
      } catch {}
    }
    for (let i = 0; i < value.length; i++) {
      if (value[i] !== '{' && value[i] !== '[') continue;
      const end = balancedEnd(value, i);
      if (end < 0) continue;
      try {
        yield* jsonObjects(JSON.parse(value.slice(i, end + 1)), depth + 1);
      } catch {}
      i = end;
    }
    return;
  }
  if (typeof value === 'object') {
    yield value;
    for (const child of Object.values(value)) yield* jsonObjects(child, depth + 1);
  }
}

function receiptVersion(object) {
  const version =
    typeof object.version === 'string' && object.version.trim() !== ''
      ? Number(object.version)
      : object.version;
  return Number.isInteger(version) ? version : undefined;
}

function receiptsFrom(entries, id, withOutput = false) {
  const found = [];
  for (const entry of entries) {
    for (const object of jsonObjects(entry)) {
      if (!object || typeof object !== 'object' || Array.isArray(object)) continue;
      if (object.id !== id || receiptVersion(object) === undefined) continue;
      if (withOutput && !('output' in object)) continue;
      found.push(object);
    }
  }
  return found;
}

function parseDeep(value, depth = 0) {
  if (depth > 4 || typeof value !== 'string') return value;
  const text = value.trim();
  if (startsJson(text)) {
    try {
      return parseDeep(JSON.parse(text), depth + 1);
    } catch {}
  }
  return value;
}

function unwrapResult(output) {
  let value = parseDeep(output);
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.result !== undefined &&
    value.values === undefined &&
    value.counts === undefined
  ) {
    value = parseDeep(value.result);
  }
  return value;
}

function extractValues(output) {
  const value = unwrapResult(output);
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && value.values !== undefined) return parseDeep(value.values);
  return value;
}

function extractCounts(output) {
  const value = unwrapResult(output);
  if (value && typeof value === 'object' && value.counts !== undefined) return parseDeep(value.counts);
  return value;
}

const trimDedupe = (values) => {
  const seen = new Set();
  const kept = [];
  for (const raw of values) {
    const cleaned = raw.trim();
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(cleaned);
  }
  return { values: kept };
};

const countGroups = (values) => {
  const keys = new Map();
  const counts = {};
  for (const raw of values) {
    const cleaned = raw.trim();
    const lower = cleaned.toLowerCase();
    if (!keys.has(lower)) {
      keys.set(lower, cleaned);
      counts[cleaned] = 0;
    }
    counts[keys.get(lower)] += 1;
  }
  return { counts };
};

const labelIs = (row, name) => row.label === name || String(row.label).endsWith('.' + name);

let page;
try {
  ({ page } = await cl.launch());
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const rows = (id) => page.evaluate((id) => window.friendPi.trajectory(id), id);
  const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const picker = () => page.getByRole('button', { name: '切换会话模式', exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
  const shot = (name) =>
    page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  const newChat = async () => {
    const seen = new Set((await state()).sessions.map((s) => s.id));
    await page.keyboard.press('Meta+n');
    const id = await eventually(
      async () => (await state()).sessions.find((s) => !seen.has(s.id))?.id,
      'fresh',
    );
    await page.locator('[data-visible-session="' + id + '"]').waitFor();
    await box().waitFor();
    return id;
  };
  const send = async (id, text, timeout = 75000) => {
    const offset = (await view(id)).messages.length;
    await box().fill(text);
    await box().press('Enter');
    return eventually(
      async () => {
        const v = await view(id);
        if (v.session.status === 'failed') throw Error('send failed');
        return (
          v.session.status === 'idle' &&
          v.messages.slice(offset).findLast((m) => m.role === 'assistant' && m.text)?.text
        );
      },
      'answer',
      timeout,
    );
  };
  await box().waitFor();

  const firstInput = [' Apple ', 'banana', 'APPLE', ' Banana ', 'cherry', 'CHERRY'];
  const firstExpected = trimDedupe(firstInput);
  const secondInput = [' Apple ', 'banana', 'APPLE', ' cherry', 'CHERRY', 'banana'];
  const secondExpected = countGroups(secondInput);

  const id = await newChat();
  assert.equal((await view(id)).session.agentMode, 'ptc', '新建会话默认 PTC');
  await picker().click();
  const builtinOptions = await page
    .locator('[role="option"]:visible')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-mode')));
  assert.deepEqual([...builtinOptions].sort(), ['create', 'ptc', 'standard'], '模式选择器包含创造模式');
  await page.getByRole('option', { name: /创造模式/ }).click();
  await eventually(async () => (await view(id)).session.agentMode === 'create', '切换创造模式');
  check('新建会话默认 PTC，通过标题栏模式选择器切换到创造模式');

  const firstResponse = await send(
    id,
    [
      '请开发一个全新的可复用能力并在同一轮试运行：能力 ID 用 ' +
        capabilityId +
        '，名称为「字符串去重」，描述说明先清理首尾空格再按不区分大小写去重。输入是 {values:string[]}。',
      '处理规则：对每个字符串先去掉首尾空格，再按不区分大小写比较去重，保留首次出现的原始顺序，并输出每组首次出现时清理后的文本，返回格式为 {values:string[]}。',
      "例如输入 {values:[' Apple ','banana','APPLE',' Banana ']} 输出 {values:['Apple','banana']}。",
      '请直接调用 define_capability 创建（expectedVersion: 0），code 形如 return ...input.values...，tests 至少包含两例（每例有 input:{values:[...]} 和 expected:{values:[...]}）。',
      '创建后请在同一轮调用 run_capability 试运行 {id:' +
        JSON.stringify(capabilityId) +
        ',input:' +
        JSON.stringify({ values: firstInput }) +
        '}，并把实际返回的 output 结果告诉我。',
      '不要写本地文件、执行命令或联网。',
    ].join(''),
    90000,
  );
  const v1 = await view(id);
  const tool1 = v1.messages.filter((m) => m.tool && !m.error);
  const def1 = tool1.filter((m) => m.tool === 'define_capability');
  const run1 = tool1.filter((m) => m.tool === 'run_capability');
  const firstDefineAt = v1.messages.findIndex((m) => m.tool === 'define_capability' && !m.error);
  const firstRunAt = v1.messages.findIndex((m) => m.tool === 'run_capability' && !m.error);
  assert.ok(def1.length >= 1 && run1.length >= 1, '首轮需同时调用 define_capability 和 run_capability');
  assert.ok(firstDefineAt >= 0 && firstRunAt > firstDefineAt, '首轮需先定义后试运行');
  const firstReceipts = receiptsFrom(run1, capabilityId, true);
  assert.ok(firstReceipts.length >= 1, '首次 run_capability 需返回 {id,version,output} 回执');
  const firstReceipt = firstReceipts.at(-1);
  assert.equal(receiptVersion(firstReceipt), 1, '首次能力版本应为 1');
  const firstValues = extractValues(firstReceipt.output);
  assert.deepEqual(firstValues, firstExpected.values);
  assert.ok(
    firstResponse.includes('Apple') && firstResponse.includes('banana') && firstResponse.includes('cherry'),
    '首轮回答应给出试运行结果',
  );
  check('同一轮 define_capability 创建并 run_capability 试运行，版本 1 的去重结果正确');

  const secondResponse = await send(
    id,
    [
      '请直接修订刚才同一个 ' +
        capabilityId +
        ' 能力（expectedVersion: 1），保持能力 ID、名称、描述以及输入 {values:string[]}、先去首尾空格、按不区分大小写分组的规则不变，但把输出改为计数：',
      '返回 {counts: Record<string, number>}，键为每组首次出现时清理后的文本，值为该组出现次数，键按首次出现顺序排列。',
      '请同步更新 tests 至少两例，使 expected 为 {counts:{...}}。',
      '更新后请在同一轮调用 run_capability 试运行 {id:' +
        JSON.stringify(capabilityId) +
        ',input:' +
        JSON.stringify({ values: secondInput }) +
        '}，并把实际返回的 output 结果告诉我。',
      '不要写本地文件、执行命令或联网。',
    ].join(''),
    90000,
  );
  const v2 = await view(id);
  const tool2 = v2.messages.filter((m) => m.tool && !m.error);
  const def2 = tool2.filter((m) => m.tool === 'define_capability');
  const run2 = tool2.filter((m) => m.tool === 'run_capability');
  const lastDefAt = v2.messages.findLastIndex((m) => m.tool === 'define_capability' && !m.error);
  const lastRunAt = v2.messages.findLastIndex((m) => m.tool === 'run_capability' && !m.error);
  assert.ok(def2.length >= 2, '第二条消息应再次调用 define_capability 修订');
  assert.ok(run2.length >= 2, '修订同轮应再次试运行');
  assert.ok(lastRunAt > lastDefAt, '修订轮需先更新再试运行');
  const run2Receipts = receiptsFrom(run2, capabilityId, true);
  const secondReceipt = run2Receipts.filter((r) => receiptVersion(r) === 2).at(-1);
  assert.ok(secondReceipt, '修订后版本应升为 2');
  const secondCounts = extractCounts(secondReceipt.output);
  assert.deepEqual(secondCounts, secondExpected.counts);
  assert.deepEqual(Object.keys(secondCounts), Object.keys(secondExpected.counts));
  assert.ok(
    secondResponse.includes('Apple') &&
      secondResponse.includes('banana') &&
      secondResponse.includes('cherry'),
    '修订回答应给出计数结果',
  );
  check('同一会话第二条消息修订能力为计数版本 2，试运行计数与键顺序正确');
  await shot('00-capability-chat');

  await tab('轨迹');
  await page.locator('.pi-trace-row').filter({ hasText: 'define_capability' }).first().waitFor();
  const createTrace = await rows(id);
  const defineRows = createTrace.filter((row) => !row.error && labelIs(row, 'define_capability'));
  const runRows = createTrace.filter((row) => !row.error && labelIs(row, 'run_capability'));
  assert.ok(defineRows.length >= 2 && runRows.length >= 2, '轨迹需记录两次真实定义和两次试运行');
  await shot('01-create-trace');
  await tab('对话');
  check('轨迹记录两次真实定义与试运行，已保存创造模式轨迹截图');

  const next = await newChat();
  if ((await view(next)).session.agentMode !== 'ptc') {
    await picker().click();
    await page.locator('[data-mode="ptc"]:visible').click();
    await eventually(async () => (await view(next)).session.agentMode === 'ptc', '切换 PTC 模式');
  }
  const tokenA = 'Alder' + randomInt(1000, 9999);
  const tokenB = 'Birch' + randomInt(1000, 9999);
  const ptcInput = [
    ` ${tokenA} `,
    tokenB,
    tokenA.toUpperCase(),
    ` ${tokenB.toUpperCase()}  `,
    tokenA,
    tokenB,
  ];
  const ptcExpected = countGroups(ptcInput);
  const ptcAnswer = await send(
    next,
    [
      '请运行已保存的能力 ' +
        capabilityId +
        '。',
      '只运行一次，input 必须原样使用以下 JSON，不要改动大小写或空格：' +
        JSON.stringify({ values: ptcInput }) +
        '。',
      '不要传 version，使用最新版本。请把实际返回的 {id,version,output} 原样转成 JSON 回复给我。',
      '不要调用其他工具，不要写本地文件、执行命令或联网。',
    ].join(''),
    90000,
  );
  const ptcView = await view(next);
  const ptcTools = ptcView.messages.filter((m) => m.tool && !m.error);
  const ptcTrace = await rows(next);
  assert.ok(!ptcTools.some((m) => m.tool === 'define_capability'), 'PTC 会话应直接运行已有能力而非重新定义');
  const ptcRunRows = ptcTrace.filter((row) => !row.error && labelIs(row, 'run_capability'));
  assert.ok(ptcRunRows.length >= 1, 'PTC 轨迹需记录 run_capability 调用');
  const ptcReceipts = [
    ...receiptsFrom(ptcTools, capabilityId, true),
    ...receiptsFrom(ptcTrace, capabilityId, true),
  ].filter((r) => receiptVersion(r) === 2);
  assert.ok(ptcReceipts.length >= 1, '跨会话运行需返回版本 2 的持久化回执');
  const ptcReceipt = ptcReceipts.at(-1);
  assert.equal(ptcReceipt.id, capabilityId);
  assert.equal(receiptVersion(ptcReceipt), 2);
  const ptcCounts = extractCounts(ptcReceipt.output);
  assert.deepEqual(ptcCounts, ptcExpected.counts);
  assert.deepEqual(Object.keys(ptcCounts), Object.keys(ptcExpected.counts));
  for (const [key, count] of Object.entries(ptcExpected.counts)) {
    assert.ok(ptcAnswer.includes(key), 'PTC 回答应包含计数键 ' + key);
    assert.ok(ptcAnswer.includes(String(count)), 'PTC 回答应包含计数次数 ' + count);
  }
  result.evidence = {
    create: {
      tools: [...new Set(tool2.map((m) => m.tool))],
      first: {
        input: firstInput,
        expected: firstExpected.values,
        observed: firstValues,
        version: receiptVersion(firstReceipt),
      },
      second: {
        input: secondInput,
        expected: secondExpected.counts,
        observed: secondCounts,
        version: receiptVersion(secondReceipt),
      },
    },
    crossSession: {
      mode: 'ptc',
      tools: [...new Set(ptcTools.map((m) => m.tool))],
      input: ptcInput,
      expected: ptcExpected.counts,
      observed: ptcCounts,
      version: receiptVersion(ptcReceipt),
      traceRows: ptcRunRows.length,
    },
  };

  await tab('轨迹');
  await page.locator('.pi-trace-row').first().waitFor();
  const subcalls = page.getByRole('button', { name: '子调用', exact: true });
  if (await subcalls.count()) {
    await subcalls.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    if (await subcalls.isVisible().catch(() => false)) await subcalls.click();
  }
  await page.locator('.pi-trace-row').filter({ hasText: 'run_capability' }).first().waitFor();
  await shot('02-ptc-trace');
  check('全新 PTC 会话用随机输入跨会话调用版本 2 能力，持久化回执中的实际输出与独立计算一致');
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.message = String(e.message).slice(0, 500);
  result.at = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-capabilities-live.mjs:'))
    ?.split('mjs:')
    .pop();
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(result);
  await cl.close();
}
