import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, repo, tool, lastUser } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const { sourceSha256 } = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
  ),
);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'live-run');
mkdirSync(out, { recursive: true });
const proof = { sourceSha256, passed: false, errors: [], steps: [] };
const release = deferred(),
  write = deferred();
const plan = (status) =>
  tool(
    'update_plan',
    {
      steps: [
        { id: 'books', text: '核对本月书目', status: 'completed' },
        { id: 'missing', text: '生成缺书清单', status },
        { id: 'review', text: '整理核对结果', status: status === 'completed' ? 'in_progress' : 'pending' },
      ],
    },
    'plan-' + status,
  );
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  if (lastUser(body).includes('简单')) return '没有新计划。';
  if (last.role !== 'tool') return plan('in_progress');
  if (last.tool_call_id === 'plan-in_progress')
    return {
      ...tool('write', { path: '缺书清单.md', content: '# 缺书清单\n- 待到馆 1 本\n' }, 'write-plan'),
      hold: write.promise,
    };
  if (last.tool_call_id === 'write-plan') return plan('completed');
  return { prefix: '清单已整理，正在核对来源。', content: '最终结果已核对。', hold: release.promise };
});
const client = await isolatedApp(server, exe);
let page;
const shot = (name) =>
  page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
const overview = () => page.locator('aside[aria-label="工作台概览"]');
const envToggle = () => overview().locator('button[aria-label="环境信息"], button[aria-label="任务资料"]');
const progressToggle = () => overview().locator('button[aria-label="进度"]');
const subagentsToggle = () => overview().locator('button[aria-label="Subagents"]');
const envDetail = () => overview().getByRole('button', { name: '工具与终端输出', exact: true });
const trackEmpty = () => overview().getByText('跟踪较长任务的进度', { exact: true });
const planStates = () =>
  overview()
    .locator('li[data-state]')
    .evaluateAll((rows) => rows.map((row) => row.dataset.state));
async function openOverview() {
  if (!(await overview().isVisible()))
    await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).click();
  await overview().waitFor();
}
try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await openOverview();
  assert.equal(await envToggle().count(), 1, '概览应有唯一环境信息折叠按钮');
  assert.equal(await progressToggle().count(), 1, '概览应有唯一进度折叠按钮');
  assert.equal(await envToggle().getAttribute('aria-expanded'), 'true', '环境信息默认展开');
  assert.equal(await progressToggle().getAttribute('aria-expanded'), 'true', '进度默认展开');
  assert.equal(await subagentsToggle().count(), 0, '没有子任务时不显示 Subagents');
  await trackEmpty().waitFor();
  assert.equal(await overview().locator('li[data-state]').count(), 0, '无当前轮计划时没有计划条目');
  await shot('05-overview-empty');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('核对本月书目，生成缺书清单，再整理核对结果。');
  await input.press('Enter');
  const summary = page.locator('.pi-live-plan');
  await summary.getByText('进度 1/3', { exact: true }).waitFor();
  const elapsed = page.locator('.pi-tool-trace .pi-elapsed');
  const old = await elapsed.innerText();
  await eventually(async () => old !== (await elapsed.innerText()), '实时计时未发生变化', 6000);
  await summary.locator('summary').click();
  assert.equal(await summary.locator('li').count(), 3);
  assert.equal(
    await summary
      .locator('[data-status=in_progress]')
      .innerText()
      .then((t) => t.includes('生成缺书清单')),
    true,
  );
  await shot('01-planned');
  await overview().getByText('进度 · 1/3', { exact: true }).waitFor();
  assert.equal(await overview().locator('li[data-state]').count(), 3, '概览计划应为当前轮三条');
  assert.deepEqual(await planStates(), ['completed', 'in_progress', 'pending']);
  assert.match(
    await overview().locator('li[data-state="in_progress"]').innerText(),
    /生成缺书清单/,
    '概览进度条目对应当前在途步骤',
  );
  await shot('06-overview-live');
  // 环境信息与进度各自独立折叠，互不影响。
  await progressToggle().click();
  assert.equal(await progressToggle().getAttribute('aria-expanded'), 'false');
  await overview().locator('li[data-state]').first().waitFor({ state: 'hidden' });
  assert.equal(await envToggle().getAttribute('aria-expanded'), 'true', '折叠进度不应收起环境信息');
  await envDetail().waitFor();
  await envToggle().click();
  assert.equal(await envToggle().getAttribute('aria-expanded'), 'false');
  await envDetail().waitFor({ state: 'hidden' });
  await shot('07-overview-fold');
  await envToggle().click();
  assert.equal(await envToggle().getAttribute('aria-expanded'), 'true');
  assert.equal(await progressToggle().getAttribute('aria-expanded'), 'false', '展开环境信息不应展开进度');
  assert.equal(await overview().locator('li[data-state]').first().isVisible(), false);
  await progressToggle().click();
  assert.equal(await progressToggle().getAttribute('aria-expanded'), 'true');
  await overview().getByText('进度 · 1/3', { exact: true }).waitFor();
  assert.equal(await envDetail().isVisible(), true);
  write.resolve();
  const wait = page.getByRole('button', { name: '批准本次', exact: true });
  await wait.waitFor();
  await page.locator('.pi-trace-heading').getByText('等待批准').waitFor();
  assert.equal(await summary.locator('ol').isVisible(), true);
  await shot('02-approval');
  await wait.click();
  await summary.getByText('进度 2/3', { exact: true }).waitFor();
  await page.getByText('清单已整理，正在核对来源。', { exact: true }).waitFor();
  await page.locator('.pi-trace-heading').getByText('正在回复').waitFor();
  await shot('03-stream');
  await overview().getByText('进度 · 2/3', { exact: true }).waitFor();
  assert.deepEqual(await planStates(), ['completed', 'completed', 'in_progress']);
  release.resolve();
  await page.getByText('清单已整理，正在核对来源。最终结果已核对。', { exact: true }).waitFor();
  await page.locator('.pi-file-card').first().waitFor();
  assert.equal(await page.locator('.pi-turn-file-summary').count(), 0);
  assert.equal(await summary.count(), 0);
  assert.equal(await elapsed.count(), 0);
  await input.fill('简单回答一下。');
  await input.press('Enter');
  await eventually(
    async () => (await overview().locator('li[data-state]').count()) === 0,
    '新一轮开始仍沿用旧进度',
  );
  await page.getByText('没有新计划。', { exact: true }).waitFor();
  assert.equal(await summary.count(), 0);
  await shot('04-finished');
  assert.equal(await trackEmpty().isVisible(), true, '新一轮无计划应显示进度空态');
  assert.equal(await overview().locator('li[data-state]').count(), 0, '新一轮不得沿用旧计划条目');
  assert.equal(
    await overview()
      .getByText(/进度 · \d\/3/)
      .count(),
    0,
    '新一轮不得沿用旧进度数字',
  );
  assert.equal(await subagentsToggle().count(), 0, '没有子任务时仍不显示 Subagents');
  await shot('08-new-turn');
  proof.steps = [
    '计划由真实工具回执更新',
    '运行中计时推进',
    '待批准和流式回复状态切换',
    '结束后不沿用前一轮计划',
    '概览默认展开、独立折叠与新一轮空态',
  ];
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  proof.passed = true;
  console.log('PASS', proof.steps);
} finally {
  write.resolve();
  release.resolve();
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
