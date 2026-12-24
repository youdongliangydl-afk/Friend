// Isolated Electron and native Pi runtime acceptance of switching a session's project.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'switch-project');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const result = { passed: false, checks: [], errors: [], screenshots: [], sourceSha256 };

const nonce = `NONCE_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
const promptA = `记录项目 A 的唯一文档 ${nonce}`;
const writeFile = `nonce-${nonce}.txt`;
const writeContent = `UNIQUE_DOC_${nonce}`;
const onlyFile = 'project-only.txt';
const aOnly = `A_ONLY_${nonce}`;
const bOnly = `B_ONLY_${nonce}`;
const replyA = `项目 A 文档已经写入：${writeFile}`;
const draftText = '切换项目后仍需保留的未发送草稿';
const promptContinue = `继续并读取当前项目的特有文件 ${nonce}`;
const replyContinue = `已读取 B 项目特有内容 ${nonce}`;

const server = await fixture((body) => {
  const latest = lastUser(body);
  if (latest.startsWith(promptA)) {
    if (body.messages.at(-1)?.role !== 'tool') {
      return tool('write', { path: writeFile, content: writeContent });
    }
    assert.ok(toolText(body).length > 0, 'write 工具缺少结果');
    return replyA;
  }
  if (latest.startsWith(promptContinue)) {
    if (body.messages.at(-1)?.role !== 'tool') {
      const history = JSON.stringify(body.messages);
      assert.ok(history.includes(promptA), '重启后主模型缺少旧用户内容');
      assert.ok(history.includes(replyA), '重启后主模型缺少旧回复内容');
      assert.ok(history.includes(writeContent), '重启后主模型缺少旧写入内容');
      return tool('read', { path: onlyFile });
    }
    const readResult = toolText(body).at(-1) ?? '';
    assert.ok(readResult.includes(bOnly), 'read 未读取切换后项目内容：' + readResult.slice(0, 200));
    assert.ok(!readResult.includes(aOnly), 'read 泄漏了原项目内容');
    return replyContinue;
  }
  throw Error('Unexpected request: ' + latest.slice(0, 100));
});

const client = await isolatedApp(server, executable);
let app, page;
const action = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const composer = () =>
  page.locator('.pi-ordinary-chat').first().getByRole('textbox', { name: '输入消息', exact: true });
const dialog = () => page.getByRole('dialog', { name: '切换项目' });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  result.screenshots.push(name + '.png');
};
const cssAttr = (value) => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
const inside = (root, path) => {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
const fileState = (path) => {
  const stat = statSync(path);
  return {
    bytes: readFileSync(path),
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
};
function assertFileUnchanged(label, path, state) {
  const now = fileState(path);
  assert.deepEqual(now.bytes, state.bytes, label + '：文件内容被修改');
  assert.equal(now.ino, state.ino, label + '：文件被替换');
  assert.equal(now.size, state.size, label + '：文件大小变化');
  assert.equal(now.mtimeMs, state.mtimeMs, label + '：修改时间变化');
  assert.equal(now.ctimeMs, state.ctimeMs, label + '：变更时间变化');
}
async function launch() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await composer().waitFor();
}
async function mockFolderPicker(dir) {
  await app.evaluate(({ dialog }, dir) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') throw new Error('仅在隔离测试中模拟文件夹选择器');
    if (typeof dialog.showOpenDialog !== 'function') throw new Error('缺少原生文件夹选择器');
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, dir);
}
async function createProject(dir, title) {
  await mockFolderPicker(dir);
  const created = await action({ type: 'new', choose: true, title });
  assert.ok(created?.id, 'choose:true 未返回项目会话 id');
  const session = await eventually(async () => {
    const found = (await snapshot()).sessions.find((item) => item.id === created.id);
    return found?.workspace === dir ? found : undefined;
  }, '项目会话未使用所选目录：' + dir);
  assert.equal(session.kind, 'chat');
  return session;
}
async function activate(id) {
  const row = page.locator(`.pi-session-row[data-session-id="${id}"]`);
  await row.waitFor();
  await row.locator('button').first().click();
  await composer().waitFor();
}
async function openProjectDialogFromTopMenu() {
  await page.getByRole('button', { name: '当前会话操作', exact: true }).click();
  const menu = page.locator('.pi-session-actions-menu');
  await menu.waitFor();
  await menu.getByRole('button', { name: '项目', exact: true }).click();
  await dialog().waitFor();
}
async function expectRejected(label, fn) {
  let rejected;
  try {
    rejected = await fn();
  } catch {
    return;
  }
  assert.ok(
    rejected?.message || rejected?.error,
    label + '：必须抛错或返回错误消息，实际 ' + JSON.stringify(rejected),
  );
  assert.equal(rejected?.id, undefined, label + '：拒绝时不得返回成功 id');
}
const fileStates = [];
function assertFilesUnchanged() {
  for (const [label, path, state] of fileStates) assertFileUnchanged(label, path, state);
}
const projectA = join(client.root, `switch-project-a-${nonce}`);
const projectB = join(client.root, `switch-project-b-${nonce}`);

try {
  await launch();
  mkdirSync(projectA, { recursive: true });
  mkdirSync(projectB, { recursive: true });

  const sessionA = await createProject(projectA, `项目 A ${nonce}`);
  const sessionB = await createProject(projectB, `项目 B ${nonce}`);
  const aId = sessionA.id;
  assert.notEqual(sessionA.id, sessionB.id);

  await activate(aId);
  await action({ type: 'update', id: aId, patch: { permission: 'allPermissions' } });
  await eventually(
    async () => (await view(aId)).session.permission === 'allPermissions',
    '未设置项目 A 权限',
  );

  await composer().fill(promptA);
  await composer().press('Enter');
  await page.getByText(replyA, { exact: true }).waitFor({ timeout: 20_000 });
  await eventually(async () => (await view(aId)).session.status === 'idle', '项目 A 写入未完成', 20_000);
  await eventually(
    async () => existsSync(join(projectA, writeFile)),
    '模型 write 未在项目 A 创建文档',
    10_000,
  );
  assert.equal(readFileSync(join(projectA, writeFile), 'utf8'), writeContent, '项目 A nonce 文档内容不符');
  await shot('01-project-a-written');
  await app.evaluate(({ shell }) => {
    globalThis.testProjectOpens = [];
    shell.openPath = async (path) => {
      globalThis.testProjectOpens.push(path);
      return '';
    };
  });
  await page
    .locator('.pi-ordinary-chat')
    .getByRole('button', { name: '更多文件操作', exact: true })
    .first()
    .click();
  const openItem = page.getByRole('menuitem', { name: '使用默认应用打开', exact: true });
  await openItem.waitFor();
  await shot('01b-open-document');
  await openItem.click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.testProjectOpens)).length === 1,
    '系统打开未执行',
  );
  assert.deepEqual(await app.evaluate(() => globalThis.testProjectOpens), [join(projectA, writeFile)]);
  result.checks.push('ordinary native document open resolves just the verified project path');

  // Guard against accidental reuse: B carries the same-name, same-content document.
  writeFileSync(join(projectB, writeFile), writeContent);
  writeFileSync(join(projectA, onlyFile), aOnly);
  writeFileSync(join(projectB, onlyFile), bOnly);
  fileStates.push(
    ['项目 A nonce 文档', join(projectA, writeFile), fileState(join(projectA, writeFile))],
    ['项目 B 同名同内容文档', join(projectB, writeFile), fileState(join(projectB, writeFile))],
    ['项目 A 特有文件', join(projectA, onlyFile), fileState(join(projectA, onlyFile))],
    ['项目 B 特有文件', join(projectB, onlyFile), fileState(join(projectB, onlyFile))],
  );

  await composer().fill(draftText);
  await eventually(async () => (await view(aId)).session.draft === draftText, '项目 A 草稿未保存');
  const historyBeforeSwitch = (await view(aId)).messages;
  const comparable = (arr) => JSON.parse(JSON.stringify(arr.map(({ priorWorkspace, ...rest }) => rest)));
  function assertHistory(actual, expected, why) {
    assert.ok(
      actual.length && actual.every((m) => m.priorWorkspace === true),
      '旧项目标记必须覆盖全部已有消息',
    );
    assert.deepEqual(comparable(actual), comparable(expected), why);
  }
  const dir = join(client.data, 'pi-sessions', aId);
  const transcriptFiles = () => readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  assert.equal(transcriptFiles().length, 1);
  const rawFile = join(dir, transcriptFiles()[0]);
  const beforeData = readFileSync(rawFile);
  const verifyRaw = () => {
    assert.equal(transcriptFiles().length, 1);
    assert.deepEqual(readFileSync(rawFile), beforeData, '切换后原始 Pi JSONL 需逐字节相同');
  };

  const writeMessage =
    historyBeforeSwitch.find(
      (message) => typeof message.file === 'string' && message.file.includes(writeFile),
    ) ?? historyBeforeSwitch.find((message) => message.tool === 'write');
  assert.ok(writeMessage?.id, '未找到写入回执消息');
  assert.ok(writeMessage.file, '写入回执缺少文件路径');
  const receiptFile = writeMessage.file;
  const requestsBeforeSwitch = server.requests.length;

  // Open ProjectDialog from the top "..." menu, choose B, and confirm.
  await openProjectDialogFromTopMenu();
  const optionB = dialog().locator(`[role="option"][title="${cssAttr(projectB)}"]`);
  await optionB.waitFor();
  const bOptionCount = await dialog()
    .locator('[role="option"]')
    .evaluateAll(
      (options, path) => options.filter((option) => option.getAttribute('title') === path).length,
      projectB,
    );
  assert.equal(bOptionCount, 1, '项目列表中的 B 选项必须唯一');
  await optionB.click();
  const confirmSwitch = dialog().getByRole('button', { name: '确认切换', exact: true });
  await confirmSwitch.waitFor();
  assert.equal(await confirmSwitch.isEnabled(), true, '选择 B 后确认切换应可用');
  const badge = dialog().locator('.pi-project-badge');
  assert.ok(await badge.evaluate((e) => e.clientHeight < 28), '当前标签被挤成两行');
  assert.ok(
    await dialog()
      .getByRole('option')
      .first()
      .evaluate((e) => e.getBoundingClientRect().height < 74),
    '切换栏超高',
  );
  await shot('02-switch-dialog');
  await confirmSwitch.click();
  await dialog().waitFor({ state: 'hidden' });

  await eventually(
    async () => (await snapshot()).sessions.find((session) => session.id === aId)?.workspace === projectB,
    '切换后会话路径未变为项目 B',
  );
  const switched = await view(aId);
  assert.equal(switched.session.id, aId, '切换项目不得改变 session.id');
  assert.equal(switched.session.workspace, projectB, '切换后工作区应为项目 B');
  verifyRaw();
  assertHistory(switched.messages, historyBeforeSwitch, '切换后原历史必须完整保留');
  assert.equal(switched.session.permission, 'ask', '切换后权限必须重置为 ask');
  assert.equal(switched.session.draft, draftText, '切换后文本草稿必须保留');
  await eventually(async () => (await composer().inputValue()) === draftText, '切换后输入框未保留草稿');
  assert.equal(server.requests.length, requestsBeforeSwitch, '切换项目不得触发模型请求');
  assertFilesUnchanged();
  await shot('03-switched-to-b');
  result.checks.push(
    'dialog switch keeps session id, preserves history and draft, resets permission to ask, and does not call model',
  );

  // Old workspace receipt must not reveal or rewind the new workspace, even with identical file contents.
  await app.evaluate(({ shell }) => {
    globalThis.__switchReveals = [];
    const record = (path) => {
      globalThis.__switchReveals.push(String(path));
    };
    shell.showItemInFolder = record;
    shell.openPath = async (path) => {
      record(path);
      return '';
    };
  });
  await assert.rejects(
    page.evaluate(({ id, version }) => window.friendPi.revealDelivery(id, version), {
      id: aId,
      version: writeMessage.id,
    }),
    /切换前|原项目/,
  );
  await assert.rejects(
    page.evaluate(({ id, version }) => window.friendPi.openDelivery(id, version), {
      id: aId,
      version: writeMessage.id,
    }),
    /切换前|原项目/,
  );
  assert.deepEqual(await app.evaluate(() => globalThis.__switchReveals), []);
  const firstUser = historyBeforeSwitch.find((m) => m.role === 'user');
  await assert.rejects(
    page.evaluate(({ id, messageId }) => window.friendPi.rewind(id, messageId), {
      id: aId,
      messageId: firstUser.id,
    }),
    /切换项目前/,
  );
  const afterOldReceipt = await view(aId);
  assert.equal(afterOldReceipt.session.workspace, projectB, '拒绝旧回执后工作区应保持为项目 B');
  verifyRaw();
  assertHistory(afterOldReceipt.messages, historyBeforeSwitch, '拒绝旧回执后历史必须保持完整');
  assertFilesUnchanged();
  await shot('04-old-receipt-rejected');
  result.checks.push(
    'old workspace receipt cannot reveal or rewind the new workspace; A and B files unchanged',
  );

  // Restart the app and continue the same session.
  await client.closeWindow();
  await launch();
  await activate(aId);
  await eventually(async () => (await composer().inputValue()) === draftText, '重启后草稿未恢复');
  const restarted = await view(aId);
  assert.equal(restarted.session.id, aId, '重启后会话 id 必须不变');
  assert.equal(restarted.session.workspace, projectB, '重启后会话应仍在项目 B');
  assert.equal(restarted.session.permission, 'ask', '重启后权限应保持 ask');
  assert.equal(restarted.session.draft, draftText, '重启后草稿应保留');
  verifyRaw();
  assertHistory(restarted.messages, historyBeforeSwitch, '重启后原历史必须保留');
  await shot('05-after-restart');

  const requestsBeforeContinue = server.requests.length;
  await composer().fill(promptContinue);
  await composer().press('Enter');
  await page.getByText(replyContinue, { exact: true }).waitFor({ timeout: 20_000 });
  await eventually(async () => (await view(aId)).session.status === 'idle', '继续对话未完成', 20_000);
  assert.equal(server.requests.length, requestsBeforeContinue + 2, '继续对话应仅包含工具请求与最终回复');
  const continued = await view(aId);
  const continuedHistory = JSON.stringify(continued.messages);
  assert.ok(continuedHistory.includes(promptA), '重启后会话缺少旧用户消息');
  assert.ok(continuedHistory.includes(replyA), '重启后会话缺少旧回复');
  assert.ok(continuedHistory.includes(bOnly), '工具 read 结果缺少项目 B 特有内容');
  assert.ok(!continuedHistory.includes(aOnly), '工具 read 结果泄漏项目 A 特有内容');
  assert.ok(continuedHistory.includes(replyContinue), '继续对话回复未写入会话');
  assert.deepEqual(server.errors, [], '模拟模型错误');
  assertFilesUnchanged();
  await shot('06-continue-in-b');
  result.checks.push(
    'after restart same session continues, main model history includes old content, next read tool returns only B-specific content',
  );

  // Fork keeps the full history.
  const requestsBeforeFork = server.requests.length;
  const forked = await action({ type: 'fork', id: aId });
  assert.ok(forked?.id && forked.id !== aId, 'fork 未返回新会话 id');
  const forkedView = await eventually(async () => {
    const forkedSession = await view(forked.id);
    return forkedSession?.messages?.length ? forkedSession : undefined;
  }, 'fork 会话未保留历史');
  const forkedHistory = JSON.stringify(forkedView.messages);
  assert.ok(forkedHistory.includes(promptA), 'fork 历史缺少旧用户消息');
  assert.ok(forkedHistory.includes(replyA), 'fork 历史缺少旧回复');
  assert.ok(forkedHistory.includes(bOnly), 'fork 历史缺少项目 B 内容');
  assert.ok(forkedHistory.includes(replyContinue), 'fork 历史缺少继续对话');
  assert.equal(forkedView.session.workspace, projectB, 'fork 会话应属于项目 B');
  assert.equal(server.requests.length, requestsBeforeFork, 'fork 不得触发模型请求');
  await shot('07-fork-history');
  result.checks.push('fork keeps the switched session history');

  // Direct backend switchProject rejects stale from and unauthorized paths.
  const unauthorizedDir = join(client.root, `switch-unauthorized-${nonce}`);
  mkdirSync(unauthorizedDir);
  writeFileSync(join(unauthorizedDir, 'guard.txt'), '未授权目录保持不变');
  const guardState = fileState(join(unauthorizedDir, 'guard.txt'));
  const sessionsBeforeReject = (await snapshot()).sessions.length;
  await expectRejected('陈旧 from 必须拒绝', () =>
    action({ type: 'switchProject', id: aId, workspace: projectA, from: projectA }),
  );
  assert.equal((await view(aId)).session.workspace, projectB, '陈旧 from 被拒后工作区不得改变');
  await expectRejected('非授权路径必须拒绝', () =>
    action({ type: 'switchProject', id: aId, workspace: unauthorizedDir, from: projectB }),
  );
  assert.equal((await view(aId)).session.workspace, projectB, '非授权路径被拒后工作区不得改变');
  assert.equal((await snapshot()).sessions.length, sessionsBeforeReject, '非法切换不得创建会话');
  assert.equal(
    (await snapshot()).sessions.some((session) => session.workspace === unauthorizedDir),
    false,
    '会话不得绑定到未授权路径',
  );
  assertFileUnchanged('未授权目录 guard 文件', join(unauthorizedDir, 'guard.txt'), guardState);
  assertFilesUnchanged();
  result.checks.push(
    'stale from and unauthorized switchProject targets are rejected without state or file changes',
  );

  // Right-click "项目" -> ProjectDialog -> remove from project into an independent temporary directory.
  const row = page.locator(`.pi-session-row[data-session-id="${aId}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.click({ button: 'right' });
  const rowPopover = page.locator('.pi-row-popover');
  await rowPopover.waitFor();
  await rowPopover.getByRole('button', { name: '项目', exact: true }).click();
  await dialog().waitFor();
  const removeButton = dialog().getByRole('button', { name: '从项目移除', exact: true });
  await removeButton.waitFor();
  assert.equal(await removeButton.isEnabled(), true, '从项目移除按钮应可用');
  await removeButton.click();
  const note = dialog().locator('.pi-project-note');
  assert.match(await note.innerText(), /独立临时工作区/);
  const confirmRemove = dialog().getByRole('button', { name: '确认移出', exact: true });
  await confirmRemove.waitFor();
  assert.equal(await confirmRemove.isEnabled(), true, '确认移出按钮应可用');
  await shot('08-remove-dialog');
  const sessionsBeforeMove = (await snapshot()).sessions.length;
  const messagesBeforeMove = (await view(aId)).messages;
  await confirmRemove.click();
  await dialog().waitFor({ state: 'hidden' });
  const moved = await eventually(async () => {
    const session = (await snapshot()).sessions.find((item) => item.id === aId);
    return session && session.workspace !== projectB ? session : undefined;
  }, '移出项目后工作区未改变');
  assert.equal(moved.id, aId, '移出项目后必须保留 session.id');
  assert.equal(moved.temporary, true, '移出项目后应标记为独立临时工作区');
  assert.equal(isAbsolute(moved.workspace), true, '临时工作区应为绝对路径');
  assert.notEqual(moved.workspace, projectA);
  assert.notEqual(moved.workspace, projectB);
  assert.equal(inside(projectA, moved.workspace), false, '临时工作区不得位于原项目 A 内');
  assert.equal(inside(projectB, moved.workspace), false, '临时工作区不得位于原项目 B 内');
  await eventually(
    async () => existsSync(moved.workspace) && statSync(moved.workspace).isDirectory(),
    '独立临时工作区目录不存在',
    10_000,
  );
  const movedView = await view(aId);
  assertHistory(movedView.messages, messagesBeforeMove, '移出项目后历史必须保留');
  assert.equal(movedView.session.id, aId, '移出项目后 view.session.id 必须不变');
  assert.equal((await snapshot()).sessions.length, sessionsBeforeMove, '移出项目不得新建会话');
  assertFilesUnchanged();
  await shot('09-moved-out');
  result.checks.push(
    'right-click project removal moves session to independent temporary workspace while retaining id and history',
  );

  // Reopen the project dialog from the header after removal: the temporary marker and
  // 「本机独立工作区」 subtitle must be visible while the workspace UUID/path stays hidden.
  await openProjectDialogFromTopMenu();
  await dialog().waitFor();
  const visibleText = await page.evaluate(() => {
    const texts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      const value = node.nodeValue ?? '';
      if (!element || !value.trim()) continue;
      if (element.closest('input, textarea, select, option, script, style')) continue;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      if (element.getClientRects().length === 0) continue;
      texts.push(value);
    }
    return texts.join('\n');
  });
  assert.match(visibleText, /临时/, '移出项目后应显示临时会话标注');
  assert.ok(visibleText.includes('本机独立工作区'), '移出项目后应显示本机独立工作区副标题');
  assert.equal(visibleText.includes(moved.workspace), false, '可见文本不应显示临时工作区绝对路径');
  const workspaceUuids = [
    ...new Set(moved.workspace.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []),
  ];
  assert.ok(workspaceUuids.length > 0, '独立临时工作区路径应包含 UUID：' + moved.workspace);
  for (const uuid of workspaceUuids) {
    assert.equal(
      visibleText.toLowerCase().includes(uuid.toLowerCase()),
      false,
      '可见文本不应显示工作区 UUID',
    );
  }
  await shot('10-temporary');
  await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'hidden' });
  result.checks.push(
    'temporary workspace annotation and subtitle stay visible without exposing workspace UUID or absolute path',
  );

  assert.deepEqual(server.errors, [], '模拟模型错误');
  assert.deepEqual(result.errors, [], '页面错误');
  result.passed = true;
  console.log(
    'PASS switch project keeps id, history, draft, resets permission, isolates receipts, survives restart, rejects stale/unauthorized, and removes to temporary workspace',
  );
} catch (error) {
  result.errors.push(error?.stack ?? String(error));
  for (const message of server.errors) {
    if (!result.errors.includes(message)) result.errors.push(message);
  }
  throw error;
} finally {
  if (!result.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
