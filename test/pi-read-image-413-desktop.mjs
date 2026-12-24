// Isolated Electron acceptance for manually confirmed HTTP 413 retry after a read_image tool image.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'read-image-413');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);

// The same real 200x100 PNG used by the read_image desktop acceptance.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAAB+klEQVR42u3dPU4CURSGYTDugcSVUE/saeip3IArYAVswMqeht6wHNZhYWKHRvmZ85153spCzXXuk3NHQJwvhuVMunYPLoHAUkyP3x8d9weXQxc2rFcmlhyFAksCS2AJLAksgSWwBJYElsASWBJYmkW9bOZPPb2/5v7Mp83OxptYmtLE0oW9bD9+/oS37TNYug6mc5+ciAyscqTOfXkWL7Dqejr33SKEuXnPUHWf72xiTZRU0OFoYgWPk8qjC6zsnS5rC6z4Pa5pC6wOu1vQFlhN9rWaLbD67GgpW2C1mhN11gNWt7vmIqsCS2AZDDlrA6vns3WjrxAsgSWwnIMTXydYAsu4ylktWAJLYAks9bzBGnfNYAksgSWwJLAElsCSwBJYAksCa6QS37JxrDWDJbAElsBS29usEVcLlsAytHLWCZbAElhOw4mvEKyGtiqsDSyBZTDkrAqsVrbqrAesPntZSjlYTXa02uwEq8O+FrzbAyt+d2v+DgFW9h6XfTgNrOCdrvwgrX/de6v9vun7B9V/TsnEytv7iNftmFj3sHWV6ZX14lWwAg7HxD87A2ucw/FXZImYwPJgvZt3TWpinTY7104mlsASWBJYAkuT/a3wq2G9cgV7d9wfTCw5CgWWdO97rH8fwDKxJLAElno3XwxLV0EmlsDShPsEkVaLVEBYNkoAAAAASUVORK5CYII=';
const PNG = Buffer.from(PNG_BASE64, 'base64');
const PNG_NAME = 'read-image-413-fixture.png';
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');
const DATA_URL = 'data:image/png;base64,' + PNG_BASE64;

const PROMPT = 'READ-IMAGE-413-A 请读取工作区图片后再回答。';
const ANSWER = '已禁用读图工具并重试成功。';
const IMAGE_413_MESSAGE = 'Request too large for gpt';
const AUTH_PROMPT = 'READ-IMAGE-413-B 仅模拟 401。';
const AUTH_ANSWER = '401 不应触发自动禁用读图分支。';

const imageParts = (body) =>
  body.messages
    .flatMap((message) => (typeof message.content === 'string' ? [] : (message.content ?? [])))
    .filter((part) => part?.type === 'image_url');
const lastUserMessage = (body) => body.messages.findLast((message) => message.role === 'user');
const lastUserText = (body) => textOf(lastUserMessage(body));
const hasPrompt = (body, prompt) =>
  body.messages.some((message) => message.role === 'user' && textOf(message).includes(prompt));
const hasReadImageTool = (body) => toolNames(body).includes('read_image');
const calledReadImage = (body) =>
  body.messages.some(
    (message) =>
      message.role === 'assistant' && JSON.stringify(message.tool_calls ?? []).includes('read_image'),
  );

