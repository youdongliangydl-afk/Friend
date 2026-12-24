import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fixture, isolatedApp, tool, eventually } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'ptc-summary');
mkdirSync(out, { recursive: true });
const server = await fixture((body) => {
  const last = body.messages.at(-1),
    id = last.role === 'tool' ? last.tool_call_id : '';
  if (!id) return tool('ptc_checkpoint', { paths: ['data.json'], fields: ['count'] }, 'first');
  if (id === 'first')
    return tool('ptc_checkpoint', { paths: ['data.json', 'missing.json'], fields: ['count'] }, 'nested');
  if (id === 'nested') return tool('read', { path: 'absent.txt' }, 'absent');
  return '已核对两份文件。';
});
const client = await isolatedApp(server, process.argv[2] === 'dev' ? undefined : process.argv[2], {
  hidden: true,
});
const report = { passed: false, errors: [] };
let page;
const shot = (name) =>
  page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
try {
  ({ page } = await client.launch());
  page.setDefaultTimeout(7000);
  page.on('pageerror', (e) => report.errors.push(e.message));
  await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.waitFor();
  const session = await eventually(
    async () =>
      (await page.evaluate(() => window.friendPi.snapshot())).sessions.find((s) => s.kind === 'chat'),
    'chat',
  );
  writeFileSync(join(session.workspace, 'data.json'), JSON.stringify({ count: 27 }));
  await input.fill('核对数据与缺失文件');
  await input.press('Enter');
  await page.getByText('已核对两份文件。', { exact: true }).first().waitFor();
  const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
  report.tools = view.messages
    .filter((m) => m.tool)
    .map((m) => ({ tool: m.tool, error: m.error, output: m.text.slice(0, 500) }));
  const open = async (d) => {
    if (!(await d.evaluate((el) => el.open))) await d.locator(':scope > summary').first().click();
  };
  await open(page.locator('.pi-tool-trace-collapse').first());
  const card = page.locator('.pi-tool-card').filter({ hasText: '核验批处理检查点' }).last();
  assert.match(await card.innerText(), /部分失败/);
  await open(card.locator(':scope > details'));
  const summary = card.locator('.pi-checkpoint-summary').first();
  await open(summary);
  const label = await summary.locator(':scope > summary').innerText();
  for (const s of ['成功 1', '失败 1', '复用 1']) assert.ok(label.includes(s), s);
  await summary.getByRole('button', { name: /仅看失败/ }).click();
  assert.equal(await summary.locator('li').count(), 1);
  assert.match(await summary.innerText(), /missing.json/);
  await shot('failure-filter');
  const failedEntry = view.messages.find(
    (m) => m.tool === 'ptc_checkpoint' && m.text.includes('missing.json'),
  );
  const previousCount = server.requests.length;
  await assert.rejects(
    page.evaluate(({ id, entry }) => window.friendPi.retryCheckpoint(id, entry, ['data.json']), {
      id: session.id,
      entry: failedEntry.entryId,
    }),
  );
  writeFileSync(
    join(session.workspace, 'missing.json'),
    JSON.stringify({ count: 81, discard: 'NOT_REQUESTED' }),
  );
  await summary.getByRole('button', { name: /重试失败项/ }).click();
  const ret = card.getByRole('region', { name: '失败项重试结果' });
  const retry = ret.locator('.pi-checkpoint-summary');
  await open(retry);
  assert.match(await retry.innerText(), /成功 1/);
  assert.match(await retry.innerText(), /失败 0/);
  assert.doesNotMatch(await retry.innerText(), /data.json|NOT_REQUESTED/);
  const details = retry.locator('li details').first();
  await open(details);
  assert.match(await details.locator('dl').innerText(), /81/);
  assert.equal(server.requests.length, previousCount);
  const original = await page.evaluate((id) => window.friendPi.view(id), session.id);
  assert.equal(original.messages.find((m) => m.entryId === failedEntry.entryId).text, failedEntry.text);
  report.failedOnlyRetry = true;
  await shot('recovered');
  await open(card.locator('.pi-raw-receipt'));
  assert.match(await card.locator('.pi-raw-receipt pre').innerText(), /sha256/);
  await page.keyboard.press('Meta+KeyF');
  const select = page.getByRole('combobox', { name: '会话内容筛选' });
  await select.selectOption('toolError');
  const show = page.getByRole('button', { name: '会话匹配列表' });
  if ((await show.getAttribute('aria-expanded')) !== 'true') await show.click();
  const rows = page.locator('#pi-chat-match-list button');
  await eventually(async () => (await rows.count()) === 2, '应显示一次读取失败和一次批量部分失败');
  assert.match(await rows.first().innerText(), /出错工具/);
  await shot('tool-error');
  await select.selectOption('tool');
  await eventually(async () => (await rows.count()) === 3, '应列出全部三个工具');
  report.filter = true;
  assert.deepEqual(report.errors, []);
  assert.deepEqual(server.errors, []);
  report.passed = true;
} finally {
  if (!report.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
