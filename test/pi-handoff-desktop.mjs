// Isolated Electron and native Pi runtime acceptance of /handoff.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
  toolText,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'handoff');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const result = { passed: false, sourceSha256, screenshots: [], pageErrors: [], checks: [] };
const prompt = '定位故障，保留已经完成的核验';
const response = '已定位故障，继续验证恢复步骤。';
const focus = '仅保留恢复步骤';
const summary = '故障已定位。待验证恢复步骤。';
const originalDraft = '原会话保留的独立草稿';
const edited = '用户审核后的续接草稿';
const crossDraft = '跨项目审核后的续接草稿';
const symlinkDraft = '符号链接目标的续接草稿';
const gate = deferred();
let attempts = 0;
const server = await fixture((body) => {
  const latest = lastUser(body);
  if (body.messages[0]?.content?.startsWith?.('你是会话交接摘要助手')) {
    attempts++;
    assert.equal(toolNames(body).length, 0, '摘要不允许任何工具');
    assert.equal(body.messages.length, 2, '仅交接提示词及准备好的对话');
    const input = JSON.parse(latest);
    assert.equal(input.focus, focus);
    assert.deepEqual(input.history, [
      { role: 'user', text: prompt },
      { role: 'assistant', text: response },
    ]);
    assert.doesNotMatch(JSON.stringify(body), /SECRET_ATTACHMENT|SECRET_TOOL|原会话保留的独立草稿/);
    if (attempts === 1) return { hold: gate.promise, content: summary };
    if (attempts === 2) return { httpError: 400 };
    return summary;
  }
  if (latest.startsWith(prompt)) {
    if (body.messages.at(-1)?.role !== 'tool') return tool('read', { path: 'private-tool.txt' });
    assert.match(toolText(body).at(-1), /SECRET_TOOL/);
    return response;
  }
  if (latest === edited) return '用户已经主动发送续接草稿。';
  if (latest === crossDraft) return '跨项目会话已由用户发送续接草稿。';
  throw Error('Unexpected request: ' + latest.slice(0, 100));
});
const client = await isolatedApp(server, executable);
let app, page;
const action = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const composer = () =>
  page.locator('.pi-ordinary-chat').first().getByRole('textbox', { name: '输入消息', exact: true });
