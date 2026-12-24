// End-to-end: only the OS picker and the model are simulated. Isolated Electron, no user data.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { eventually, fixture, isolatedApp, lastUser, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright/trigger');
mkdirSync(out, { recursive: true });
const title = '核对每日报表';
const goal = '核对本期交付，将核对记录写入 report.md。';
const content = '报表核对完成，本次变更已记录。';
const evidence = { passed: false, calls: [], hidden: true, errors: [] };
const server = await fixture((body, index) => {
  const input = lastUser(body);
  const step = body.messages.at(-1);
  const id = step.role === 'tool' ? step.tool_call_id : '';
  const issue = (name, params) => {
    evidence.calls.push(name);
    return tool(name, params, name + '_' + index);
  };
  assert.doesNotMatch(JSON.stringify(body.messages), /SYNTHETIC_PRIVATE_NAME|SYNTHETIC_CONTENT/);
  const names = toolNames(body);
  if (!names.length) return '目录出现一项新增，请核对报表。';
  if (input.includes('batch-count-fixture')) {
    assert.ok(names.includes('ptc_checkpoint'));
    if (!id) return issue('ptc_checkpoint', { paths: ['metrics.txt'], count: ['pass', 'fail', 'skip'] });
    const result = JSON.parse(toolText(body).at(-1));
    assert.deepEqual(result.items[0].counts, [3, 1, 0]);
    evidence.batchCounts = result.items[0].counts;
    return '批量计数已核对';
  }
  if (!names.includes('task_create')) {
    assert.match(input, /目录变化触发/);
    assert.equal(names.includes('run_shell'), false);
    if (!id) return issue('write', { path: 'report.md', content });
    return content;
  }
  if (!input.includes('[Friend 任务事件]')) {
    if (id) return '已安排每日核对。';
    return issue('task_schedule_new', {
      title, goal, outputPaths: ['report.md'], schedule: { kind: 'daily', time: '06:25' },
      scheduleQuote: '每天 06:25', runNow: false,
    });
  }
  const { taskId, runId } = JSON.parse(input.split('[Friend 任务事件] ').at(-1))[0];
  if (!id) return issue('task_inspect', { taskId });
  if (id.startsWith('task_inspect')) {
    const inspected = JSON.parse(toolText(body).at(-1));
    assert.equal(inspected.runId, runId);
    assert.equal(inspected.status, 'review');
    assert.equal(inspected.runNoTerminal, true);
    assert.deepEqual(inspected.missingOutputPaths, []);
    return issue('task_review', { taskId, runId, verdict: 'done', summary: content });
  }
  return '目录变化后已核对报表，结果保存在 report.md。';
});
const client = await isolatedApp(server, process.argv[2], { hidden: true });
const inbox = join(client.root, '报表收件箱');
mkdirSync(inbox);
let page, app;
const b = name => page.getByRole('button', { name, exact: true }).first();
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const shot = name => page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
async function launch() {
  ({ page, app } = await client.launch());
  page.on('pageerror', e => evidence.errors.push(e.message));
  assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => !w.isFocused() && !w.isVisible())));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await b('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
}
async function settings() {
  await b('助理设置').click();
  await page.locator('.pia-assistant-settings').first().waitFor();
  if (!(await b('本机 Mac').isVisible())) await b('通用').click();
  await b('本机 Mac').click();
  await page.locator('.doro-mac-settings').waitFor();
}
try {
  await launch();
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.fill('安排每天 06:25 核对报表，把核对记录写到 report.md。');
  await input.press('Enter');
  await page.getByText('已安排每日核对。', { exact: true }).first().waitFor();
  const initial = await snapshot();
  const first = initial.tasks[0];
  assert.equal(first.runs.length, 0);
  const read = () => page.evaluate(ownerId => window.friendPi.doroMac({ ownerId, action: 'read' }), initial.assistantId);
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, inbox);
  await settings();
  await b('选择目录').click();
  const select = page.locator('.doro-mac-settings select').first();
  await select.selectOption(first.id);
  await page.locator('.doro-mac-watch-preview').waitFor();
  assert.equal((await read()).triggers.folder.linked, undefined);
  const enable = page.locator('.doro-mac-watch-actions button').first();
  await enable.scrollIntoViewIfNeeded();
  await shot('preview');
  await enable.click();
  await b('解除目录简报联动').waitFor();
  assert.equal((await read()).triggers.folder.linked.taskId, first.id);
  await shot('linked');
  await client.closeWindow();
  writeFileSync(join(inbox, 'SYNTHETIC_PRIVATE_NAME.txt'), 'SYNTHETIC_CONTENT');
  // A real process restart forces a fresh observation without altering the machine clock.
  await launch();
  assert.equal((await snapshot()).tasks[0].runs.length, 0);
  assert.equal((await read()).triggers.folder.linked.taskId, first.id);
  await client.closeWindow();
  await launch();
  const finished = await eventually(async () => {
    if (server.errors.length) throw Error(server.errors.join('\n'));
    const current = await snapshot();
    return current.tasks[0].status === 'done' && current.sessions.find(s => s.kind === 'assistant').status === 'idle' && current.tasks[0];
  }, '目录变化未完成交付与核验', 24000);
  assert.equal(finished.next, first.next);
  assert.equal(finished.runs.length, 1);
  assert.equal(finished.runs[0].kind, 'folder');
  assert.equal(finished.status, 'done');
  assert.equal(readFileSync(join(finished.workspace, 'report.md'), 'utf8').trim(), content);
  assert.equal(finished.terminalRestriction, 'run');
  assert.deepEqual(evidence.calls, ['task_schedule_new', 'write', 'task_inspect', 'task_review']);
  await page.getByText(/目录变化后已核对报表/).first().waitFor();
  await shot('delivered');
  await settings();
  await b('解除目录简报联动').click();
  await page.locator('.doro-mac-settings select').first().waitFor();
  assert.equal((await read()).triggers.folder.linked, undefined);
  const act = a => page.evaluate(a => window.friendPi.act(a), a);
  const prior = new Set((await snapshot()).sessions.map(s => s.id));
  await act({ type: 'new', title: '批量统计验证' });
  const chat = await eventually(async () => (await snapshot()).sessions.find(s => s.kind === 'chat' && !prior.has(s.id)), '缺少独立 PTC 会话');
  writeFileSync(join(chat.workspace, 'metrics.txt'), 'pass pass fail pass');
  await act({ type: 'send', id: chat.id, text: 'batch-count-fixture', mode: 'followUp' });
  await eventually(async () => {
    if (server.errors.length) throw Error(server.errors.join('\n'));
    const view = await page.evaluate(id => window.friendPi.view(id), chat.id);
    return view.messages.some(m => m.role === 'assistant' && m.text === '批量计数已核对');
  }, 'PTC 批量参数未转交到工作区工具');
  assert.deepEqual(evidence.batchCounts, [3, 1, 0]);
  assert.deepEqual(evidence.errors, []);
  assert.deepEqual(server.errors, []);
  Object.assign(evidence, { passed: true, confirmedOnly: true, restarts: 2, extraRuns: 1, source: finished.runs[0].kind,
    status: finished.status, file: 'report.md', diskMatch: true, cadenceUnchanged: true, unlinked: true });
  console.log(JSON.stringify(evidence));
} finally {
  if (!evidence.passed) {
    if (page) await shot('failure').catch(() => {});
    console.error('steps', evidence.calls, evidence.errors, server.errors, await page?.locator('body').innerText().then(s => s.slice(-440)).catch(() => ''));
  }
  writeFileSync(join(out, 'result.json'), JSON.stringify(evidence, null, 2));
  await client.close();
  await server.close();
}
