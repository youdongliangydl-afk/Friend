// Isolated desktop acceptance: export the Bunny assistant main conversation from its session menu.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'bunny-export');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };

const assistantQuestion = 'BUNNY-EXPORT-QUESTION 请整理本轮导出验收结论。';
const assistantAnswer = [
  'BUNNY-EXPORT-ANSWER 已整理。',
  '',
  '详见 [导出验收资料](https://example.org/bunny-export)。',
  '',
  '来源：',
  '- [Friend 来源](https://example.org/bunny-source)',
].join('\n');
const attachmentName = 'bunny-export-note.txt';
const attachmentBody = 'BUNNY-EXPORT-ATTACHMENT-BODY 附件正文不应内联';
const taskPrompt = 'BUNNY-EXPORT-TASK 请委派一项导出验收任务。';
const taskTitle = 'Bunny 导出验收任务';
const taskGoal = 'BUNNY-EXPORT-GOAL 写出导出验收结果。';
const workerAnswer = 'BUNNY-EXPORT-WORKER 导出验收任务已完成。';
const eventAcknowledgement = 'BUNNY-EXPORT-EVENT-ACK 已收到内部任务事件。';
const ordinaryQuestion = 'BUNNY-EXPORT-ORDINARY 普通会话的导出入口应保持原样。';
const ordinaryAnswer = 'BUNNY-EXPORT-ORDINARY-ANSWER 普通会话已有回复。';

const server = await fixture((body) => {
  const user = lastUser(body);
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : '';
  const manager = toolNames(body).includes('task_create');
  if (user.includes('[Friend 任务事件]')) return eventAcknowledgement;
  if (user.includes(taskPrompt) && manager) {
    if (receipt === 'bunny_export_create') return '已委派 Bunny 导出验收任务，等待结果。';
    return tool(
      'task_create',
      { title: taskTitle, topic: 'Bunny 导出验收', goal: taskGoal },
      'bunny_export_create',
    );
  }
  if (user.includes(assistantQuestion) && manager) {
    if (receipt === 'bunny_export_list') return assistantAnswer;
    return tool('task_list', {}, 'bunny_export_list');
  }
  if (user.includes(ordinaryQuestion)) return ordinaryAnswer;
  if (manager) return '已收到。';
  return workerAnswer;
});

const client = await isolatedApp(server, executable);
let page, electron;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const menu = () => page.locator('.pi-session-actions-menu');
const saveDialog = (value) =>
  electron.evaluate(({ dialog }, result) => {
    dialog.showSaveDialog = async () => result;
  }, value);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
async function openMenu() {
  await button('当前会话操作').click();
  await menu().waitFor();
  return menu();
}
/** Assert the pre-existing copy submenu keeps its export entry and the assistant-only direct button is absent. */
async function assertOnlyCopyExport(popover, label) {
  const direct = popover
    .locator(':scope > button')
    .filter({ hasText: '导出会话为 Markdown…' });
  assert.equal(await direct.count(), 0, label + '不应出现主助理专用的直接导出按钮');
  await popover.getByRole('button', { name: '复制', exact: true }).click();
  const item = popover.getByRole('button', { name: '导出会话为 Markdown…', exact: true });
  await item.waitFor();
  assert.equal(await item.count(), 1, label + '原有复制菜单导出入口仍在');
  return item;
}
async function closeMenu(popover) {
  await button('当前会话操作').click();
  await popover.waitFor({ state: 'hidden' });
}
async function exportAssistantFromMenu(target, name) {
  await saveDialog({ canceled: false, filePath: target });
  const popover = await openMenu();
  const item = popover.getByRole('button', { name: '导出会话为 Markdown…', exact: true });
  await item.waitFor();
  assert.equal(await item.count(), 1, '主助理会话菜单应有唯一的直接导出按钮');
  await shot(name);
  await item.click();
  await eventually(() => existsSync(target), '助理会话菜单导出未写入 ' + target);
  await page.locator('.pi-session-notice').filter({ hasText: '已导出到' }).waitFor();
  return popover;
}
async function waitIdle(id, timeout = 30_000) {
  return eventually(
    async () => {
      const current = await view(id);
      return current.session.status === 'idle' && current;
    },
    '会话未恢复空闲',
    timeout,
  );
}