const dialog = () => page.getByRole('dialog', { name: '转至新会话继续' });
const button = (name) => dialog().getByRole('button', { name, exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  result.screenshots.push(name + '.png');
};
async function openSlash() {
  await composer().fill('/handoff');
  await composer().press('Enter');
  await dialog().waitFor();
}
async function openMenu() {
  await page.getByRole('button', { name: '添加附件与工作模式', exact: true }).first().click();
  await page
    .getByRole('button', { name: /转至新会话继续/ })
    .first()
    .click();
  await dialog().waitFor();
}
async function fillFocus() {
  await dialog()
    .getByRole('textbox', { name: /续接重点/ })
    .fill(focus);
}
const targetSelect = () => dialog().getByRole('combobox', { name: '目标项目', exact: true });
const pickButton = () => dialog().getByRole('button', { name: '选择文件夹', exact: true });
async function mockPicker(value) {
  await app.evaluate(({ dialog }, value) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') throw new Error('仅在隔离测试中模拟文件夹选择器');
    if (typeof dialog.showOpenDialog !== 'function') throw new Error('缺少原生文件夹选择器');
    dialog.showOpenDialog = (...args) => {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined;
      const respond = () => {
        if (value === 'throw') return Promise.reject(new Error('模拟文件夹选择器失败'));
        if (value === 'hold')
          return new Promise((resolve) => {
            globalThis.__friendPickResolve = resolve;
          });
        return Promise.resolve(
          value === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [value] },
        );
      };
      const promise = respond();
      if (callback) promise.then(callback, () => callback({ canceled: true, filePaths: [] }));
      return promise;
    };
  }, value);
}
async function resolvePicker(result) {
  await app.evaluate((result) => {
    const resolve = globalThis.__friendPickResolve;
    globalThis.__friendPickResolve = undefined;
    if (!resolve) throw new Error('文件夹选择器未处于等待状态');
    resolve(result);
  }, result);
}
try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.pageErrors.push(error.message));
  await composer().waitFor();
  const source = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  const beforeCount = (await snapshot()).sessions.length;
  writeFileSync(join(source.workspace, 'private-tool.txt'), 'SECRET_TOOL');
  writeFileSync(join(source.workspace, 'private-attachment.txt'), 'SECRET_ATTACHMENT');
  await action({ type: 'send', id: source.id, text: prompt, attachments: ['private-attachment.txt'] });
  await page.getByText(response, { exact: true }).waitFor();
  await eventually(async () => (await view(source.id)).session.status === 'idle', '原会话未空闲');
  const dataDir = join(client.data, 'pi-sessions', source.id);
  const transcript = join(
    dataDir,
    readdirSync(dataDir).find((name) => name.endsWith('.jsonl')),
  );
  const sourceBytes = readFileSync(transcript);
  const sourceHistory = (await view(source.id)).messages;
  await openSlash();
  await fillFocus();
  await button('生成交接草稿').click();
  await eventually(() => attempts === 1, '摘要请求未发出');
  await shot('01-generating');
  await button('取消').click();
  await dialog().waitFor({ state: 'hidden' });
  gate.resolve();
  assert.equal((await snapshot()).sessions.length, beforeCount);
  assert.deepEqual(readFileSync(transcript), sourceBytes);
  result.checks.push('slash invoked native model-only request, cancellation created no session');

  await composer().fill(originalDraft);
  await eventually(async () => (await view(source.id)).session.draft === originalDraft, '原草稿未保存');
  await openMenu();
  await fillFocus();
  await button('生成交接草稿').click();
  await dialog().getByRole('alert').waitFor();
  assert.equal(await button('创建新会话').isEnabled(), false);
  await shot('02-generation-error');
  await button('重新生成交接草稿').click();
  const preview = dialog().getByRole('textbox', { name: '交接草稿', exact: true });
  await preview.waitFor();
  assert.match(await preview.inputValue(), /故障已定位/);
  assert.match(await preview.inputValue(), /资料范围/);
  await shot('03-editable-preview');
  await preview.fill(edited);
  // A policy modification invalidates the existing preview before creation.
  const currentPermission = (await view(source.id)).session.permission;
  const changedPermission = currentPermission === 'ask' ? 'auto' : 'ask';
  await action({ type: 'update', id: source.id, patch: { permission: changedPermission } });
  await button('创建新会话').click();
  await dialog().getByRole('alert').filter({ hasText: '原会话已变化' }).waitFor();
  assert.equal(await preview.inputValue(), edited, '失效时保留编辑的文字');
  assert.equal((await snapshot()).sessions.length, beforeCount);
  await action({ type: 'update', id: source.id, patch: { permission: currentPermission } });
  await button('重新生成交接草稿').click();
  await eventually(async () => (await preview.inputValue()).includes(summary), '草稿未重新生成');
  await preview.fill(edited);
  const requestCount = server.requests.length;
  await button('创建新会话').click();
  await dialog().waitFor({ state: 'hidden' });
  const target = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.title.startsWith('继续 · ') && session.id !== source.id,
      ),
    '未创建新会话',
  );
  assert.equal(target.kind, 'chat');
  assert.equal(target.parentId, undefined);
  assert.equal(target.workspace, source.workspace);
  assert.equal(target.profileId, (await view(source.id)).session.profileId);
  assert.equal(target.permission, currentPermission);
  const targetView = await view(target.id);
  assert.deepEqual(targetView.messages, []);
  assert.equal(targetView.session.draft, edited);
  assert.equal(server.requests.length, requestCount, '确认仅创建草稿，不发送模型请求');
  await eventually(async () => (await composer().inputValue()) === edited, '新会话未显示交接草稿');
  await shot('04-new-session-draft');
  assert.equal((await view(source.id)).session.draft, originalDraft);
  assert.deepEqual((await view(source.id)).messages, sourceHistory);
  assert.deepEqual(readFileSync(transcript), sourceBytes);
  result.checks.push(
    'generation failure retry, editable preview, stale revision rejection, source immutable and new independent draft',
  );
  await composer().press('Enter');
  await server.waitFor((body) => lastUser(body) === edited, '主动发送未进入 Pi');
  await page.getByText('用户已经主动发送续接草稿。', { exact: true }).waitFor();
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.pageErrors, []);
  result.checks.push('user explicitly sends the editable handoff draft');

  // Extended: repeated handoff from the original session and cross-project target selection.
  assert.equal(
    await page.evaluate(() => typeof window.friendPi.pickHandoffProject),
    'function',
    '缺少 pickHandoffProject',
  );
  const realProject = join(client.root, 'handoff-project');
  const unauthorizedProject = join(client.root, 'handoff-unauthorized');
  const symlinkReal = join(client.root, 'handoff-symlink-real');
  const symlinkProject = join(client.root, 'handoff-symlink-project');
  for (const path of [realProject, unauthorizedProject, symlinkReal, symlinkProject]) mkdirSync(path);
  writeFileSync(join(realProject, 'keep.txt'), '目标项目原有文件保持不变');
  writeFileSync(join(symlinkReal, 'keep.txt'), '符号链接真实目录文件保持不变');
  writeFileSync(join(unauthorizedProject, 'guard.txt'), '未授权目录保持不变');
  async function activateSource() {
    const current = (await snapshot()).sessions.find((session) => session.id === source.id);
    await page.getByText(current.title, { exact: true }).first().click();
    await eventually(async () => (await composer().inputValue()) === originalDraft, '未切回原会话');
  }
  const optionValues = async () =>
    targetSelect()
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.value));

  await activateSource();
  const sourceBeforeCross = await view(source.id);
  assert.equal(sourceBeforeCross.session.draft, originalDraft);
  assert.deepEqual(sourceBeforeCross.messages, sourceHistory);
  const sessionCountBeforeCross = (await snapshot()).sessions.length;
  await openMenu();
  await fillFocus();
  const attemptsBeforeCross = attempts;
  await button('生成交接草稿').click();
  const review = dialog().getByRole('textbox', { name: '交接草稿', exact: true });
  await eventually(async () => (await review.inputValue()).includes(summary), '跨项目交接草稿未生成');
  assert.equal(attempts, attemptsBeforeCross + 1);
  await review.fill(crossDraft);
  const attemptsAfterSummary = attempts;
  const requestsAfterSummary = server.requests.length;
  assert.equal(await targetSelect().inputValue(), source.workspace, '默认目标应为当前工作区');
  const defaults = await optionValues();
  assert.equal(new Set(defaults).size, defaults.length, '目标项目选项必须去重');
  assert.ok(
    defaults.every((value) => isAbsolute(value)),
    '目标项目选项应为完整路径',
  );
  assert.ok(defaults.includes(source.workspace));

  // Loading state while the native folder picker is pending, then user cancel.
  await mockPicker('hold');
  await pickButton().click();
  await dialog().getByRole('status').waitFor();
  assert.equal(await pickButton().isDisabled(), true);
  assert.equal(await targetSelect().isDisabled(), true);
  await shot('05-picker-loading');
  await resolvePicker({ canceled: true, filePaths: [] });
  await eventually(async () => !(await pickButton().isDisabled()), '选择文件夹加载后未恢复');
  assert.equal(await targetSelect().inputValue(), source.workspace);
  assert.equal(await review.inputValue(), crossDraft);
  assert.equal(attempts, attemptsAfterSummary, '取消选择不重做摘要');
  result.checks.push('folder picker loading state disables controls and cancel keeps target and draft');

  // Picker failure surfaces an error without changing target or draft.
  await mockPicker('throw');
  await pickButton().click();
  await dialog().getByRole('alert').waitFor();
  assert.equal(await targetSelect().inputValue(), source.workspace);
  assert.equal(await review.inputValue(), crossDraft);
  assert.equal(attempts, attemptsAfterSummary, '选择器报错不重做摘要');
  await shot('06-picker-error');

  // Picker cancel returns undefined and leaves no error.
  await mockPicker(null);
  await pickButton().click();
  await eventually(async () => !(await pickButton().isDisabled()), '取消选择后按钮未恢复');
  assert.equal(await dialog().getByRole('alert').count(), 0);
  assert.equal(await targetSelect().inputValue(), source.workspace);
  assert.equal(await review.inputValue(), crossDraft);
  await shot('07-picker-cancel');

  // Choose another project via the isolated native picker; summary is not regenerated.
  await mockPicker(realProject);
  await pickButton().click();
  await eventually(async () => (await targetSelect().inputValue()) === realProject, '未选中目标项目');
  assert.equal(await review.inputValue(), crossDraft, '切换目标必须保留草稿');
  assert.equal(attempts, attemptsAfterSummary, '切换目标不重做摘要');
  assert.equal(server.requests.length, requestsAfterSummary, '切换目标不发送模型请求');
  const pickedOptions = await optionValues();
  assert.equal(new Set(pickedOptions).size, pickedOptions.length, '最近项目必须去重');
  assert.equal(pickedOptions.filter((value) => value === realProject).length, 1);
  assert.ok(pickedOptions.includes(source.workspace));
  const note = dialog().locator('.pi-handoff-target-note');
  await note.waitFor();
  const noteText = await note.innerText();
  for (const keyword of ['发送', '审核草稿', '逐项审批', '原会话', '历史'])
    assert.ok(noteText.includes(keyword), '跨项目提示缺少：' + keyword);
  const selectedOption = targetSelect().locator('option:checked');
  const selectedText = (await selectedOption.textContent()) ?? '';
  assert.ok(selectedText.startsWith('handoff-project'), '目标选项应先显示本地项目名：' + selectedText);
  assert.equal(await selectedOption.getAttribute('title'), realProject, '目标选项 title 应为完整路径');
  await shot('08-cross-project-target');

  // Native select switching back and forth keeps the edited draft and does not re-summarize.
  await targetSelect().selectOption(source.workspace);
  assert.equal(await review.inputValue(), crossDraft);
  assert.equal(await note.count(), 0);
  assert.equal(attempts, attemptsAfterSummary);
  await shot('09-switch-back');
  await targetSelect().selectOption(realProject);
  assert.equal(await review.inputValue(), crossDraft);
  await note.waitFor();
  assert.equal(attempts, attemptsAfterSummary);

  const requestCountCross = server.requests.length;
  await button('创建新会话').click();
  await dialog().waitFor({ state: 'hidden' });
  const crossTarget = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.id !== source.id && session.workspace === realProject,
      ),
    '未创建跨项目会话',
  );
  assert.notEqual(crossTarget.id, target.id);
  assert.equal(crossTarget.kind, 'chat');
  assert.equal(crossTarget.parentId, undefined);
  assert.equal(crossTarget.permission, 'ask');
  assert.equal(crossTarget.profileId, sourceBeforeCross.session.profileId);
  const crossView = await view(crossTarget.id);
  assert.deepEqual(crossView.messages, []);
  assert.equal(crossView.session.draft, crossDraft);
  assert.equal(crossView.session.permission, 'ask');
  assert.equal(server.requests.length, requestCountCross, '跨项目确认不得自动发送或执行');
  await eventually(async () => (await composer().inputValue()) === crossDraft, '跨项目会话未显示草稿');
  assert.equal((await snapshot()).sessions.length, sessionCountBeforeCross + 1, '跨项目交接只创建一个新会话');
  assert.equal(readFileSync(join(realProject, 'keep.txt'), 'utf8'), '目标项目原有文件保持不变');
  assert.equal(readFileSync(join(source.workspace, 'private-tool.txt'), 'utf8'), 'SECRET_TOOL');
  assert.equal(readFileSync(join(source.workspace, 'private-attachment.txt'), 'utf8'), 'SECRET_ATTACHMENT');
  assert.deepEqual(readFileSync(transcript), sourceBytes);
  assert.equal((await view(source.id)).session.draft, originalDraft);
  assert.deepEqual((await view(source.id)).messages, sourceHistory);
  assert.equal((await view(target.id)).session.workspace, source.workspace);
  await shot('10-cross-project-draft');

  await composer().press('Enter');
  await server.waitFor((body) => lastUser(body) === crossDraft, '跨项目续接草稿未进入 Pi');
  await page.getByText('跨项目会话已由用户发送续接草稿。', { exact: true }).waitFor();
  await eventually(async () => (await view(crossTarget.id)).messages.length >= 2, '跨项目对话未写入');
  await shot('11-cross-project-sent');
  result.checks.push(
    'picker loading/error/cancel safe, select switching preserves draft without resummary, cross-project session created with ask and editable draft only',
  );

  // Replaced with a symlink after selection: creation must be rejected.
  await activateSource();
  await openMenu();
  await fillFocus();
  await button('生成交接草稿').click();
  await eventually(async () => (await review.inputValue()).includes(summary), '符号链接场景草稿未生成');
  await review.fill(symlinkDraft);
  await mockPicker(symlinkProject);
  await pickButton().click();
  await eventually(async () => (await targetSelect().inputValue()) === symlinkProject, '未选中符号链接目标');
  const sessionsBeforeSymlink = (await snapshot()).sessions.length;
  rmSync(symlinkProject, { recursive: true, force: true });
  symlinkSync(symlinkReal, symlinkProject);
  await button('创建新会话').click();
  await dialog().getByRole('alert').waitFor();
  assert.equal((await snapshot()).sessions.length, sessionsBeforeSymlink, '符号链接目标不得创建会话');
  assert.equal(await review.inputValue(), symlinkDraft, '拒绝后保留草稿');
  assert.equal(
    (await snapshot()).sessions.some((session) => session.workspace === symlinkProject),
    false,
  );
  assert.equal(readFileSync(join(symlinkReal, 'keep.txt'), 'utf8'), '符号链接真实目录文件保持不变');
  await shot('12-symlink-rejected');
  await button('取消').click();
  await dialog().waitFor({ state: 'hidden' });

  // Direct create for a path never authorized via select or picker must be rejected.
  const sessionsBeforeUnauthorized = (await snapshot()).sessions.length;
  const prepared = await action({ type: 'handoff', id: source.id, op: 'prepare', focus });
  assert.ok(prepared.id && prepared.message, '未获得未授权路径测试草稿');
  let unauthorizedRejected = false;
  try {
    const created = await action({
      type: 'handoff',
      id: source.id,
      op: 'create',
      text: crossDraft,
      revision: prepared.id,
      targetWorkspace: unauthorizedProject,
    });
    if (!created?.id) unauthorizedRejected = true;
  } catch {
    unauthorizedRejected = true;
  }
  assert.equal(unauthorizedRejected, true, '未授权路径必须拒绝创建');
  assert.equal((await snapshot()).sessions.length, sessionsBeforeUnauthorized);
  assert.equal(readFileSync(join(unauthorizedProject, 'guard.txt'), 'utf8'), '未授权目录保持不变');
  assert.deepEqual(readFileSync(transcript), sourceBytes);
  assert.equal((await view(source.id)).session.draft, originalDraft);
  await action({ type: 'handoff', id: source.id, op: 'cancel' }).catch(() => {});
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.pageErrors, []);
  result.checks.push(
    'symlinked target and unauthorized targetWorkspace rejected without touching source or files',
  );
  result.passed = true;
  console.log('PASS native Pi handoff cancellation, retry, safety, edit, create and explicit continuation');
} finally {
  gate.resolve();
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
