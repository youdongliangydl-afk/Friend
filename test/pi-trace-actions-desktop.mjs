// Verify trace actions on an isolated native Pi session and a deterministic SSE fixture.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'trace-actions');
mkdirSync(output, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, screenshots: [], errors: [], evidence: {} };
const create = '创建追溯原稿。';
const revise = '更新原稿，并查阅两份文件。';
const delegate = '让独立 Agent 核对更新稿。';
const childPrompt = '独立核对追溯原稿。';
const report = 'trace-actions.md';
const notes = 'trace-notes.md';
const oldContent = '标题\n状态：旧稿\n';
const newContent = oldContent.replace('旧稿', '新稿');
const noteContent = 'trace-notes-6281';
const childResult = '独立核对完成，已提交证据。';
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  const receipt = last.role === 'tool' ? last.tool_call_id : undefined;
  switch (lastUser(body)) {
    case create:
      return receipt ? '原稿已创建。' : tool('write', { path: report, content: oldContent }, 'trace-create');
    case revise:
      if (!receipt) return tool('edit', { path: report, oldText: '旧稿', newText: '新稿' }, 'trace-edit');
      if (receipt === 'trace-edit')
        return tool('write', { path: notes, content: noteContent }, 'trace-notes');
      if (receipt === 'trace-notes') return tool('read', { path: report }, 'trace-read-report');
      if (receipt === 'trace-read-report') return tool('read', { path: notes }, 'trace-read-notes');
      assert.equal(receipt, 'trace-read-notes');
      return '两份文件查阅完毕。';
    case delegate:
      if (!receipt) return tool('list_agent_models', { includeAgents: true }, 'trace-models');
      if (receipt === 'trace-models') {
        assert.ok(JSON.parse(toolText(body).at(-1)).agents.some((agent) => agent.id === 'explore'));
        return tool(
          'spawn_agent',
          { title: '独立核对', prompt: childPrompt, agentId: 'explore' },
          'trace-spawn',
        );
      }
      if (receipt === 'trace-spawn') {
        const spawned = JSON.parse(toolText(body).at(-1));
        assert.equal(spawned.agentId, 'explore');
        return tool('wait_agent', { id: spawned.id, timeoutMs: 30_000 }, 'trace-wait');
      }
      assert.equal(receipt, 'trace-wait');
      assert.equal(JSON.parse(toolText(body).at(-1)).status, 'idle');
      return '子任务回执已收到。';
    case childPrompt:
      return childResult;
    default:
      throw Error('Unexpected fixture request: ' + lastUser(body));
  }
});
const client = await isolatedApp(server, executable, {hidden:true});
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const traces = () => chat().locator('.pi-execution-trace');
const heading = (trace) => trace.locator('.pi-tool-trace-collapse > summary');
const rows = (trace) => trace.locator('.pi-trace-chronology > .pi-tool-card');
const panel = () => page.locator('aside[aria-label="工作台"]');
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const shot = async (name) => {
  const file = name + '.png';
  await page.screenshot({ path: join(output, file), animations: 'disabled', scale: 'css' });
  result.screenshots.push(file);
};
const send = async (prompt) => {
  await input().fill(prompt);
  await input().press('Enter');
};
const approve = (path) =>
  page
    .locator('.pi-pending-card')
    .filter({ hasText: path })
    .getByRole('button', { name: '批准本次', exact: true })
    .click();
