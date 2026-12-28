// Real Pi tool calls and isolated desktop interaction, using synthetic comparison and budget data.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const buildDir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(buildDir, 'build-info.json')));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'generated-ui');
mkdirSync(output, { recursive: true });
const proof = { sourceSha256, packaged: !!exe, passed: false, errors: [], screenshots: [], checks: [] };
const tablePrompt =
  '有三个服务备选方案：A 月费 80 元、时延 200ms，B 月费 120 元、时延 150ms，C 月费 95 元、时延 180ms。请直观比较这三个方案，方便我筛选和决定。';
const calculatorPrompt =
  '请做一个能调整每月请求量及单次费用的预算测算。默认每月 5000 次、单次 0.05 元，方案 A 固定 50 元加当月请求费用，方案 B 固定 20 元加当月请求费用的 1.2 倍。';
const disabledPrompt = '请简要说明后续如何核对预算。';
const assistantDisabledPrompt = '请简要汇总目前的月预算。';
const tableReply = '可以按费用和时延比较三个方案，再选择需要进一步评估的方案。';
const calculatorReply = '可以调整请求量和单次费用，比较两个方案的月预算。';
const disabledReply = '建议核对账单和实际请求量后再确认预算。';
const tableSpec = {
  kind: 'table',
  title: '方案比较',
  description: '服务费用及响应时延',
  columns: [
    { label: '方案', type: 'text' },
    { label: '费用', type: 'number', unit: '元/月' },
    { label: '时延', type: 'number', unit: 'ms' },
  ],
  rows: [
    ['A', 80, 200],
    ['B', 120, 150],
    ['C', 95, 180],
  ],
  view: 'table',
};
const calculatorSpec = {
  kind: 'calculator',
  title: '月预算测算',
  sliders: [
    { id: 'calls', label: '请求量', min: 1000, max: 100000, step: 1000, value: 5000, unit: '次/月' },
    { id: 'price', label: '单次费用', min: 0.02, max: 0.2, step: 0.01, value: 0.05, unit: '元' },
  ],
  metrics: [
    { label: '方案A', formula: '50 + calls * price', unit: '元/月', decimals: 2 },
    { label: '方案B', formula: '20 + calls * price * 1.2', unit: '元/月', decimals: 2 },
  ],
};
const displayTools = ['show_ui', 'show_chart', 'show_image'];
const server = await fixture((body) => {
  const ask = lastUser(body);
  const latest = body.messages.at(-1);
  if (ask === tablePrompt || ask === calculatorPrompt) {
    const compare = ask === tablePrompt;
    const offeredTools = toolNames(body);
    const expectedTools = compare ? displayTools : ['show_ui', 'show_chart'];
    expectedTools.forEach((name) => assert.ok(offeredTools.includes(name), `未提供 ${name}`));
    if (!compare) assert.ok(!offeredTools.includes('show_image'), '主助理不应拥有工作区图像读取工具');
    const callId = compare ? 'compare_options' : 'calculate_budget';
    if (latest.role === 'tool') {
      assert.equal(latest.tool_call_id, callId);
      return compare ? tableReply : calculatorReply;
    }
    return tool('show_ui', compare ? tableSpec : calculatorSpec, callId);
  }
  if (ask === disabledPrompt || ask === assistantDisabledPrompt) {
    [...displayTools, 'show_widget'].forEach((name) => assert.ok(!toolNames(body).includes(name), `关闭后仍提供 ${name}`));
    return disabledReply;
  }
  return '已收到。';
});
const client = await isolatedApp(server, exe, {hidden:true});
let page, app;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const table = () => page.locator('[data-generated-ui="table"]');
const calculator = () => page.locator('[data-generated-ui="calculator"]');
const filter = () => table().getByRole('searchbox', { name: '筛选表格', exact: true });
const sortCost = () => table().locator('[data-generated-sort="1"]');
const row = (index) => table().locator(`[data-generated-row="${index}"]`);
const rows = () => table().locator('[data-generated-row]');
const chartButton = (kind) => table().locator(`[data-generated-view="${kind}"]`);
const slider = (id) => calculator().locator(`[data-generated-slider="${id}"]`);
const result = (index) => calculator().locator(`[data-generated-result="${index}"]`);
const draftButton = (card) => card.locator('[data-generated-draft]');
const draftCard = () => page.locator('.pi-card-draft');
async function draftText() {
  const prose = await input().inputValue();
  const detail = await draftCard().locator('details pre').textContent();
  return [prose, detail].join('\n');
}
const toggle = () => page.getByRole('switch', { name: '生成式 UI', exact: true });
const settingRow = () => page.locator('[data-pref-anchor="生成式 UI"]');
const check = (description) => {
  proof.checks.push(description);
  console.log('PASS', description);
};
const shot = async (name, region) => {
  const options = { path: join(output, name + '.png'), animations: 'disabled', scale: 'css' };
  if (region) await region.screenshot(options);
  else await page.screenshot({ ...options, mask: [page.locator('.pi-model-button')], maskColor: '#888888' });
  proof.screenshots.push(name + '.png');
};
async function open() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  page.setDefaultTimeout(20000);
  await input().waitFor();
}
async function resize(width, height) {
  await app.evaluate(
    ({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height),
    [width, height],
  );
  await page.waitForFunction((width) => innerWidth <= width + 30, width);
}
async function selectOrdinary(id) {
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  const item = page.locator(`[data-session-id="${id}"]`);
  await item.locator('button').first().click();
  await item.locator('button[aria-current="true"]').waitFor();
}
async function selectAssistant() {
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  await button('个人助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  return eventually(async () => (await snapshot()).assistantId, '助理未创建');
}
async function lab() {
  await page.keyboard.press('Meta+Comma');
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '实验室', exact: true })
    .click();
  await toggle().waitFor();
}
async function back() {
  await button('返回会话').click();
  await input().waitFor();
}
async function send(id, text, reply) {
  const before = (await view(id)).messages.filter((m) => m.role === 'user').length;
  await input().fill(text);
  await input().press('Enter');
  return eventually(
    async () => {
      const current = await view(id);
      assert.notEqual(current.session.status, 'failed', current.session.error);
      return (
        current.session.status === 'idle' &&
        current.messages.filter((m) => m.role === 'user').length === before + 1 &&
        current.messages.findLast((m) => m.role === 'assistant' && m.text?.includes(reply)) &&
        current
      );
    },
    '未完成预期用户消息和模型回复',
    45000,
  );
}
function successfulTool(current) {
  const receipts = current.messages.filter((m) => m.role === 'tool' && m.tool === 'show_ui');
  assert.equal(receipts.length, 1);
  assert.ok(!receipts[0].error && !receipts[0].running, receipts[0].text);
  return receipts[0].id;
}
const order = () => rows().evaluateAll((elements) => elements.map((el) => el.dataset.generatedRow));
const waitOrder = (expected) =>
  eventually(
    async () => JSON.stringify(await order()) === JSON.stringify(expected),
    `表格实际行顺序不为 ${expected.join(',')}`,
  );
