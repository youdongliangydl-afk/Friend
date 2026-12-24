// Isolated desktop acceptance: real Pi codemode paginates large JSON reads and the model verifies a deliverable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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

const executable = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-ptc-batch-desktop.mjs [App 可执行文件绝对路径]');
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'ptc-batch');
mkdirSync(out, { recursive: true });
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256,
  packaged: !!executable,
  checks: [],
  screenshots: [],
  errors: [],
  evidence: [],
};

const privateA = 'PTC_BATCH_PRIVATE_A_7203';
const privateB = 'PTC_BATCH_PRIVATE_B_3581';
const outsideMarker = 'PTC_BATCH_OUTSIDE_9381';
const prompt = 'PTCBATCH_4821 批量读取工作区 JSON 并核验交付物。';
const answer = '已完成批量读取与交付物核验。';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const pad = 'pad0123456789abcdef';
function buildA() {
  const items = [];
  for (let i = 0; i < 1000; i++)
    items.push({
      id: `a-${i}`,
      bucket: i % 5,
      value: i % 97,
      pad,
      ...(i === 999 && { token: privateA }),
    });
  return items;
}
function buildB() {
  const items = [];
  for (let i = 0; i < 1000; i++) {
    const base = i < 500 ? i : i - 500;
    items.push({
      id: i < 500 ? `a-${i}` : `b-${base}`,
      bucket: base % 5,
      value: base % 97,
      pad,
      ...(i === 999 && { token: privateB }),
    });
  }
  return items;
}
const aItems = buildA();
const bItems = buildB();
const rawA = JSON.stringify(aItems);
const rawB = JSON.stringify(bItems);
assert.ok(rawA.length > 40_000 && rawA.length <= 80_000, 'a.json 应为 40000-80000 字符');
assert.ok(rawB.length > 40_000 && rawB.length <= 80_000, 'b.json 应为 40000-80000 字符');
const hashA = sha256(rawA);
const hashB = sha256(rawB);
const sizeB = Buffer.byteLength(rawB);
const merged = new Map();
for (const item of [...aItems, ...bItems]) merged.set(item.id, item);
const uniqueItems = [...merged.values()];
const expected = {
  sizes: [aItems.length, bItems.length, aItems.length],
  unique: uniqueItems.length,
  sum: uniqueItems.reduce((total, item) => total + item.value, 0),
  buckets: [...new Set(uniqueItems.map((item) => item.bucket))].sort((left, right) => left - right),
  denied: true,
  process: 'undefined',
  fetch: 'undefined',
};
const pagesA = Math.ceil(rawA.length / 60_000);
const pagesB = Math.ceil(rawB.length / 60_000);
const expectedOkReads = pagesA + pagesB;

const script = `
  const [[a, b, copy], [rawB, rawA], single, partial] = await Promise.all([
    readJsonBatch(["a.json","b.json","a.json"]),
    readTextBatch(["b.json","a.json"]),
    readJson("a.json"),
    readJsonBatchSettled(["b.json","escape-link.json","b.json"])
  ]);
  if (!partial[0].ok || partial[1].ok || partial[1].value!==undefined ||
      !partial[2].ok || partial[0].value.length!==b.length || partial[0].value===partial[2].value)
    throw Error("Partial failure or duplicate isolation was lost");
  if (rawA !== JSON.stringify(copy) || rawB !== JSON.stringify(b) || single.length!==a.length)
    throw Error("Text and JSON snapshots disagree");
  const merged = new Map();
  for (const item of [...a, ...b]) merged.set(item.id, item);
  const unique = [...merged.values()];
  const attempts = await Promise.allSettled([
    tools.read({ path: "../outside.json" }),

  ]);
  return {
    sizes: [a.length, b.length, single.length],
    unique: unique.length,
    sum: unique.reduce((total, item) => total + item.value, 0),
    buckets: [...new Set(unique.map((item) => item.bucket))].sort((left, right) => left - right),
    denied: attempts.every((attempt) => attempt.status === "rejected"),
    process: typeof process,
    fetch: typeof fetch,
  };
`;