let saw413 = 0;
let saw401 = 0;
let readImageCalls = 0;
const server = await fixture((body) => {
  if (hasPrompt(body, PROMPT)) {
    if (imageParts(body).length) {
      saw413++;
      return { httpError: 413, message: IMAGE_413_MESSAGE };
    }
    if (!calledReadImage(body) && readImageCalls === 0 && hasReadImageTool(body)) {
      readImageCalls++;
      return tool('read_image', { path: PNG_NAME }, 'call_read_image_413');
    }
    return ANSWER;
  }
  if (hasPrompt(body, AUTH_PROMPT)) {
    if (imageParts(body).length) {
      saw401++;
      return { httpError: 401, message: 'Unauthorized fixture' };
    }
    if (!calledReadImage(body) && hasReadImageTool(body)) {
      return tool('read_image', { path: PNG_NAME }, 'call_read_image_401');
    }
    return AUTH_ANSWER;
  }
  return '未预期的验收输入';
});
const client = await isolatedApp(server, executable);
let page;
let sourceId;
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const failedMessage = () => chat().locator('.pi-message-assistant.is-error');
const retryBox = () => chat().locator('.pi-message-retry');
const readImageRetryButton = () =>
  retryBox().getByRole('button', { name: '禁用读图工具并重试', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function activate(id) {
  await page.locator(`.pi-session-row[data-session-id="${id}"] > button`).first().click();
  await page.locator(`.pi-session-row[data-session-id="${id}"] button[aria-current="true"]`).waitFor();
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === id,
    '未切换到会话 ' + id,
  );
  await composer().waitFor();
}
async function createSession(title) {
  const created = await act({ type: 'new', title });
  assert.ok(created.id, '新建会话失败：' + title);
  await eventually(
    async () => (await snapshot()).sessions.some((session) => session.id === created.id),
    '新建会话未出现在 snapshot：' + title,
  );
  await activate(created.id);
  return created.id;
}
const dialogSelector =
  'dialog[open], [role="alertdialog"], [role="dialog"], [aria-modal="true"], .pi-modal, .pi-confirm, .pi-confirm-dialog, .pi-confirm-modal, .pi-confirm-overlay, .pi-confirm-box, .pi-confirm-backdrop, .pi-modal-backdrop, .pi-dialog';
async function visibleDialog() {
  const candidates = page.locator(dialogSelector);
  for (let index = 0; index < (await candidates.count()); index++) {
    const candidate = candidates.nth(index);
    if (await candidate.isVisible()) return candidate;
  }
  return null;
}
// Supports both Chromium native confirm dialogs (page dialog event) and in-app custom dialogs.
async function confirmAction(trigger, decision) {
  let native;
  let nativeHandled = false;
  const onDialog = (dialog) => {
    native = { kind: dialog.type(), message: dialog.message() };
    const settled = decision === 'accept' ? dialog.accept() : dialog.dismiss();
    return settled
      .catch(() => {})
      .then(() => {
        nativeHandled = true;
      });
  };
  page.once('dialog', onDialog);
  try {
    await trigger();
    for (let tick = 0; tick < 16 && !nativeHandled; tick++) await new Promise((done) => setTimeout(done, 50));
    if (nativeHandled) return { type: 'native', ...native };
    if (native) {
      await eventually(async () => nativeHandled, '确认对话框未关闭', 5_000);
      return { type: 'native', ...native };
    }
    const dialog = await eventually(() => visibleDialog(), '点击后未出现确认对话框（native 或自绘）', 8_000);
    const text = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
    const cancelPattern = /取消|关闭|返回|放弃|暂不|不了|再想想|保留|不变|算了|不重试|^否$|^不$/;
    const acceptPattern = /确认|确定|继续|仍要|重试|去掉图片|禁用读图|^好$|^是$|^可以$/;
    const buttons = dialog.locator('button');
    let target;
    for (let index = 0; index < (await buttons.count()); index++) {
      const button = buttons.nth(index);
      if (!(await button.isVisible()) || (await button.isDisabled())) continue;
      const label = ((await button.innerText()) || (await button.getAttribute('aria-label')) || '').trim();
      const matched =
        decision === 'cancel'
          ? cancelPattern.test(label)
          : acceptPattern.test(label) && !cancelPattern.test(label);
      if (matched) {
        target = button;
        break;
      }
    }
    if (target) await target.click();
    else if (decision === 'cancel') await page.keyboard.press('Escape');
    else throw new Error('确认对话框缺少确认按钮：' + text);
    await eventually(async () => !(await dialog.isVisible()), '确认对话框未关闭', 5_000);
    return { type: 'custom', message: text };
  } finally {
    page.off('dialog', onDialog);
  }
}

try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  const source = await eventually(
    async () => (await snapshot()).sessions.find((session) => session.kind === 'chat'),
    '未找到初始会话',
  );
  sourceId = source.id;
  writeFileSync(join(source.workspace, PNG_NAME), PNG);
  const sessionsBefore = (await snapshot()).sessions.length;

  // 1. A read_image tool image answered with HTTP 413 must not auto-disable tools or auto-create a branch.
  await composer().fill(PROMPT);
  await composer().press('Enter');
  const failedView = await eventually(
    async () => {
      const current = await view(sourceId);
      return current.session.status === 'failed' ? current : null;
    },
    '413 后原会话未进入 failed 状态',
    60_000,
  );
  const originalTitle = failedView.session.title;
  const failedReply = failedView.messages.at(-1);
  proof.errorText = failedReply?.text;
  console.log('413 message.text:', JSON.stringify(failedReply?.text));
  assert.equal(failedReply?.role, 'assistant');
  assert.equal(failedReply?.error, true);
  assert.match(failedReply?.text ?? '', /413\b/);
  const readTool = failedView.messages.find(
    (message) => message.role === 'tool' && message.tool === 'read_image',
  );
  assert.ok(readTool, '原分支缺少 read_image 工具回执');
  assert.equal(readTool.error, false);
  assert.equal(failedView.messages.filter((message) => message.role === 'user').length, 1);
  assert.deepEqual(
    failedView.context?.images,
    { count: 1, bytes: PNG.length },
    '原分支应保留 context.images',
  );
  await failedMessage().waitFor();
  await retryBox().waitFor();
  assert.equal(await readImageRetryButton().count(), 1, '413 失败后应显示手动「禁用读图工具并重试」');
  assert.equal(
    await retryBox().getByRole('button', { name: '重试', exact: true }).count(),
    0,
    '有 read_image 工具回执时普通重试应不可用',
  );
  await page.waitForTimeout(4_000);
  const afterAutoWait = await snapshot();
  assert.equal(afterAutoWait.sessions.length, sessionsBefore, '413 后不应自动创建禁用读图分支');
  assert.equal(
    afterAutoWait.sessions.some((session) => session.title.startsWith('禁用读图工具并重试 · ')),
    false,
    '413 后不应自动出现「禁用读图工具并重试 ·」分支',
  );
  assert.equal(server.requests.length, 2, '413 后不应自动发出禁用读图重试请求');
  assert.equal(saw413, 1, '应只发出一次携带 read_image 图片的 413 请求');
  assert.equal(await visibleDialog(), null, '413 后不应自动弹出确认对话框');
  assert.equal(
    await page
      .locator('.pi-session-notice')
      .filter({ hasText: /已禁用读图工具并重试|已去掉本轮图片重试/ })
      .count(),
    0,
    '413 后不应出现自动禁用读图的成功提示',
  );
  const beforeCancel = await view(sourceId);
  assert.equal(beforeCancel.session.status, 'failed');
  check(
    'read_image 工具图片触发 413 后不自动禁用读图、不自动建分支、不自动重试，原会话保持 failed 并显示手动「禁用读图工具并重试」',
  );
  await shot('01-413-manual-read-image-button');

  // 2. Cancelling the confirmation keeps the original failed session, tool receipt, and image untouched.
  const requestsBeforeConfirm = server.requests.length;
  const cancelDialog = await confirmAction(() => readImageRetryButton().click(), 'cancel');
  proof.cancelDialog = cancelDialog;
  await page.waitForTimeout(800);
  const afterCancel = await view(sourceId);
  assert.deepEqual(afterCancel.messages, beforeCancel.messages, '取消确认后原会话消息不应变化');
  assert.deepEqual(
    afterCancel.context?.images,
    beforeCancel.context?.images,
    '取消确认后原会话图片应保持不变',
  );
  assert.equal(afterCancel.session.status, 'failed', '取消确认后原会话仍应为 failed');
  assert.equal(afterCancel.session.title, originalTitle);
  assert.equal((await snapshot()).sessions.length, sessionsBefore, '取消确认不应创建分支');
  assert.equal(server.requests.length, requestsBeforeConfirm, '取消确认不应发出模型请求');
  assert.equal(
    await page.locator('.pi-session-row.is-active').getAttribute('data-session-id'),
    sourceId,
    '取消确认后应停留在原会话',
  );
  await failedMessage().waitFor();
  assert.equal(await readImageRetryButton().count(), 1);
  check(
    '点击「禁用读图工具并重试」后在确认对话框取消：原会话、read_image 回执与图片不变，未创建分支且未发出请求',
  );
  await shot('02-confirm-cancelled');

  // 3. Confirming the same button creates a fresh branch with read_image disabled.
  const confirmDialog = await confirmAction(() => readImageRetryButton().click(), 'accept');
  proof.confirmDialog = confirmDialog;
  const branch = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.id !== sourceId && session.title === '禁用读图工具并重试 · ' + originalTitle,
      ),
    '确认「禁用读图工具并重试」后未创建「禁用读图工具并重试 · 原标题」分支',
    60_000,
  );
  assert.equal(branch.title, '禁用读图工具并重试 · ' + originalTitle);
  assert.equal(branch.parentId, sourceId, '禁用读图重试分支应挂载在原会话下');
  const snapshotAfterBranch = await snapshot();
  assert.equal(snapshotAfterBranch.sessions.length, sessionsBefore + 1, '确认后只应创建一个禁用读图重试分支');
  assert.ok(snapshotAfterBranch.sessions.some((session) => session.id === sourceId));
  assert.ok(snapshotAfterBranch.sessions.some((session) => session.id === branch.id));
  assert.equal(
    snapshotAfterBranch.sessions.filter((session) => session.parentId === sourceId).length,
    1,
    '只应有一个禁用读图重试分支',
  );
  await eventually(
    async () =>
      (await page.locator('.pi-session-row.is-active').getAttribute('data-session-id')) === branch.id,
    '确认禁用读图重试后未切换到新分支',
  );
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === branch.id,
    '确认禁用读图重试后主聊天区未显示新分支',
  );
  await eventually(
    async () => {
      const current = await view(branch.id);
      return (
        current.session.status === 'idle' &&
        current.messages.some((message) => message.role === 'assistant' && message.text === ANSWER)
      );
    },
    '确认禁用读图分支未成功回答',
    60_000,
  );
  await chat().getByText(ANSWER, { exact: true }).waitFor();

  assert.equal(
    server.requests.length,
    requestsBeforeConfirm + 1,
    '总请求次数应为 3（read_image 调用 + 413 主请求 + 确认后的禁用读图请求）',
  );
  assert.equal(saw413, 1, '应只发出一次携带 read_image 图片的 413 请求');
  const [toolCallBody, imageBody, retriedBody] = server.requests.map((record) => record.body);
  assert.ok(hasReadImageTool(toolCallBody), '首请求应提供 read_image');
  assert.equal(imageParts(toolCallBody).length, 0);
  assert.equal(lastUserText(toolCallBody), PROMPT);
  assert.equal(imageParts(imageBody).length, 1, 'read_image 工具回传后的请求应带一张 image_url');
  assert.equal(imageParts(imageBody)[0].image_url.url, DATA_URL, 'image_url 应为完整 PNG data URL');
  assert.equal(toolNames(retriedBody).includes('read_image'), false, '禁用读图分支 tools 不应含 read_image');
  assert.equal(imageParts(retriedBody).length, 0, '禁用读图分支不应带 image_url');
  assert.equal(lastUserText(retriedBody), PROMPT, '禁用读图分支应保留用户原文');
  assert.equal(
    retriedBody.messages.filter((message) => message.role === 'user').length,
    1,
    '禁用读图分支请求只应有一条 user',
  );
  assert.equal(
    retriedBody.messages.filter((message) => message.role === 'tool').length,
    0,
    '禁用读图分支不应继承 read_image 工具结果',
  );
  assert.match(
    retriedBody.messages
      .filter((message) => message.role === 'system')
      .map((message) => textOf(message))
      .join('\n'),
    /图片工具已禁用/,
  );

  const after = await view(branch.id);
  const afterUsers = after.messages.filter((message) => message.role === 'user');
  assert.equal(afterUsers.length, 1, '新分支不应出现重复 user 消息');
  assert.equal(afterUsers[0].text, PROMPT);
  assert.equal(
    after.messages.some((message) => message.error),
    false,
    '新分支不应保留失败回复',
  );
  assert.equal(after.session.title, '禁用读图工具并重试 · ' + originalTitle);
  assert.equal(after.session.parentId, sourceId);
  assert.equal(after.session.status, 'idle');
  assert.equal(after.context?.images?.count ?? 0, 0, '新分支不应保留图片 context');
  assert.equal(after.context?.images?.bytes ?? 0, 0, '新分支图片 context 字节数应为 0');
  assert.equal(after.messages.at(-1)?.role, 'assistant');
  assert.equal(after.messages.at(-1)?.text, ANSWER);
  assert.equal(await chat().locator('.pi-message-user').count(), 1, '页面不应出现重复 user 气泡');
  assert.equal(await chat().locator('.pi-message-assistant.is-error').count(), 0);
  assert.equal(await chat().locator('.pi-message-retry').count(), 0);
  check(
    '取消后再次点击「禁用读图工具并重试」并确认才创建「禁用读图工具并重试 · 原标题」并切换：新分支 tools 无 read_image、无 image_url、user 原文一次，成功回答且无 error',
  );
  await shot('03-manual-branch-success');

  const original = await view(sourceId);
  const originalReply = original.messages.at(-1);
  assert.equal(original.session.title, originalTitle);
  assert.equal(original.session.status, 'failed', '原分支应保留 failed 状态');
  assert.equal(originalReply?.role, 'assistant');
  assert.equal(originalReply?.error, true, '原分支 assistant 仍应为 error');
  assert.equal(originalReply?.text, proof.errorText, '原分支应保留 413 错误文本');
  assert.equal(original.messages.filter((message) => message.role === 'user').length, 1);
  const originalTool = original.messages.find(
    (message) => message.role === 'tool' && message.tool === 'read_image',
  );
  assert.ok(originalTool, '原分支应保留 read_image 工具回执');
  assert.equal(originalTool.error, false);
  assert.match(originalTool.text, /"mimeType":"image\/png"/);
  assert.equal(originalTool.hash, PNG_SHA256);
  assert.deepEqual(original.context?.images, { count: 1, bytes: PNG.length }, '原分支应保留 context.images');
  const snapshotAfterSuccess = await snapshot();
  assert.ok(snapshotAfterSuccess.sessions.some((session) => session.id === sourceId));
  assert.ok(snapshotAfterSuccess.sessions.some((session) => session.id === branch.id));
  check(
    '原分支仍存在：failed + error 回复 + read_image 工具回执 + context.images=1，snapshot 同时含原分支与确认后的禁用读图分支',
  );
  await shot('04-original-failed-with-image');

  // 4. Re-entering the original failed branch must not trigger an automatic fork.
  const beforeReentry = await snapshot();
  const requestsBeforeReentry = server.requests.length;
  await activate(sourceId);
  await failedMessage().waitFor();
  await retryBox().waitFor();
  assert.equal(await readImageRetryButton().count(), 1, '原分支应显示手动「禁用读图工具并重试」按钮');
  assert.equal(
    await retryBox().getByRole('button', { name: '重试', exact: true }).count(),
    0,
    '有 read_image 工具回执时普通重试应不可用',
  );
  await page.waitForTimeout(4_000);
  const afterReentry = await snapshot();
  assert.equal(
    afterReentry.sessions.length,
    beforeReentry.sessions.length,
    '再次进入原分支等待后不应自动再创建分支',
  );
  assert.equal(server.requests.length, requestsBeforeReentry, '再次进入原分支不应再发出模型请求');
  assert.equal(
    afterReentry.sessions.filter((session) => session.parentId === sourceId).length,
    1,
    '再次进入原分支后仍只应有一个禁用读图重试分支',
  );
  assert.equal((await view(sourceId)).session.status, 'failed');
  assert.equal(await readImageRetryButton().count(), 1);
  check(
    '再次进入原失败分支等待 4 秒不会重复自动创建分支（session 数不变），手动「禁用读图工具并重试」按钮可见',
  );
  await shot('05-reentered-no-repeat');

  // 5. A non-413 (401) failure after read_image must not auto-create a branch.
  const authId = await createSession('401 不自动禁用读图');
  const authSession = (await snapshot()).sessions.find((session) => session.id === authId);
  assert.ok(authSession?.workspace, '新会话缺少工作区');
  writeFileSync(join(authSession.workspace, PNG_NAME), PNG);
  const sessionsBeforeAuth = (await snapshot()).sessions.length;
  await composer().fill(AUTH_PROMPT);
  await composer().press('Enter');
  const authFailed = await eventually(
    async () => {
      const current = await view(authId);
      return current.session.status === 'failed' ? current : null;
    },
    '401 后会话未进入 failed 状态',
    60_000,
  );
  assert.equal(authFailed.messages.at(-1)?.error, true);
  assert.equal(authFailed.messages.at(-1)?.text?.includes('401'), true);
  await page.waitForTimeout(2_000);
  assert.equal(saw401, 1);
  assert.equal(
    server.requests.filter((record) => hasPrompt(record.body, AUTH_PROMPT)).length,
    2,
    '401 应经历 read_image 调用与一次失败请求',
  );
  assert.equal((await snapshot()).sessions.length, sessionsBeforeAuth, '401 不应自动创建禁用读图分支');
  assert.equal(
    await chat().getByRole('button', { name: '禁用读图工具并重试', exact: true }).count(),
    0,
    '401 不应显示仅适用于 413 的禁用读图工具重试按钮',
  );
  check('401 带 read_image 图片失败不会自动创建禁用读图分支，也不显示禁用读图工具重试按钮');
  await shot('06-401-no-auto-branch');

  assert.equal(server.requests.length, 5, '模型请求总数应为 3 次 413 流程 + 2 次 401');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS read_image 413 manually confirmed disabled-tool retry');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  if (page) {
    try {
      if (sourceId) {
        const sourceView = await view(sourceId);
        proof.errorText ??= sourceView.messages.at(-1)?.text;
        console.error('413 message.text:', JSON.stringify(proof.errorText));
      }
    } catch {}
    await shot('failure').catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  proof.saw413 = saw413;
  proof.saw401 = saw401;
  proof.requestCount = server.requests.length;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