async function waitMetric(index, value) {
  const expected = new RegExp(`(?:^|[^0-9.])${value}(?:\\.0+)?(?:[^0-9.]|$)`);
  await eventually(
    async () => expected.test(await result(index).textContent()),
    `指标 ${index} 未重算为 ${value}`,
  );
}
const userCount = async (id) => (await view(id)).messages.filter((m) => m.role === 'user').length;
const fit = async (card, control) => {
  await control.scrollIntoViewIfNeeded();
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    '页面横向溢出',
  );
  assert.ok(
    await card.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return (
        bounds.left >= 0 && bounds.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1
      );
    }),
    '窄窗卡片横向溢出',
  );
  assert.ok(await control.isVisible());
};
try {
  await open();
  await act({
    type: 'settings',
    patch: { desktop: { nextSentence: false, nextStepCard: false, theme: 'light' } },
  });
  await resize(1150, 800);
  const ordinary = (await snapshot()).sessions.find((s) => s.kind === 'chat').id;
  assert.equal((await snapshot()).settings.desktop.generativeUI ?? true, true);
  await lab();
  assert.ok(await toggle().isChecked());
  await shot('01-default-enabled', settingRow());
  await back();

  const ordinaryResult = await send(ordinary, tablePrompt, tableReply);
  const tableReceiptId = successfulTool(ordinaryResult);
  await table().waitFor();
  await waitOrder(['0', '1', '2']);
  assert.match(await table().innerText(), /费用/);
  assert.match(await table().innerText(), /时延/);
  await sortCost().click();
  await waitOrder(['0', '2', '1']);
  await sortCost().click();
  await waitOrder(['1', '2', '0']);
  await row(1).check();
  assert.ok(await row(1).isChecked());
  await filter().fill('C');
  await waitOrder(['2']);
  await shot('02-filtered-table', table());
  await filter().fill('');
  await waitOrder(['1', '2', '0']);
  assert.ok(await row(1).isChecked());
  await row(2).check();
  await shot('03-sorted-selected', table());
  for (const kind of ['bar', 'line']) {
    await chartButton(kind).click();
    const chart = table().locator(`[data-generated-chart="${kind}"]`);
    await chart.waitFor();
    const size = await chart.boundingBox();
    assert.ok(size && size.width > 100 && size.height > 60, '图表实际绘图区过小');
    if (kind === 'line') assert.ok(await chart.locator('svg').isVisible(), '缺少实际折线图');
    await shot(kind === 'bar' ? '04-bar-chart' : '05-line-chart', table());
  }
  await chartButton('table').click();
  await row(1).waitFor();
  assert.ok(await row(1).isChecked());
  assert.ok(await row(2).isChecked());
  const tableRequests = server.requests.length;
  const tableUsers = await userCount(ordinary);
  const original = '请保留这段比较意见。';
  await input().fill(original);
  await draftButton(table()).click();
  const tableDraft = await draftText();
  assert.ok(!await draftCard().locator('pre').isVisible());
  await draftCard().locator('summary').click();
  assert.ok(await draftCard().locator('pre').isVisible());
  await draftCard().locator('summary').click();
  assert.ok(tableDraft.startsWith(original) && tableDraft.length > original.length);
  assert.match(tableDraft, /方案比较/);
  assert.match(tableDraft, /120/);
  assert.match(tableDraft, /95/);
  assert.doesNotMatch(tableDraft, /\b80\b/);
  assert.equal(server.requests.length, tableRequests);
  assert.equal(await userCount(ordinary), tableUsers);
  await shot('06-table-draft', draftCard());
  check(
    '普通会话由真实 Pi 模型请求主动调用 show_ui，表格数字升降序、筛选、行选择及柱折图切换正常，选中行追加到原草稿，未发送',
  );

  const assistant = await selectAssistant();
  if (await button('关闭我的事项').isVisible()) await button('关闭我的事项').click();
  const assistantResult = await send(assistant, calculatorPrompt, calculatorReply);
  const calcReceiptId = successfulTool(assistantResult);
  await calculator().waitFor();
  assert.equal(await slider('calls').inputValue(), '5000');
  await waitMetric(0, 300);
  await waitMetric(1, 320);
  await shot('07-calculator-default', calculator());
  await slider('calls').press('ArrowRight');
  assert.equal(await slider('calls').inputValue(), '6000');
  await waitMetric(0, 350);
  await waitMetric(1, 380);
  await slider('price').press('ArrowRight');
  assert.equal(Number(await slider('price').inputValue()), 0.06);
  await waitMetric(0, 410);
  await waitMetric(1, 452);
  await shot('08-calculator-recomputed', calculator());
  const calcRequests = server.requests.length;
  const calcUsers = await userCount(assistant);
  const calcOriginal = '请进一步复核这个预算。';
  await input().fill(calcOriginal);
  await draftButton(calculator()).click();
  const calcDraft = await draftText();
  assert.ok(calcDraft.startsWith(calcOriginal) && calcDraft.length > calcOriginal.length);
  assert.match(calcDraft, /月预算测算/);
  assert.match(calcDraft, /6[,]?000/);
  assert.match(calcDraft, /410/);
  assert.match(calcDraft, /452/);
  assert.equal(server.requests.length, calcRequests);
  assert.equal(await userCount(assistant), calcUsers);
  await shot('09-calculator-draft', draftCard());
  check(
    '个人助理通过真实 show_ui 工具生成测算卡，操作两个原生滑杆即重算两项公式，当前输入与结果填入原草稿且未发送',
  );

  await selectOrdinary(ordinary);
  await waitOrder(['1', '2', '0']);
  assert.ok((await row(1).isChecked()) && (await row(2).isChecked()));
  assert.equal(await draftText(), tableDraft);
  await table().locator('[data-generated-edit]').click();
  const priceCell = table().locator('[data-generated-cell="2:1"]');
  assert.deepEqual(await table().locator('[data-generated-cell$=":1"]').evaluateAll(nodes =>
    nodes.map(n => n.dataset.generatedCell)), ['1:1', '2:1']);
  await priceCell.fill('99');
  assert.match(await table().locator('.pi-generated-editor').innerText(), /原值 95/);
  assert.match(await table().locator('[data-generated-summary]').innerText(), /215.*→.*219/s);
  await filter().fill('C');
  await chartButton('bar').click();
  await selectAssistant();
  await waitMetric(0, 410);
  await waitMetric(1, 452);
  assert.equal(await draftText(), calcDraft);
  assert.equal(await slider('calls').inputValue(), '6000');
  await shot('14-assistant-roundtrip');
  await selectOrdinary(ordinary);
  await table().locator('[data-generated-chart="bar"]').waitFor();
  assert.equal(await filter().inputValue(), 'C');
  assert.equal(await priceCell.inputValue(), '99');
  await shot('15-table-roundtrip');
  await table().locator('[data-generated-reset]').click();
  await waitOrder(['0', '1', '2']);
  assert.equal(await filter().inputValue(), '');
  assert.equal(await row(2).isChecked(), false);
  assert.equal(await draftText(), tableDraft);
  await selectAssistant();
  await waitMetric(0, 410);
  assert.equal(server.requests.length, calcRequests);
  check(
    '同一窗口切换会话保留表格排序、选中项、筛选、编辑值、图表和测算结果，重置只影响当前卡片，不会改写草稿或请求模型',
  );

  await calculator().locator('[data-generated-reset]').click();
  await waitMetric(1, 320);
  assert.equal(await draftText(), calcDraft);
  assert.equal(await button('发送').isDisabled(), true);
  await draftCard().getByRole('button', { name: /保留 452/ }).click();
  assert.equal(await draftText(), calcDraft);
  assert.equal(await button('发送').isEnabled(), true);
  await slider('calls').press('ArrowRight');
  await waitMetric(1, 380);
  await draftCard().getByRole('button', { name: /更新为 380/ }).click();
  assert.ok((await input().inputValue()).startsWith(calcOriginal));
  assert.match(await draftText(), /380/);
  assert.doesNotMatch(await draftText(), /452/);
  assert.equal(server.requests.length, calcRequests);
  check('重置后原草稿保留，明确保留或更新后才可发送，不替换用户文字');
  await draftCard().locator('.pi-card-remove').click();
  await lab();
  await toggle().uncheck();
  await eventually(
    async () => (await snapshot()).settings.desktop.generativeUI === false,
    '生成式 UI 开关未保存',
  );
  await shot('10-disabled', settingRow());
  await back();
  await send(assistant, assistantDisabledPrompt, disabledReply);
  await calculator().waitFor();
  await selectOrdinary(ordinary);
  await draftCard().locator('.pi-card-remove').click();
  await send(ordinary, disabledPrompt, disabledReply);
  await table().waitFor();
  for (const prompt of [assistantDisabledPrompt, disabledPrompt]) {
    const request = server.requests.find((record) => lastUser(record.body) === prompt);
    assert.ok(request, '未收到关闭后的模型请求');
    assert.deepEqual(
      toolNames(request.body).filter((name) => displayTools.includes(name)),
      [],
    );
  }
  check('实验室开关默认启用，关闭后普通会话及个人助理下一轮都不再提供展示工具，历史卡片仍可见');

  await client.closeWindow();
  await open();
  assert.equal((await snapshot()).settings.desktop.generativeUI, false);
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await eventually(
    () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark'),
    '深色主题未应用',
  );
  await resize(670, 560);
  proof.narrowViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await selectOrdinary(ordinary);
  if (await button('收起侧栏').isVisible()) await button('收起侧栏').click();
  assert.equal(successfulTool(await view(ordinary)), tableReceiptId);
  await table().waitFor();
  await chartButton('table').click();
  await fit(table(), filter());
  await filter().fill('A');
  await waitOrder(['0']);
  await shot('11-restored-table-narrow-dark');
  await filter().fill('');
  await chartButton('bar').click();
  await table().locator('[data-generated-chart="bar"]').waitFor();
  await shot('12-restored-chart-narrow-dark');
  const restoredAssistant = await selectAssistant();
  assert.equal(restoredAssistant, assistant);
  if (await button('收起侧栏').isVisible()) await button('收起侧栏').click();
  if (await button('关闭我的事项').isVisible()) await button('关闭我的事项').click();
  assert.equal(successfulTool(await view(assistant)), calcReceiptId);
  await calculator().waitFor();
  await fit(calculator(), slider('calls'));
  const previousValue = Number(await slider('calls').inputValue());
  const currentPrice = Number(await slider('price').inputValue());
  assert.equal(previousValue, 5000);
  assert.equal(currentPrice, 0.05);
  await slider('calls').press('ArrowRight');
  assert.equal(Number(await slider('calls').inputValue()), previousValue + 1000);
  await waitMetric(0, Math.round(50 + (previousValue + 1000) * currentPrice));
  await waitMetric(1, Math.round(20 + (previousValue + 1000) * currentPrice * 1.2));
  await shot('13-restored-calculator-narrow-dark');
  check('关闭开关和原工具结果在重启后保留，深色窄窗中的历史表格、图表及滑杆仍可读可操作');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error.stack ?? error));
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  throw error;
} finally {
  proof.calls = server.requests.map(({ body }) => ({
    question: lastUser(body),
    displayTools: toolNames(body).filter((name) => displayTools.includes(name)),
    receivedToolResult: body.messages.at(-1)?.role === 'tool',
  }));
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
