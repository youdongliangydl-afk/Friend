// Isolated Electron acceptance for manual confirmed retry of a 413 image request without images.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, textOf } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), '413-auto');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);

const PROMPT = '413-AUTO-A 请确认已收到图片。';
const ANSWER = '已手动确认去掉图片并重试成功。';
const FIVE_HUNDRED_PROMPT = '413-AUTO-B 仅模拟 500。';
const FIVE_HUNDRED_ANSWER = '500 不应自动去图。';
const IMAGE_413_MESSAGE = 'Request too large for gpt';
const imageParts = (message) =>
  typeof message?.content === 'string'
    ? []
    : (message?.content ?? []).filter((part) => part?.type === 'image_url');
const requestImages = (body) =>
  body.messages
    .filter((message) => message.role === 'user')
    .reduce((count, message) => count + imageParts(message).length, 0);
const lastUserMessage = (body) => body.messages.findLast((message) => message.role === 'user');
// The model receives authored text plus the persisted "[图片附件 …]" markers for image snapshots.
const promptStem = (body) => lastUser(body).replace(/(?:\n\n)?\[图片附件 [^\n]*\](?=\n\n\[图片附件 |$)/g, '');
const imagesIn = (messages) =>
  messages.flatMap((message) => message.materials ?? []).filter((material) => material.image);

let saw413 = 0;
let saw500 = 0;
const server = await fixture((body) => {
  const prompt = promptStem(body);
  const last = lastUserMessage(body);
  if (prompt === PROMPT) {
    if (imageParts(last).length) {
      saw413++;
      // OpenAI-compatible 413 response: no automatic Pi retry, the Wind UI must strip images.
      return { httpError: 413, message: IMAGE_413_MESSAGE };
    }
    return ANSWER;
  }
  if (prompt === FIVE_HUNDRED_PROMPT) {
    if (imageParts(last).length) {
      saw500++;
      return { httpError: 500, message: '模拟服务器错误' };
    }
    return FIVE_HUNDRED_ANSWER;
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
const requestsFor = (prompt) => server.requests.filter((record) => promptStem(record.body) === prompt);
const failedMessage = () => chat().locator('.pi-message-assistant.is-error');
const retryBox = () => chat().locator('.pi-message-retry');
const retryButton = () => retryBox().getByRole('button', { name: '重试', exact: true });
const noImageRetryButton = () => retryBox().getByRole('button', { name: '去掉图片重试', exact: true });
const draftThumbs = () => chat().locator('.pi-draft-thumb img');
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function pasteImage() {
  await composer().evaluate(async (field) => {
    const canvas = document.createElement('canvas');
    canvas.width = 260;
    canvas.height = 120;
    const drawing = canvas.getContext('2d');
    drawing.fillStyle = '#d5eee9';
    drawing.fillRect(0, 0, 260, 120);
    drawing.fillStyle = '#174238';
    drawing.font = '20px sans-serif';
    drawing.fillText('413 自动去图重试', 22, 64);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    field.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
}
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
  const sessionsBefore = (await snapshot()).sessions.length;

  // 1. A 413 image request must leave the original failed branch untouched until the user confirms a manual retry.
  await pasteImage();
  await draftThumbs().first().waitFor();
  await composer().fill(PROMPT);
  await composer().press('Enter');
  const failedView = await eventually(
    async () => {
      const current = await view(source.id);
      return current.session.status === 'failed' ? current : null;
    },
    '413 后原会话未进入 failed 状态（message.text 见 proof.errorText）',
    60_000,
  );
  const failedReply = failedView.messages.at(-1);
  proof.errorText = failedReply?.text;
  console.log('413 message.text:', JSON.stringify(failedReply?.text));
  assert.equal(failedReply?.role, 'assistant', '413 后应留下失败的 assistant 回复');
  assert.equal(failedReply?.error, true, '413 后原分支 assistant 回复应为 error');
  assert.match(failedReply?.text ?? '', /413\b/, '原分支应保留 413 错误文本');
  const originalTitle = failedView.session.title;
  assert.equal(failedView.messages.filter((message) => message.role === 'user').length, 1);
  assert.equal(imagesIn(failedView.messages).length, 1, '原分支应保留一张图片快照');
  assert.equal(failedView.context?.images?.count, 1, '原分支应保留 context.images=1');
  const firstImageBytes = failedView.context?.images?.bytes ?? 0;
  assert.ok(firstImageBytes > 0, '原分支 context.images.bytes 应为正数');
  await failedMessage().waitFor();
  await retryBox().waitFor();
  assert.equal(await retryButton().count(), 1, '413 失败后应显示普通「重试」');
  assert.equal(await noImageRetryButton().count(), 1, '413 失败后应显示手动「去掉图片重试」');
  await page.waitForTimeout(4_000);
  const afterAutoWait = await snapshot();
  assert.equal(afterAutoWait.sessions.length, sessionsBefore, '413 后不应自动创建去图分支');
  assert.equal(
    afterAutoWait.sessions.some((session) => session.title.startsWith('去掉图片重试 · ')),
    false,
    '413 后不应自动出现「去掉图片重试 ·」分支',
  );
  assert.equal(server.requests.length, 1, '413 后不应自动发出重试请求');
  assert.equal(requestsFor(PROMPT).length, 1, '应只发出一次携带图片的 413 请求');
  assert.equal(saw413, 1, '应只发出一次携带图片的 413 请求');
  assert.equal(await visibleDialog(), null, '413 后不应自动弹出确认对话框');
  assert.equal(
    await page
      .locator('.pi-session-notice')
      .filter({ hasText: /已去掉本轮图片重试|已禁用读图工具并重试/ })
      .count(),
    0,
    '413 后不应出现自动去图或自动禁用读图的成功提示',
  );
  const beforeCancel = await view(source.id);
  assert.equal(beforeCancel.session.status, 'failed');
  assert.equal(beforeCancel.messages.at(-1)?.error, true);
  check(
    '含图片的 413 主请求失败后不自动去图、不自动建分支、不自动重试，原会话保持 failed 并显示「重试」与「去掉图片重试」',
  );
  await shot('01-413-manual-buttons');

  // 2. Cancelling the confirmation keeps the original session, error text, and image untouched.
  const requestsBeforeConfirm = server.requests.length;
  const cancelDialog = await confirmAction(() => noImageRetryButton().click(), 'cancel');
  proof.cancelDialog = cancelDialog;
  await page.waitForTimeout(800);
  const afterCancel = await view(source.id);
  assert.deepEqual(afterCancel.messages, beforeCancel.messages, '取消确认后原会话消息不应变化');
  assert.deepEqual(
    afterCancel.context?.images,
    beforeCancel.context?.images,
    '取消确认后原会话图片应保持不变',
  );
  assert.equal(afterCancel.session.status, 'failed', '取消确认后原会话仍应为 failed');
  assert.equal(afterCancel.session.title, originalTitle);
  assert.equal(imagesIn(afterCancel.messages).length, 1);
  assert.equal((await snapshot()).sessions.length, sessionsBefore, '取消确认不应创建分支');
  assert.equal(server.requests.length, requestsBeforeConfirm, '取消确认不应发出模型请求');
  assert.equal(
    await page.locator('.pi-session-row.is-active').getAttribute('data-session-id'),
    source.id,
    '取消确认后应停留在原会话',
  );
  await failedMessage().waitFor();
  assert.equal(await retryButton().count(), 1);
  assert.equal(await noImageRetryButton().count(), 1);
  check('点击「去掉图片重试」后在确认对话框取消：原会话、失败回复与图片快照不变，未创建分支且未发出请求');
  await shot('02-confirm-cancelled');

  // 3. Confirming the same button creates the image-free retry branch and switches to it.
  const confirmDialog = await confirmAction(() => noImageRetryButton().click(), 'accept');
  proof.confirmDialog = confirmDialog;
  const branch = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.id !== source.id && session.title === '去掉图片重试 · ' + originalTitle,
      ),
    '确认「去掉图片重试」后未创建「去掉图片重试 · 原标题」分支',
    60_000,
  );
  assert.equal(branch.title, '去掉图片重试 · ' + originalTitle);
  assert.equal(branch.parentId, source.id, '去图重试分支应挂载在原会话下');
  const snapshotAfterBranch = await snapshot();
  assert.equal(snapshotAfterBranch.sessions.length, sessionsBefore + 1, '只应创建一个去图重试分支');
  assert.ok(snapshotAfterBranch.sessions.some((session) => session.id === source.id));
  assert.ok(snapshotAfterBranch.sessions.some((session) => session.id === branch.id));
  assert.equal(
    snapshotAfterBranch.sessions.filter((session) => session.parentId === source.id).length,
    1,
    '只应有一个去图重试分支',
  );
  await eventually(
    async () =>
      (await page.locator('.pi-session-row.is-active').getAttribute('data-session-id')) === branch.id,
    '确认去图重试后未切换到新分支',
  );
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === branch.id,
    '确认去图重试后主聊天区未显示新分支',
  );
  await eventually(
    async () => {
      const current = await view(branch.id);
      return (
        current.session.status === 'idle' &&
        current.messages.some((message) => message.role === 'assistant' && message.text === ANSWER)
      );
    },
    '确认去图分支未成功回答',
    60_000,
  );
  await chat().getByText(ANSWER, { exact: true }).waitFor();

  assert.equal(server.requests.length, requestsBeforeConfirm + 1, '确认后总请求次数应为 2');
  const promptRequests = requestsFor(PROMPT);
  assert.equal(promptRequests.length, 2);
  assert.equal(saw413, 1, '应只发出一次携带图片的 413 请求');
  const [rejected, retried] = promptRequests;
  assert.equal(requestImages(rejected.body), 1, '首次 413 请求应携带一张图片');
  assert.equal(requestImages(retried.body), 0, '确认去图重试请求不应带 image_url');
  assert.equal(lastUser(retried.body), PROMPT);
  const retriedUser = lastUserMessage(retried.body);
  assert.equal(textOf(retriedUser), PROMPT, '去图重试应保留用户原文');
  assert.deepEqual(imageParts(retriedUser), [], '去图重试最新 user 不应有 image_url');
  if (Array.isArray(retriedUser.content))
    assert.ok(
      retriedUser.content.every((part) => part.type === 'text'),
      '去图重试最新 user 的 content 应为纯文本',
    );
  assert.equal(
    retried.body.messages.filter((message) => message.role === 'user').length,
    1,
    '去图重试分支只应携带一条用户消息',
  );

  const after = await view(branch.id);
  const afterUsers = after.messages.filter((message) => message.role === 'user');
  assert.equal(afterUsers.length, 1, '新分支不应出现重复 user 消息');
  assert.equal(afterUsers[0].text, PROMPT);
  assert.ok(!afterUsers[0].materials?.some((material) => material.image), '新分支应无图片快照');
  assert.equal(imagesIn(after.messages).length, 0, '新分支整个 view 不应有图片');
  assert.equal(after.context?.images?.count ?? 0, 0, '新分支不应保留图片 context');
  assert.equal(after.context?.images?.bytes ?? 0, 0, '新分支图片 context 字节数应为 0');
  assert.equal(
    after.messages.some((message) => message.error),
    false,
    '成功去图分支不应保留失败回复',
  );
  assert.equal(after.messages.at(-1)?.role, 'assistant');
  assert.equal(after.messages.at(-1)?.text, ANSWER);
  assert.equal(after.session.title, '去掉图片重试 · ' + originalTitle);
  assert.equal(after.session.parentId, source.id);
  assert.equal(after.session.status, 'idle');
  assert.equal(await chat().locator('.pi-message-user').count(), 1, '页面不应出现重复 user 气泡');
  assert.equal(await chat().locator('.pi-message-assistant.is-error').count(), 0);
  assert.equal(await chat().locator('.pi-message-retry').count(), 0);
  check(
    '取消后再次点击「去掉图片重试」并确认才创建「去掉图片重试 · 原标题」并切换：新分支 text 纯文本、无 image_url、成功回答，总请求 2 次且无重复 user 气泡',
  );

  const original = await view(source.id);
  const originalReply = original.messages.at(-1);
  assert.equal(original.session.title, originalTitle);
  assert.equal(original.session.status, 'failed', '原分支应保留 failed 状态');
  assert.equal(originalReply?.role, 'assistant');
  assert.equal(originalReply?.error, true, '原分支 assistant 仍应为 error');
  assert.equal(originalReply?.text, proof.errorText, '原分支应保留 413 错误文本');
  assert.equal(imagesIn(original.messages).length, 1, '原分支应保留图片快照');
  assert.equal(original.context?.images?.count, 1, '原分支应保留 1 张 context 图片');
  assert.equal(original.context?.images?.bytes, firstImageBytes, '原分支图片字节数应保持不变');
  assert.equal(original.messages.filter((message) => message.role === 'user').length, 1);
  const snapshotAfterSuccess = await snapshot();
  assert.ok(snapshotAfterSuccess.sessions.some((session) => session.id === source.id));
  assert.ok(snapshotAfterSuccess.sessions.some((session) => session.id === branch.id));
  check('原分支仍存在：failed + error 回复 + 1 张图片快照，snapshot 同时含原分支与确认后的去图分支');
  await shot('03-manual-branch-success');

  // 4. Re-entering the original failed branch must not trigger another automatic fork.
  const beforeReentry = await snapshot();
  const requestsBeforeReentry = server.requests.length;
  await activate(source.id);
  await failedMessage().waitFor();
  await retryBox().waitFor();
  assert.equal(await noImageRetryButton().count(), 1, '原分支仍显示手动「去掉图片重试」按钮');
  await page.waitForTimeout(4_000);
  const afterReentry = await snapshot();
  assert.equal(
    afterReentry.sessions.length,
    beforeReentry.sessions.length,
    '再次进入原分支等待后不应自动再创建分支',
  );
  assert.equal(server.requests.length, requestsBeforeReentry, '再次进入原分支不应再发出模型请求');
  assert.equal(
    afterReentry.sessions.filter((session) => session.parentId === source.id).length,
    1,
    '再次进入原分支后仍只应有一个去图重试分支',
  );
  assert.ok(afterReentry.sessions.some((session) => session.id === source.id));
  const reentered = await view(source.id);
  assert.equal(reentered.session.status, 'failed');
  assert.equal(reentered.messages.at(-1)?.error, true);
  assert.equal(reentered.messages.at(-1)?.text, proof.errorText);
  assert.equal(imagesIn(reentered.messages).length, 1);
  assert.equal(await noImageRetryButton().count(), 1);
  check('再次进入原失败分支等待 4 秒不会重复自动创建去图分支（session 数不变），原分支 413 error 与图片保持');
  await shot('04-reentered-no-repeat');

  // 5. A 500 image failure must not auto-retry; the manual "去掉图片重试" action remains available.
  const fiveHundredId = await createSession('500 不自动去图');
  const sessionsBeforeFiveHundred = (await snapshot()).sessions.length;
  await pasteImage();
  await draftThumbs().first().waitFor();
  await composer().fill(FIVE_HUNDRED_PROMPT);
  await composer().press('Enter');
  await eventually(
    async () => (await view(fiveHundredId)).session.status === 'failed',
    '500 后会话未进入 failed 状态',
    60_000,
  );
  await failedMessage().waitFor();
  await retryBox().waitFor();
  assert.equal(requestsFor(FIVE_HUNDRED_PROMPT).length, 3, '500 应经历首次请求与两次自动重试');
  assert.equal(saw500, 3, 'fixture 应以 500 拒绝三次带图请求');
  assert.equal(await retryButton().count(), 1);
  assert.equal(await noImageRetryButton().count(), 1, '500 失败后仍应显示手动「去掉图片重试」');
  const fiveHundred = await view(fiveHundredId);
  proof.errorText500 = fiveHundred.messages.at(-1)?.text;
  assert.equal(fiveHundred.session.status, 'failed');
  assert.equal(fiveHundred.messages.at(-1)?.error, true);
  await page.waitForTimeout(2_000);
  assert.equal((await snapshot()).sessions.length, sessionsBeforeFiveHundred, '500 不应自动创建去图分支');
  assert.equal(requestsFor(FIVE_HUNDRED_PROMPT).length, 3, '500 不应发出去图重试请求');
  assert.equal(await noImageRetryButton().count(), 1);
  check('500 带图失败（首次 + 两次自动重试）不会自动创建分支，仍显示手动「重试」与「去掉图片重试」');
  await shot('05-500-no-auto-retry');

  assert.equal(server.requests.length, 5, '模型请求总数应为 2 次 413 流程 + 3 次 500');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS manual confirmed image-free retry after HTTP 413');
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
  proof.saw500 = saw500;
  proof.requestCount = server.requests.length;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