function scriptResult(text) {
  assert.match(text, /^Script completed\nWall time /, '原生 Pi 程序化工具应成功完成');
  return JSON.parse(text.split('\nOutput:\n')[1]);
}
function assertVerifiedReceipt(raw, label) {
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch {
    assert.fail(`${label} 回执应为 JSON：${raw.slice(0, 300)}`);
  }
  assert.ok(receipt && typeof receipt === 'object' && !Array.isArray(receipt), `${label} 回执应为对象`);
  assert.equal(receipt.error, undefined, `${label} 核验不应报错：${raw}`);
  const serialized = JSON.stringify(receipt);
  assert.ok(serialized.includes('b.json'), `${label} 回执应包含目标路径：${raw}`);
  const success =
    receipt.verified === true ||
    receipt.ok === true ||
    receipt.valid === true ||
    receipt.passed === true ||
    receipt.success === true ||
    /^(ok|verified|valid|passed|success|deliverable_verified)$/i.test(String(receipt.status ?? ''));
  assert.ok(success, `${label} 回执应表明核验成功：${raw}`);
  const reportedHash = receipt.sha256 ?? receipt.hash ?? receipt.digest;
  if (reportedHash !== undefined) assert.equal(reportedHash, hashB, `${label} 回执哈希应与 b.json 一致`);
  const reportedSize = receipt.size ?? receipt.bytes;
  if (reportedSize !== undefined) assert.equal(reportedSize, sizeB, `${label} 回执大小应与 b.json 一致`);
  return receipt;
}

let receiptText;
const endpoint = await fixture((body) => {
  assert.ok(lastUser(body).includes('PTCBATCH_4821'), '模型必须收到真实批量读取请求');
  const toolMessages = body.messages.filter((message) => message.role === 'tool');
  if (!toolMessages.length) {
    const names = toolNames(body);
    assert.ok(names.includes('codemode'), 'PTC 模式模型应获得 codemode');
    assert.ok(names.includes('verify_deliverable'), '模型应能直接调用 verify_deliverable');
    return tool('codemode', { code: script }, 'ptc_batch_outer');
  }
  const batch = toolMessages.findLast((message) => message.tool_call_id === 'ptc_batch_outer');
  const verify = toolMessages.findLast((message) => message.tool_call_id === 'verify_batch');
  if (!verify) {
    assert.ok(batch, 'codemode 结果未回传给模型');
    assert.deepEqual(scriptResult(textOf(batch)), expected);
    for (const marker of [privateA, privateB, outsideMarker])
      assert.ok(!JSON.stringify(body.messages).includes(marker), `模型上下文泄露标记 ${marker}`);
    return tool('verify_deliverable', { path: 'b.json' }, 'verify_batch');
  }
  receiptText = textOf(verify);
  assertVerifiedReceipt(receiptText, '模型请求');
  for (const marker of [privateA, privateB, outsideMarker])
    assert.ok(!JSON.stringify(body.messages).includes(marker), `模型上下文泄露标记 ${marker}`);
  return answer;
});