try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();
  const session = (await snapshot()).sessions.find((item) => item.kind === 'chat');
  const view = () => page.evaluate((id) => window.friendPi.view(id), session.id);
  const idle = async () => {
    await eventually(async () => (await view()).session.status === 'idle', 'Agent 未完成');
    // The snapshot reflects the main process before the renderer receives its final update.
    await heading(traces().last()).filter({ hasText: '共执行' }).waitFor();
  };
  await send(create);
  await approve(report);
  await chat().getByText('原稿已创建。', { exact: true }).waitFor();
  await idle();
  const first = traces().first();
  assert.match(await heading(first).innerText(), /共执行/);
  assert.equal(await rows(first).first().isVisible(), false);
  await heading(first).click();
  const write = rows(first).first();
  await write.locator('.pi-trace-file').waitFor();
  assert.equal(await first.locator('.pi-trace-operations').isVisible(), false);
  assert.equal(await write.locator(':scope > details').evaluate((node) => node.open), false);
  await shot('01-single-action');
  await write.locator('.pi-trace-file').click();
  await panel().locator('.pwb-code').filter({ hasText: '旧稿' }).waitFor();
  const writeId = (await view()).messages.find((message) => message.tool === 'write').id;
  assert.equal(await panel().getByRole('combobox', { name: '版本' }).inputValue(), writeId);
  await page.getByRole('button', { name: '关闭工作台', exact: true }).click();
  await send(revise);
  await approve(report);
  await approve(notes);
  await chat().getByText('两份文件查阅完毕。', { exact: true }).waitFor();
  await idle();
  const second = traces().nth(1);
  await heading(second).click();
  assert.match(await second.locator('.pi-trace-operations').innerText(), /已编辑 2 个文件.*查看 2 个文件/);
  assert.equal(await rows(second).count(), 4);
  const edit = rows(second).first();
  const read = rows(second).last();
  await read.locator('.pi-trace-file').waitFor();
  await shot('02-batch-actions');
  const delta = edit.locator('.pi-trace-file-delta');
  assert.match(await delta.innerText(), /\+1.*−1/s);
  await delta.click();
  await edit.locator('.pi-line-diff').filter({ hasText: '新稿' }).waitFor();
  await edit.locator('.pi-line-diff').filter({ hasText: '旧稿' }).waitFor();
  await shot('03-edit-diff');
  await delta.click();
  await read.locator('.pi-trace-file').click();
  await read.locator('.pi-tool-output').filter({ hasText: noteContent }).first().waitFor();
  await shot('04-read-receipt');
  await read.locator('.pi-trace-file').click();
  const editId = (await view()).messages.find((message) => message.tool === 'edit').id;
  await edit.locator('.pi-trace-file').click();
  await panel().locator('.pwb-code').filter({ hasText: '新稿' }).waitFor();
  assert.equal(await panel().getByRole('combobox', { name: '版本' }).inputValue(), editId);
  await panel().getByRole('button', { name: '源码', exact: true }).click();
  assert.equal(await panel().locator('pre.pwb-code').textContent(), newContent);
  await page.getByRole('button', { name: '关闭工作台', exact: true }).click();
  assert.equal(readFileSync(join(session.workspace, report), 'utf8'), newContent);
  assert.equal(readFileSync(join(session.workspace, notes), 'utf8'), noteContent);
  assert.equal(await chat().locator('.pi-turn-file-summary').count(), 2);
  result.evidence = { writeId, editId, report, notes };

  await send(delegate);
  await chat().getByText('子任务回执已收到。', { exact: true }).waitFor();
  await idle();
  const child = (await snapshot()).sessions.find((item) => item.parentId === session.id);
  const delegated = traces().last().locator('.pi-delegated-main');
  assert.match(await delegated.innerText(), /独立核对/);
  assert.ok((await delegated.innerText()).includes(child.model));
  assert.match(await delegated.innerText(), /Explore.*独立核对完成，已提交证据。.*已结束/s);
  await shot('05-child-action');
  await input().fill('主会话保留草稿');
  await delegated.click();
  await page.locator('.pi-side-chat .pi-message-assistant').filter({ hasText: childResult }).waitFor();
  assert.equal(await input().inputValue(), '主会话保留草稿');
  await shot('06-child-session');
  result.evidence.childId = child.id;
  result.evidence.childModel = child.model;
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS trace actions: visible targets, exact version, inline diff, read receipt, child preview');
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