try {
  const instance = await client.launch();
  page = instance.page;
  electron = instance.app;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await page.evaluate(() =>
    window.friendPi.act({
      type: 'settings',
      patch: { desktop: { collapseOnAssistant: false, showAssistantTasks: true } },
    }),
  );
  await button('个人助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  const assistantId = await eventually(async () => (await snapshot()).assistantId, '未进入助理主会话');
  const assistant = (await snapshot()).sessions.find((session) => session.id === assistantId);
  assert.ok(assistant && assistant.kind === 'assistant', '缺少 assistant 主会话');
  const initial = await waitIdle(assistantId);
  assert.ok(
    !initial.messages.some(
      (message) => (message.role === 'user' || message.role === 'assistant') && message.text.trim(),
    ),
    '新的助理主会话不应已有可视问答',
  );

  // 0.56.0 empty export behaviour: an empty assistant conversation is still exportable.
  const emptyTarget = join(out, 'bunny-empty.md');
  await exportAssistantFromMenu(emptyTarget, '01-empty-assistant-menu');
  const emptyMd = readFileSync(emptyTarget, 'utf8');
  const emptyTitle = initial.session.title.trim() || '未命名会话';
  assert.ok(emptyMd.startsWith('# ' + emptyTitle + '\n'), '空导出缺少助理主会话标题');
  assert.ok(emptyMd.includes('（没有可导出的对话文字）'), '空导出缺少空会话说明');
  assert.ok(!emptyMd.includes('## 用户') && !emptyMd.includes('## 助手'), '空导出不应含消息段');
  proof.checks.push('空 assistant 主对话可从会话菜单导出，文件有标题和空会话说明');

  // No assistant-only menu entry is added to the assistant composer's slash commands.
  await input().fill('/export');
  await page.waitForTimeout(250);
  const assistantExportOptions = page
    .getByRole('listbox', { name: '命令选择', exact: true })
    .getByRole('option', { name: '导出会话为 Markdown', exact: true });
  assert.equal(await assistantExportOptions.count(), 0, '助理主对话不应新增 /export 命令');
  await input().fill('');

  // The assistant main conversation: a visible user/assistant exchange, a link,
  // an attachment list, plus one tool receipt that must stay out of the export.
  mkdirSync(assistant.workspace, { recursive: true });
  const attachmentPath = join(assistant.workspace, attachmentName);
  writeFileSync(attachmentPath, attachmentBody + '\n');
  await electron.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    },
    attachmentPath,
  );
  const picked = await page.evaluate(id => window.friendPi.pickFiles(id), assistantId);
  assert.deepEqual(picked, [attachmentPath], '文件选择未返回主对话附件');
  await page.evaluate(
    ({ id, text, attachments }) =>
      window.friendPi.act({ type: 'send', id, text, attachments }),
    { id: assistantId, text: assistantQuestion, attachments: picked },
  );
  await server.waitFor(
    (body) => lastUser(body).includes(assistantQuestion),
    '助理主对话问题未发送到模型',
  );
  const answered = await eventually(
    async () => {
      const current = await view(assistantId);
      return current.session.status === 'idle' &&
        current.messages.some(
          (message) => message.role === 'assistant' && message.text.includes('BUNNY-EXPORT-ANSWER'),
        )
        ? current
        : undefined;
    },
    '助理主对话回答未完成',
    30_000,
  );
  const userMessage = answered.messages.find(
    (message) => message.role === 'user' && message.text.includes(assistantQuestion),
  );
  assert.ok(userMessage, '助理主对话缺少用户消息');
  assert.ok(
    userMessage.materials?.some((material) => material.name === attachmentName),
    '主对话用户消息缺少附件清单资料',
  );
  const toolReceipts = answered.messages.filter((message) => message.role === 'tool');
  const listReceipt = toolReceipts.find((message) => message.tool === 'task_list');
  assert.ok(listReceipt && listReceipt.text.length > 50, '主对话缺少 task_list 工具回执');
  proof.checks.push('主助理对话保留 user/assistant 文本、链接与附件清单');

  const assistantTarget = join(out, 'bunny-assistant.md');
  await exportAssistantFromMenu(assistantTarget, '02-assistant-session-menu');
  const exported = readFileSync(assistantTarget, 'utf8');
  assert.match(exported, /^# /, '导出缺少标题');
  assert.ok(exported.includes('## 用户\n\n' + assistantQuestion), '导出缺少用户文本');
  assert.ok(exported.includes(assistantAnswer), '导出缺少助手文本/链接');
  assert.ok(
    exported.includes('[导出验收资料](https://example.org/bunny-export)'),
    '导出缺少助手回答中的链接',
  );
  assert.ok(
    exported.includes('来源：\n- [Friend 来源](https://example.org/bunny-source)'),
    '导出缺少来源文本',
  );
  assert.ok(
    exported.includes(
      '## 用户\n\n' +
        assistantQuestion +
        '\n\n附件：\n- `' +
        attachmentName +
        '`（文本）',
    ),
    '导出缺少附件清单或文字未位于清单之前',
  );
  assert.ok(!exported.includes(attachmentBody), '导出不应内联文本附件正文');
  assert.ok(
    exported.includes(`> 工具调用 ${toolReceipts.length} 次，详细回执未包含在本导出中。`),
    '导出缺少工具调用计数说明',
  );
  assert.ok(!exported.includes(listReceipt.text), '导出不应包含 tool 回执正文');
  assert.ok(!exported.includes('"availableModels"'), '导出不应包含 tool 回执 JSON');
  assert.ok(!exported.includes('task_list'), '导出不应包含 tool 名称');
  proof.checks.push('会话菜单导出生成 Markdown，含可见文本/链接/附件清单，排除 tool 回执');
  await shot('03-assistant-exported');

  // Cancel must not create the proposed file path, even when the dialog returns one.
  const cancelTarget = join(out, 'bunny-cancel.md');
  await electron.evaluate(
    ({ dialog }, path) => {
      globalThis.__bunnyExportCancelled = 0;
      dialog.showSaveDialog = async () => {
        globalThis.__bunnyExportCancelled += 1;
        return { canceled: true, filePath: path };
      };
    },
    cancelTarget,
  );
  const cancelMenu = await openMenu();
  const cancelItem = cancelMenu.getByRole('button', {
    name: '导出会话为 Markdown…',
    exact: true,
  });
  await cancelItem.click();
  await eventually(
    () => electron.evaluate(() => globalThis.__bunnyExportCancelled > 0),
    '取消保存未调用保存对话框',
  );
  await eventually(async () => !(await menu().isVisible().catch(() => false)), '取消保存后菜单未关闭');
  await page.waitForTimeout(200);
  assert.ok(!existsSync(cancelTarget), '取消保存后不应生成 Markdown 文件');
  proof.checks.push('取消 showSaveDialog 不生成文件');

  // A real delegated task gives us a task session and hidden internal task events.
  await page.evaluate(
    ({ id, text }) => window.friendPi.act({ type: 'send', id, text }),
    { id: assistantId, text: taskPrompt },
  );
  await server.waitFor((body) => lastUser(body).includes(taskPrompt), '任务委派问题未发送到模型');
  const task = await eventually(
    async () => {
      const current = await snapshot();
      const match = current.tasks.find((item) => item.title === taskTitle);
      const owner = current.sessions.find((session) => session.id === assistantId);
      return match && match.status === 'review' && owner?.status === 'idle' ? match : undefined;
    },
    '委派任务未进入待核验或主助理未空闲',
    45_000,
  );
  const afterTask = await eventually(
    async () => {
      const current = await view(assistantId);
      return current.messages.some((message) => message.text.includes(eventAcknowledgement))
        ? current
        : undefined;
    },
    '内部任务事件处理后没有可见回复',
    30_000,
  );
  assert.ok(
    !afterTask.messages.some((message) => message.text.includes('[Friend 任务事件]')),
    '视图不应暴露内部任务事件',
  );
  const transcriptDir = join(client.data, 'pi-sessions', assistantId);
  const transcript = readdirSync(transcriptDir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => readFileSync(join(transcriptDir, name), 'utf8'))
    .join('\n');
  assert.ok(transcript.includes('[Friend 任务事件]'), '内部任务事件应已写入会话记录');
  proof.checks.push('内部任务事件写入会话记录但从视图与导出中隐藏');

  // Open the delegated task session from the assistant sidebar and check its menu is unchanged.
  const sidebar = page.locator('aside.pi-sidebar');
  const taskRow = sidebar.locator(`[data-session-id="${task.sessionId}"]`);
  for (let attempt = 0; attempt < 8 && (await taskRow.count()) === 0; attempt++) {
    const closed = sidebar
      .locator('section[aria-label="助理托管会话"] .pi-project-title button[aria-expanded="false"]')
      .first();
    if ((await closed.count()) === 0) break;
    await closed.click();
  }
  await taskRow.first().waitFor();
  await taskRow.locator('button').first().click();
  await taskRow.locator('button[aria-current="true"]').waitFor();
  const taskView = await view(task.sessionId);
  assert.equal(taskView.session.kind, 'task', '未进入委派任务会话');
  const taskMenu = await openMenu();
  const taskExportItem = await assertOnlyCopyExport(taskMenu, '任务会话');
  await shot('04-task-session-menu');
  const taskTarget = join(out, 'bunny-task.md');
  await saveDialog({ canceled: false, filePath: taskTarget });
  await taskExportItem.click();
  await eventually(() => existsSync(taskTarget), '任务会话原有导出入口未写入 Markdown');
  const taskMd = readFileSync(taskTarget, 'utf8');
  assert.ok(taskMd.includes(workerAnswer), '任务会话导出缺少任务回复');
  assert.ok(!taskMd.includes('BUNNY-EXPORT-ANSWER'), '任务会话导出不应混入主助理回复');
  proof.checks.push('任务会话菜单仍通过复制菜单导出，未误显主助理专用按钮');

  // New ordinary chat: the assistant-only button must not appear; /export still works.
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const ordinary = await eventually(
    async () => (await snapshot()).sessions.find((session) => !before.has(session.id) && session.kind === 'chat'),
    '未新建普通会话',
  );
  await sidebar.locator(`[data-session-id="${ordinary.id}"] button[aria-current="true"]`).waitFor();
  await input().waitFor();
  await input().fill(ordinaryQuestion);
  await input().press('Enter');
  await server.waitFor(
    (body) => lastUser(body).includes(ordinaryQuestion),
    '普通会话问题未发送到模型',
  );
  await eventually(
    async () => {
      const current = await view(ordinary.id);
      return current.session.status === 'idle' &&
        current.messages.some(
          (message) => message.role === 'assistant' && message.text === ordinaryAnswer,
        );
    },
    '普通会话回答未完成',
  );

  const ordinaryMenu = await openMenu();
  assert.equal(
    await ordinaryMenu
      .locator(':scope > button')
      .filter({ hasText: '导出会话为 Markdown…' })
      .count(),
    0,
    '普通 chat 不应出现主助理专用的直接导出按钮',
  );
  await ordinaryMenu.getByRole('button', { name: '复制', exact: true }).click();
  await ordinaryMenu
    .getByRole('button', { name: '导出会话为 Markdown…', exact: true })
    .waitFor();
  await closeMenu(ordinaryMenu);

  const ordinaryTarget = join(out, 'bunny-ordinary.md');
  await saveDialog({ canceled: false, filePath: ordinaryTarget });
  await input().fill('/export');
  const ordinaryOption = page
    .getByRole('listbox', { name: '命令选择', exact: true })
    .getByRole('option', { name: '导出会话为 Markdown', exact: true });
  await ordinaryOption.waitFor();
  await ordinaryOption.click();
  await eventually(() => existsSync(ordinaryTarget), '普通 chat 的 /export 未写入 Markdown');
  const ordinaryMd = readFileSync(ordinaryTarget, 'utf8');
  assert.ok(ordinaryMd.includes(ordinaryQuestion), '普通 chat /export 缺少用户文本');
  assert.ok(ordinaryMd.includes(ordinaryAnswer), '普通 chat /export 缺少助手文本');
  proof.checks.push('普通 chat 仍可通过 /export 导出，且未误显主助理专用菜单按钮');

  // Select the assistant again before restarting against the same profile.
  await button('个人助理').click();
  await waitIdle(assistantId);
  await client.closeWindow();

  const relaunched = await client.launch();
  page = relaunched.page;
  electron = relaunched.app;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await button('个人助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  assert.equal(await eventually(async () => (await snapshot()).assistantId, '重启后未进入助理主会话'), assistantId);
  await eventually(
    async () => {
      const current = await view(assistantId);
      return current.session.status === 'idle' &&
        current.messages.some((message) => message.text.includes(assistantQuestion));
    },
    '重启后助理主对话未恢复',
    30_000,
  );

  const restartTarget = join(out, 'bunny-assistant-restarted.md');
  await exportAssistantFromMenu(restartTarget, '05-restarted-assistant-menu');
  const restarted = readFileSync(restartTarget, 'utf8');
  assert.ok(restarted.includes(assistantQuestion), '重启后导出缺少用户文本');
  assert.ok(restarted.includes(assistantAnswer), '重启后导出缺少助手文本/链接');
  assert.ok(
    restarted.includes(`- \`${attachmentName}\`（文本）`),
    '重启后导出缺少附件清单',
  );
  assert.ok(restarted.includes(eventAcknowledgement), '重启后导出缺少事件后的可见回复');
  assert.ok(!restarted.includes('[Friend 任务事件]'), '重启后导出不应包含内部任务事件');
  assert.ok(!restarted.includes(listReceipt.text), '重启后导出不应包含 tool 回执');
  assert.ok(!restarted.includes(attachmentBody), '重启后导出不应内联附件正文');
  assert.ok(!restarted.includes('"availableModels"'), '重启后导出不应含 tool JSON');
  proof.checks.push('重启后主助理会话菜单导出仍可用，历史文本/链接/附件保留且隐藏事件未泄漏');
  await shot('06-restarted-exported');

  // Host explicitly refuses archiving the assistant main session, so the archived path is unreachable.
  const archive = await page.evaluate(async (id) => {
    try {
      await window.friendPi.act({ type: 'update', id, patch: { archived: true } });
      return 'accepted';
    } catch (error) {
      return String(error?.message ?? error);
    }
  }, assistantId);
  assert.match(archive, /归档/, '归档 assistant 主会话应被拒绝');
  assert.equal(
    (await snapshot()).sessions.find((session) => session.id === assistantId)?.archived,
    false,
    '被拒绝归档后主助理会话不应被标记归档',
  );
  const afterArchiveMenu = await openMenu();
  await afterArchiveMenu
    .getByRole('button', { name: '导出会话为 Markdown…', exact: true })
    .waitFor();
  await closeMenu(afterArchiveMenu);
  proof.checks.push('归档 assistant 主会话被 host 拒绝，不存在可打开的归档主对话导出路径');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS bunny export desktop', proof.checks.length, 'checks');
} catch (error) {
  proof.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  if (page) await page.screenshot({ path: join(out, 'failure.png'), animations: 'disabled' }).catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