let client, page;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const trajectory = (id) => page.evaluate((id) => window.friendPi.trajectory(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
const traceTab = () => page.getByRole('tab', { name: '轨迹', exact: true });
const traceSection = () => page.locator('.pi-trajectory');
const traceSearch = () => traceSection().getByLabel('搜索轨迹', { exact: true });
const visibleRows = () => traceSection().locator('.pi-trace-row:visible');
const nativeEntries = (id) => {
  const dir = join(client.data, 'pi-sessions', id);
  const files = readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.jsonl'));
  assert.equal(files.length, 1, '应保留同一个原生会话文件');
  return readFileSync(join(dir, files[0]), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
};
async function settled(id) {
  return eventually(
    async () => {
      const state = await view(id);
      if (state.session.status === 'failed') throw new Error(state.session.error ?? '对话失败');
      return state.session.status === 'idle' && state;
    },
    '对话未恢复空闲',
    30_000,
  );
}
async function openCard(row, text) {
  const output = row.locator('.pi-tool-output').filter({ hasText: text });
  if (!(await output.isVisible().catch(() => false))) await row.locator('details > summary').click();
  await output.waitFor();
}

try {
  client = await isolatedApp(endpoint, executable);
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await act({
    type: 'settings',
    patch: {
      desktop: { nextSentence: false, nextStepCard: false, assistantEnabled: false, expandTools: true },
    },
  });
  const state = await snapshot();
  const session = state.sessions.find((item) => item.kind === 'chat');
  assert.ok(session?.id, '缺少普通会话');
  const workspace = session.workspace;
  writeFileSync(join(workspace, 'a.json'), rawA);
  writeFileSync(join(workspace, 'b.json'), rawB);
  const outside = join(client.root, 'outside.json');
  writeFileSync(outside, JSON.stringify({ secret: outsideMarker }));
  symlinkSync(outside, join(workspace, 'escape-link.json'));
  assert.equal((await view(session.id)).session.agentMode, 'ptc', '默认会话应使用 PTC 模式');

  await input().fill(prompt);
  await input().press('Enter');
  await eventually(
    async () => {
      const current = await view(session.id);
      if (current.session.status === 'failed') throw new Error(current.session.error ?? '对话失败');
      return current.messages.some((message) => message.role === 'assistant' && message.text === answer);
    },
    '模型未完成批量读取与交付物核验',
    30_000,
  );
  const finished = await settled(session.id);
  assert.equal(finished.pending.length, 0);
  assert.ok(!finished.messages.some((message) => message.running));
  assert.equal(endpoint.requests.length, 3, '模型应依次完成 codemode、verify_deliverable 与回答');
  assert.ok(receiptText, '模型必须实际收到 verify_deliverable 回执');

  const codemodeMessage = finished.messages.findLast((message) => message.tool === 'codemode');
  assert.ok(codemodeMessage && !codemodeMessage.error, '会话必须展示原生 codemode 结果');
  const output = scriptResult(codemodeMessage.text);
  assert.deepEqual(output, expected);
  assert.ok(!codemodeMessage.text.includes(privateA) && !codemodeMessage.text.includes(privateB));
  assert.ok(!codemodeMessage.text.includes(outsideMarker));

  const verifyMessage = finished.messages.findLast((message) => message.tool === 'verify_deliverable');
  assert.ok(verifyMessage && !verifyMessage.error, '会话必须展示 verify_deliverable 工具回执');
  const receipt = assertVerifiedReceipt(verifyMessage.text, '会话界面');
  assert.deepEqual(receipt, JSON.parse(receiptText), '界面回执应与模型收到的回执一致');

  const native = nativeEntries(session.id).findLast(
    (entry) =>
      entry.type === 'message' &&
      entry.message.role === 'toolResult' &&
      entry.message.toolName === 'codemode',
  );
  assert.ok(native?.message.nestedCalls?.complete, 'codemode 嵌套调用应完整记录');
  const nested = native.message.nestedCalls.calls;
  const okReads = nested.filter((call) => call.status === 'ok' && call.name === 'read');
  const failedReads = nested.filter((call) => call.status === 'error');
  assert.equal(okReads.length, expectedOkReads, `分页读取次数应为 ${expectedOkReads}`);
  assert.equal(failedReads.length, 2, '两次越界读取都应失败');
  assert.ok(
    failedReads.every((call) => call.name === 'read'),
    '越界失败的嵌套调用应为 read',
  );
  assert.deepEqual(
    nested.filter((call) => call.status === 'ok').map((call) => call.name),
    Array(expectedOkReads).fill('read'),
  );
  proof.evidence.push({
    sessionId: session.id,
    outerCall: codemodeMessage.callId,
    nested: nested.map(({ id, name, status }) => ({ id, name, status })),
    output,
    receipt,
  });

  const codemodeCard = page.locator(`.pi-tool-card[data-message-id="${codemodeMessage.id}"]`);
  await codemodeCard.waitFor();
  await codemodeCard.scrollIntoViewIfNeeded();
  await openCard(codemodeCard, 'Script completed');
  assert.match(await codemodeCard.innerText(), /"unique":1500/);
  await shot('01-codemode-batch');

  const verifyCard = page.locator(`.pi-tool-card[data-message-id="${verifyMessage.id}"]`);
  await verifyCard.waitFor();
  await verifyCard.scrollIntoViewIfNeeded();
  await openCard(verifyCard, 'b.json');
  assert.match(await verifyCard.innerText(), /项检查通过/);
  await shot('02-verify-receipt');

  const rows = await trajectory(session.id);
  const codemodeRow = rows.find((row) => row.kind === 'tool' && row.label === 'codemode');
  assert.ok(codemodeRow && !codemodeRow.error, '轨迹缺少成功的 codemode 记录');
  const verifyRow = rows.find((row) => row.kind === 'tool' && row.label === 'verify_deliverable');
  assert.ok(verifyRow && !verifyRow.error, '轨迹缺少成功的 verify_deliverable 记录');
  const trajectorySerialized = JSON.stringify(rows);
  assert.ok(!trajectorySerialized.includes(privateA) && !trajectorySerialized.includes(privateB));
  assert.ok(!trajectorySerialized.includes(outsideMarker), '轨迹不应泄露越界文件内容');

  await traceTab().click();
  await traceSection().waitFor();
  await traceSearch().waitFor();
  await eventually(
    async () => (await traceSection().locator('.pi-trace-row').count()) >= rows.length,
    '轨迹时间线未渲染',
  );
  const totalRows = await traceSection().locator('.pi-trace-row').count();
  await traceSearch().fill('verify_deliverable');
  await eventually(async () => {
    const visible = visibleRows();
    return (
      (await visible.filter({ hasText: 'verify_deliverable' }).count()) >= 1 &&
      (await visible.count()) < totalRows
    );
  }, '轨迹搜索未按 verify_deliverable 过滤');
  const verifyUi = visibleRows().filter({ hasText: 'verify_deliverable' }).first();
  assert.ok(
    !(await verifyUi.getAttribute('class'))?.includes('is-error'),
    'verify_deliverable 轨迹不应标记失败',
  );
  await verifyUi.click();
  await shot('03-trajectory-verify');
  proof.evidence.push({
    sessionId: session.id,
    trajectoryRows: rows.length,
    filteredRows: await visibleRows().count(),
  });

  assert.deepEqual(readFileSync(join(workspace, 'a.json')), Buffer.from(rawA), 'a.json 原文件不应变化');
  assert.deepEqual(readFileSync(join(workspace, 'b.json')), Buffer.from(rawB), 'b.json 原文件不应变化');
  assert.equal(sha256(readFileSync(join(workspace, 'a.json'))), hashA);
  assert.equal(sha256(readFileSync(join(workspace, 'b.json'))), hashB);
  proof.checks.push(
    '真实 Pi codemode 调用 Friend 的 readJson、readJsonBatch、readTextBatch，批读遇到不可访问的链接仍返回可用结果，严格与逐项模式共享两个文件的分页读取，聚合结果正确且未泄露原文。',
  );
  proof.checks.push('嵌套 read 次数与分页一致，沙箱内越界与符号链接读取均失败且未泄露外部内容。');
  proof.checks.push(
    '模型直接调用 verify_deliverable({path:"b.json"}) 获得成功回执，轨迹搜索与截图均可见，原文件保持不变。',
  );
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(proof.errors, []);
  assert.equal(JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256, proof.sourceSha256);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error), ...endpoint.errors);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  await endpoint.close();
}
