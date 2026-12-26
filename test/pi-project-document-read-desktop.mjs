// Ordinary and scoped Pi workers read real, isolated files. Only the local SSE responses are scripted.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'project-document-read');
mkdirSync(out, { recursive: true, mode: 0o700 });
const files = ['office-sample.docx', 'office-sample.xlsx', 'office-sample.pptx', 'pdf-two-page.pdf'];
const markers = ['Friend 办公文档', '设计', '第一页正文', '中文内容测试'];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const original = files.map((name) => readFileSync(join(repo, 'test/fixtures', name)));
const proof = {
  sourceSha256: JSON.parse(readFileSync(join(repo, 'dist-pi/build-info.json'), 'utf8')).sourceSha256,
  fixtureModel: true,
  liveModel: false,
  passed: false,
  checks: [],
  screens: [],
  errors: [],
  originals: original.map(sha),
  receipts: [],
  coverage: [],
};
const plain = '请直接读取项目里的 Word、Excel、PowerPoint 和 PDF，各找一处正文，不用终端，不联网，不修改。';
const split = '请让两个子任务分别核对文档和表格、幻灯片和 PDF。只读原件，不用终端，收齐后一并回答。';
const groups = ['核对文档和表格', '核对幻灯片和 PDF'];
const answers = markers.map((s, i) => files[i] + ' · ' + s);
const parentAnswer = '已分别核对四份文档的文字内容。\n\n' + answers.join('\n\n');
const children = [];
function readGroup(body, group) {
  const indexes = group === -1 ? [0, 1, 2, 3] : [group * 2, group * 2 + 1];
  if (group !== -1) {
    assert.deepEqual(toolNames(body), ['read']);
    assert.deepEqual(
      body.tools[0].function.parameters.properties.path.enum,
      indexes.map((i) => files[i]),
    );
  }
  const results = toolText(body);
  assert.ok(results.length <= indexes.length);
  if (results.length) {
    const receipt = JSON.parse(results.at(-1));
    const i = indexes[results.length - 1];
    assert.equal(receipt.path, files[i]);
    assert.equal(receipt.size, original[i].length);
    assert.equal(receipt.sha256, proof.originals[i]);
    assert.equal(receipt.documentText?.sha256, sha(receipt.content));
    assert.equal(receipt.nextOffset, undefined);
    assert.ok(receipt.content.includes(markers[i]));
    assert.equal(receipt.complete, undefined, '文档提取不能当作原字节全文');
    proof.receipts.push({ group, path: files[i], source: receipt.sha256, text: receipt.documentText.sha256 });
  }
  if (results.length === indexes.length)
    return group === -1 ? parentAnswer : indexes.map((i) => answers[i]).join('\n');
  const index = indexes[results.length];
  return tool('read', { path: files[index] }, 'read_doc_' + index);
}

const server = await fixture((body) => {
  const input = lastUser(body);
  if (input === plain) return readGroup(body, -1);
  if (groups.includes(input)) return readGroup(body, groups.indexOf(input));
  assert.equal(input, split);
  const last = body.messages.at(-1);
  if (last.role !== 'tool')
    return {
      tool: groups.map(
        (prompt, i) =>
          tool(
            'spawn_agent',
            {
              title: prompt,
              prompt,
              readFiles: files.slice(i * 2, i * 2 + 2),
            },
            'spawn_' + i,
          ).tool,
      ),
    };
  const responses = toolText(body).map((text) => JSON.parse(text));
  if (last.tool_call_id !== 'collect_docs') {
    assert.equal(responses.length, 2);
    for (const reply of responses) {
      assert.ok(reply.id);
      children.push(reply.id);
    }
    assert.equal(new Set(children).size, 2);
    return tool('list_agents', { waitForAll: children, collectReady: true, timeoutMs: 30000 }, 'collect_docs');
  }
  const complete = responses.at(-1);
  assert.equal(complete.receipts.length, 2);
  for (const [i, id] of children.entries()) {
    const receipt = complete.receipts.find((result) => result.id === id);
    assert.equal(receipt.status, 'idle');
    assert.equal(receipt.summary, answers.slice(i * 2, i * 2 + 2).join('\n'));
    assert.deepEqual(receipt.readCoverage, {
      complete: [],
      extracted: files.slice(i * 2, i * 2 + 2),
      unconfirmed: [],
    });
    proof.coverage.push(receipt.readCoverage);
  }
  return parentAnswer;
});
let client;
try {
  client = await isolatedApp(server, process.argv[2], { hidden: true });
  const { app, page } = await client.launch();
  page.on('pageerror', (error) => proof.errors.push(error.message));
  page.on('dialog', async (dialog) => {
    proof.errors.push('意外弹窗');
    await dialog.dismiss();
  });
  assert.ok(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
    ),
  );
  const sessions = () => page.evaluate(async () => (await window.friendPi.snapshot()).sessions);
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  for (const [trial, prompt] of [plain, split].entries()) {
    const before = new Set((await sessions()).map((s) => s.id));
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    const entry = await eventually(
      async () => (await sessions()).find((s) => s.kind === 'chat' && !before.has(s.id)),
      '新建会话',
    );
    assert.ok(entry.workspace.startsWith(client.root + '/'));
    await page
      .locator('[data-visible-session="' + entry.id + '"]')
      .filter({ visible: true })
      .first()
      .waitFor();
    await page.evaluate(
      (id) => window.friendPi.act({ type: 'agentMode', op: 'switch', id, mode: 'standard' }),
      entry.id,
    );
    await eventually(async () => (await view(entry.id)).session.agentMode === 'standard', '切换标准模式');
    for (const file of files) copyFileSync(join(repo, 'test/fixtures', file), join(entry.workspace, file));
    const inventory = readdirSync(entry.workspace).sort();
    const input = page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true }).first();
    await input.fill(prompt);
    await input.press('Enter');
    await eventually(
      async () => {
        assert.deepEqual(server.errors, []);
        assert.deepEqual(proof.errors, []);
        const { session, messages, pending } = await view(entry.id);
        assert.deepEqual(pending ?? [], []);
        return session.status === 'idle' && messages.at(-1)?.text === parentAnswer;
      },
      '未收到已核对的四份文档正文',
      45000,
    );
    const { messages } = await view(entry.id);
    assert.deepEqual(
      messages.filter((m) => m.role === 'user').map((m) => m.text),
      [prompt],
    );
    assert.deepEqual(
      messages.filter((m) => m.role === 'tool').map((m) => m.tool),
      trial ? ['spawn_agent', 'spawn_agent', 'list_agents'] : files.map(() => 'read'),
    );
    assert.deepEqual(readdirSync(entry.workspace).sort(), inventory);
    assert.deepEqual(
      files.map((file) => sha(readFileSync(join(entry.workspace, file)))),
      proof.originals,
    );
    const screenshot = trial ? '02-scoped.png' : '01-work.png';
    await page
      .getByText('已分别核对四份文档的文字内容。', { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    await page.screenshot({ path: join(out, screenshot), scale: 'css', animations: 'disabled' });
    proof.screens.push(screenshot);
    proof.checks.push(
      trial
        ? '两个子会话只读取各自分配的两份文件，父会话回收四份正文依据，无审批或新增文件'
        : '普通 Work 会话直接读取 Word、Excel、PowerPoint 和 PDF 正文，原文件摘要保持不变',
    );
  }
  assert.equal(proof.receipts.length, 8);
  assert.equal(proof.coverage.length, 2);
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  proof.passed = true;
} catch (error) {
  proof.error = String(error.stack ?? error).slice(0, 1000);
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client?.close();
  await server.close();
}
