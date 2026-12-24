// Opt-in real model check. Each child must read its own nonce. No writes or shell actions are approved.
import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] !== '--live' || !process.argv[3]) throw Error('指定 --live 和应用可执行文件绝对路径');
const executablePath = resolve(process.argv[3]);
const out = resolve(process.argv[4] ?? 'output/pi-live-subagents');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-live-fanout-')));
const data = join(root, 'state'),
  project = join(root, 'project'),
  home = join(root, 'home');
for (const dir of [data, project, home, out]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const env = {
  HOME: home,
  LANG: 'zh_CN.UTF-8',
  PATH: '/usr/bin:/bin',
  TMPDIR: root,
  PI_CODING_AGENT_DIR: join(root, 'pi'),
  FRIEND_PI_DATA_DIR: data,
  FRIEND_WORKSPACE: project,
};
for (const key of [
  'FRIEND_BASE_URL',
  'FRIEND_MODEL',
  'FRIEND_API_KEY',
  'FRIEND_DISABLE_THINKING',
  'FRIEND_CONTEXT_WINDOW',
])
  if (process.env[key]) env[key] = process.env[key];
assert.ok(env.FRIEND_MODEL && env.FRIEND_API_KEY && env.FRIEND_BASE_URL);
const tokens = [randomUUID().slice(0, 10), randomUUID().slice(0, 10)];
for (const [i, name] of ['A.txt', 'B.txt'].entries()) writeFileSync(join(project, name), tokens[i]);
const manifest = JSON.parse(
  readFileSync(join(dirname(executablePath), '../Resources/app/dist-pi/build-info.json'), 'utf8'),
);
const report = {
  sourceSha256: manifest.sourceSha256,
  expected: tokens,
  model: env.FRIEND_MODEL,
  passed: false,
};
let app, page;
try {
  app = await electron.launch({
    executablePath,
    cwd: project,
    env,
    args: [
      '--use-mock-keychain',
      '--disable-background-networking',
      '--user-data-dir=' + join(root, 'chromium'),
    ],
  });
  page = await app.firstWindow({ timeout: 30000 });
  page.setDefaultTimeout(10000);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), data);
  const box = page.getByRole('textbox', { name: '输入消息', exact: true });
  await box.waitFor();
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const parent = (await state()).sessions[0];
  const originalPrompt =
    '请实际用 spawn_agent 分别派两个独立的子 Agent，先派完两个再用 wait_agent 等待。第一位只用 read 读 A.txt，第二位只用 read 读 B.txt。各自仅返回文件中的校验码。你自己不要读文件，核对两份回执后，把 A 和 B 的校验码放到一个小表格里给我。不执行命令、不写入、不联网。';
  await box.fill('@Verifier');
  const references = page.getByRole('listbox', { name: '选择引用', exact: true });
  await references.waitFor();
  const verifierOption = references.getByRole('option', { name: 'Verifier', exact: true });
  await verifierOption.waitFor();
  await page.screenshot({ path: join(out, 'at-verifier.png') });
  await verifierOption.click();
  let mentionDraft = await box.inputValue();
  for (let i = 0; i < 50 && !mentionDraft.includes('agentId=verifier'); i++) {
    await delay(100);
    mentionDraft = await box.inputValue();
  }
  const filledId = mentionDraft.match(/agentId=([a-z0-9_-]+)/i)?.[1];
  assert.equal(
    filledId,
    'verifier',
    '选择 Verifier 后输入框应填入 agentId=verifier：' + JSON.stringify(mentionDraft),
  );
  assert.match(
    mentionDraft,
    /[\u4e00-\u9fff]{2,}/,
    '选择 Verifier 后应填入可见中文指令：' + JSON.stringify(mentionDraft),
  );
  const prompt =
    mentionDraft +
    '\n' +
    originalPrompt +
    '\n补充：上面两位子 Agent 都必须使用 Verifier 这个角色（agentId=verifier），不要改用 Worker 或 Explore。';
  report.mentionDraft = mentionDraft;
  report.delegationPrompt = prompt;
  await box.fill(prompt);
  await page.screenshot({ path: join(out, 'delegation-draft.png') });
  await box.press('Enter');
  const start = Date.now();
  while (Date.now() - start < 150000) {
    const sessions = (await state()).sessions;
    const busy = sessions.some((s) => s.status !== 'idle');
    if (sessions.some((s) => ['failed', 'interrupted', 'waiting'].includes(s.status)))
      throw Error('子任务出现错误或非预期审批');
    if (!busy && (await view(parent.id)).messages.some((m) => m.role === 'assistant')) break;
    await delay(300);
  }
  const sessions = (await state()).sessions;
  const children = sessions.filter((s) => s.parentId === parent.id);
  const record = async (s) => {
    const v = await view(s.id);
    return {
      id: s.id,
      parent: s.parentId,
      title: s.title,
      status: s.status,
      model: s.model,
      agentId: s.agent?.id,
      managed: !!v.session.managed,
      tools: v.messages
        .filter((m) => m.role === 'tool')
        .map((m) => ({ name: m.tool, error: m.error, at: m.at })),
      answer: v.messages.findLast((m) => m.role === 'assistant')?.text,
    };
  };
  report.owner = await record(sessions.find((s) => s.id === parent.id));
  report.children = await Promise.all(children.map(record));
  await page.screenshot({ path: join(out, 'subagents.png') });
  assert.equal(children.length, 2);
  for (const child of report.children) {
    assert.equal(
      child.agentId,
      'verifier',
      `子会话 ${child.id} 的 agent?.id 应为 verifier，实际：${JSON.stringify(child.agentId)}`,
    );
  }
  assert.equal(report.owner.tools.filter((t) => t.name === 'spawn_agent' && !t.error).length, 2);
  assert.ok(report.owner.tools.filter((t) => t.name === 'wait_agent' && !t.error).length >= 2);
  assert.ok(!report.owner.tools.some((t) => t.name === 'read'));
  for (const child of report.children) {
    assert.equal(child.status, 'idle');
    assert.equal(child.managed, false);
    assert.ok(child.tools.some((t) => t.name === 'read' && !t.error));
    assert.equal(tokens.filter((token) => child.answer.includes(token)).length, 1);
  }
  for (const token of tokens) {
    assert.equal(report.children.filter((child) => child.answer.includes(token)).length, 1);
  }
  // A generated table is a first-class parent answer, separate from the final prose.
  // Cross-check its actual data cells, never the user prompt or the delegated cards.
  const tables = page.locator(
    `[data-visible-session="${parent.id}"] .pi-message-column .pi-tool-trace [data-generated-ui="table"]:visible`,
  );
  const cards = (await view(parent.id)).messages
    .filter((m) => m.role === 'tool' && m.tool === 'show_ui' && !m.error && !m.running)
    .map((m) => JSON.parse(m.text))
    .filter((card) => card.kind === 'table');
  const textMatched = tokens.every((token) => report.owner.answer?.includes(token));
  const card = cards.at(-1);
  let tableRows;
  if (card) {
    const table = tables.last();
    await table.waitFor();
    tableRows = await table
      .locator('tbody tr')
      .evaluateAll((rows) =>
        rows.map((row) =>
          Array.from(row.querySelectorAll('td:not(.pi-generated-select-cell)'), (cell) =>
            cell.innerText.trim(),
          ),
        ),
      );
    const toolRows = card.rows.map((row) => row.map((cell) => String(cell ?? '—').trim()));
    assert.deepEqual(tableRows, toolRows, '主会话可见表格与 show_ui 工具数据不一致');
    for (const [i, token] of tokens.entries()) {
      const label = i === 0 ? /^(?:文件\s*)?A(?:\.txt)?$/i : /^(?:文件\s*)?B(?:\.txt)?$/i;
      const rows = tableRows.filter((row) => row.some((cell) => label.test(cell)));
      assert.equal(rows.length, 1, '校验表必须包含对应文件的唯一行');
      assert.deepEqual(
        rows[0].filter((cell) => tokens.includes(cell)),
        [token],
      );
    }
  }
  report.aggregation = {
    type: card ? (textMatched ? 'text+table' : 'table') : 'text',
    textMatched,
    tableRows,
  };
  assert.ok(textMatched || tableRows, '主会话未汇总两个校验码');
  await box.fill('主会话草稿');
  await page.locator('.pi-delegated-main').first().click();
  const side = page.locator('.pi-side-chat');
  await side.locator('.pi-message-assistant').last().waitFor();
  const text = await side.locator('.pi-message-assistant').last().innerText();
  assert.equal(tokens.filter((token) => text.includes(token)).length, 1);
  await page.screenshot({ path: join(out, 'side-preview.png') });
  await page.getByRole('button', { name: '关闭子任务' }).click();
  assert.equal(await box.inputValue(), '主会话草稿');
  report.sidePreviewAndDraft = true;
  report.passed = true;
  console.log('PASS real desktop: two independent child reads and parent aggregation');
} finally {
  writeFileSync(
    join(out, 'result.json'),
    JSON.stringify(report, null, 2).replaceAll(env.FRIEND_API_KEY, '[redacted]'),
  );
  await app?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
