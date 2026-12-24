// Isolated Electron acceptance for the composer image media budget and the image-free retry branch.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, textOf } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'image-retry');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);

const FIRST_PROMPT = 'IMAGE-BUDGET-A 请确认已收到图片。';
const SECOND_PROMPT = 'IMAGE-RETRY-B 请去图后重试。';
const FIRST_ANSWER = '已确认收到 IMAGE-BUDGET-A 的图片。';
const SECOND_ANSWER = '已去掉图片并重试成功。';
const HISTORY_PROMPT = 'IMAGE-BUDGET-HISTORY 只发文字确认历史图片预算仍在。';
const HISTORY_ANSWER = '已收到纯文本后续。';
const OVER_PROMPT = 'IMAGE-BUDGET-OVER 超限预算提示。';
const OVER_ANSWER = '已收到超限图片提示确认。';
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

let sawImageFailure = 0;
let sawTextlessImageFailure = 0;
const server = await fixture((body) => {
  const prompt = promptStem(body);
  if (prompt === FIRST_PROMPT) return FIRST_ANSWER;
  if (prompt === HISTORY_PROMPT) return HISTORY_ANSWER;
  if (lastUser(body).startsWith(OVER_PROMPT) && imageParts(lastUserMessage(body)).length === 3)
    return requestImages(body) === 3
      ? '已收到第一批图片。'
      : requestImages(body) === 6
        ? '已收到第二批图片。'
        : OVER_ANSWER;
  if (prompt === SECOND_PROMPT) {
    // The initial request and Pi's automatic retries still carry this turn's image.
    if (imageParts(lastUserMessage(body)).length) {
      sawImageFailure++;
      return { httpError: 500, message: '模拟请求过大' };
    }
    return SECOND_ANSWER;
  }
  if (!prompt && imageParts(lastUserMessage(body)).length) {
    sawTextlessImageFailure++;
    return { httpError: 500, message: '模拟请求过大' };
  }
  return '未预期的验收输入';
});
const client = await isolatedApp(server, executable);
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const requestsFor = (prompt) => server.requests.filter((record) => promptStem(record.body) === prompt);
const failedMessage = () => chat().locator('.pi-message-assistant.is-error');
const retryBox = () => chat().locator('.pi-message-retry');
const retryButton = () => retryBox().getByRole('button', { name: '重试', exact: true });
const noImageRetryButton = () => retryBox().getByRole('button', { name: '去掉图片重试', exact: true });
const budget = () => chat().locator('.pi-image-budget');
const draftThumbs = () => chat().locator('.pi-draft-thumb img');
const budgetText = async () => (await budget().innerText()).replace(/\s+/g, ' ').trim();
const budgetVisible = async () => {
  const elements = budget();
  for (let index = 0; index < (await elements.count()); index++) {
    if (await elements.nth(index).isVisible()) return true;
  }
  return false;
};
const imagesIn = (messages) =>
  messages.flatMap((message) => message.materials ?? []).filter((material) => material.image);
const sendButton = () => chat().getByRole('button', { name: '发送', exact: true });
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function pasteImage(options = {}) {
  return composer().evaluate(async (field, options) => {
    const canvas = document.createElement('canvas');
    canvas.width = options.width ?? 260;
    canvas.height = options.height ?? 120;
    const drawing = canvas.getContext('2d');
    if (options.noise) {
      const pixels = drawing.createImageData(canvas.width, canvas.height);
      for (let offset = 0; offset < pixels.data.length; offset += 65_536) {
        crypto.getRandomValues(pixels.data.subarray(offset, Math.min(offset + 65_536, pixels.data.length)));
      }
      for (let offset = 3; offset < pixels.data.length; offset += 4) pixels.data[offset] = 255;
      drawing.putImageData(pixels, 0, 0);
    } else {
      drawing.fillStyle = '#d5eee9';
      drawing.fillRect(0, 0, canvas.width, canvas.height);
      drawing.fillStyle = '#174238';
      drawing.font = '20px sans-serif';
      drawing.fillText('图片预算 · 去图重试', 22, 64);
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], options.name ?? 'image.png', { type: 'image/png' }));
    field.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
    return blob.size;
  }, options);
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
async function assertBudgetHidden(label) {
  assert.equal(await budgetVisible(), false, '未超限时输入框不应常驻显示图片预算数字：' + label);
}

try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  const source = await eventually(
    async () => (await snapshot()).sessions.find((session) => session.kind === 'chat'),
    '未找到初始会话',
  );

  // 1. A single image sends normally; the input no longer shows a permanent image count under the budget.
  await pasteImage();
  await draftThumbs().first().waitFor();
  await composer().fill(FIRST_PROMPT);
  await composer().press('Enter');
  await chat().getByText(FIRST_ANSWER, { exact: true }).waitFor();
  await eventually(
    async () => (await view(source.id)).session.status === 'idle',
    '图片预算只提示不阻止发送，第一轮应正常完成',
  );
  await assertBudgetHidden('第一轮 1 张小图');
  const first = await view(source.id);
  const firstUser = first.messages.findLast((message) => message.role === 'user');
  assert.equal(firstUser?.text, FIRST_PROMPT);
  assert.equal(imagesIn(first.messages).length, 1, '第一轮 view.messages 应有一张图片快照');
  assert.equal(first.context?.images?.count, 1, '第一轮 view.context.images 应为当前上下文的 1 张图片');
  const firstImageBytes = first.context?.images?.bytes ?? 0;
  assert.ok(firstImageBytes > 0, '第一轮 view.context.images.bytes 应为正数');
  assert.equal(requestImages(server.requests.at(-1).body), 1, '第一轮请求应携带这一张图片');
  check(
    '第一轮图片发送成功，未超限时输入框不常驻显示图片预算数字，view.context.images 仍真实统计 1 张及字节数',
  );
  await shot('01-first-image-no-budget-label');
  await composer().fill(HISTORY_PROMPT);
  await composer().press('Enter');
  await chat().getByText(HISTORY_ANSWER, { exact: true }).waitFor();
  await eventually(async () => (await view(source.id)).session.status === 'idle', '纯文本后续未完成');
  const afterHistory = await view(source.id);
  assert.equal(afterHistory.context?.images?.count, 1, '纯文本后续后 view.context.images 仍应为 1 张');
  assert.equal(
    afterHistory.context?.images?.bytes,
    firstImageBytes,
    '纯文本后续不应改变当前上下文图片字节数',
  );
  await assertBudgetHidden('纯文本后续后 1 张小图');
  check('发送纯文本后续后，当前上下文图片统计仍为 1 张且字节数不变，输入框仍不常驻显示图片数字');
  await shot('01b-history-image-budget');

  // 2. The second image push fails with 500 after Pi's automatic retries, still showing both actions.
  await pasteImage();
  await draftThumbs().first().waitFor();
  await composer().fill(SECOND_PROMPT);
  await composer().press('Enter');
  await failedMessage().waitFor({ timeout: 60_000 });
  await eventually(
    async () => (await view(source.id)).session.status === 'failed',
    '图片请求失败后原会话未进入 failed 状态',
    60_000,
  );
  await retryBox().waitFor();
  assert.equal(requestsFor(SECOND_PROMPT).length, 3, '应先经历首次请求与两次自动重试');
  assert.match(await failedMessage().innerText(), /回复失败/);
  assert.equal(await retryBox().locator('button').count(), 2, '失败回复应同时显示重试与去掉图片重试');
  assert.equal(await retryButton().count(), 1);
  assert.equal(await noImageRetryButton().count(), 1);
  assert.equal(await chat().locator('.pi-message-retry').count(), 1, '只有失败回复显示重试按钮');
  await assertBudgetHidden('失败轮 2 张小图');
  const failedView = await view(source.id);
  const failedUser = failedView.messages.findLast((message) => message.role === 'user');
  assert.equal(failedUser?.text, SECOND_PROMPT);
  assert.equal(imagesIn(failedView.messages).length, 2, '失败轮后 view.messages 应有两张图片快照');
  assert.equal(
    failedView.context?.images?.count,
    2,
    '失败轮后 view.context.images 应为当前上下文的 2 张图片',
  );
  const failedImageBytes = failedView.context?.images?.bytes ?? 0;
  assert.ok(failedImageBytes > firstImageBytes, '失败轮后 view.context.images.bytes 应包含第二张图片');
  assert.equal(failedView.messages.at(-1)?.error, true, '最后一条 assistant 应为失败回复');
  const failedRequests = requestsFor(SECOND_PROMPT);
  assert.equal(requestImages(failedRequests[0].body), 2, '失败请求应携带两张图片');
  assert.equal(sawImageFailure, 3, 'fixture 应以非 413 的 500 拒绝三次图片请求');
  check('500 图片请求经两次自动重试失败后仍显示「重试」与「去掉图片重试」双按钮，未超限时不常驻显示图片数字');
  await shot('02-failed-two-buttons');

  // 3. "去掉图片重试" requires confirmation; cancel keeps the failed session, confirm forks and retries.
  const originalTitle = failedView.session.title;
  const sessionsBefore = (await snapshot()).sessions.length;
  const requestsBeforeRetry = server.requests.length;
  const beforeCancel = failedView;
  const cancelDialog = await confirmAction(() => noImageRetryButton().click(), 'cancel');
  proof.cancelDialog = cancelDialog;
  await page.waitForTimeout(800);
  const afterCancel = await view(source.id);
  assert.deepEqual(afterCancel.messages, beforeCancel.messages, '取消确认后原失败消息与图片不应变化');
  assert.deepEqual(
    afterCancel.context?.images,
    beforeCancel.context?.images,
    '取消确认后原会话图片应保持不变',
  );
  assert.equal(afterCancel.session.status, 'failed', '取消确认后原会话仍应为 failed');
  assert.equal(afterCancel.session.title, originalTitle);
  assert.equal((await snapshot()).sessions.length, sessionsBefore, '取消确认不应创建分支');
  assert.equal(server.requests.length, requestsBeforeRetry, '取消确认不应发出模型请求');
  assert.equal(
    await page.locator('.pi-session-row.is-active').getAttribute('data-session-id'),
    source.id,
    '取消确认后应停留在原会话',
  );
  await retryBox().waitFor();
  assert.equal(await retryBox().locator('button').count(), 2, '取消后仍显示重试与去掉图片重试');
  check('点击「去掉图片重试」后在确认对话框取消：原会话、失败回复与两张图片快照不变，未创建分支且未发出请求');
  await shot('03-cancel-confirm-keeps-original');

  const confirmDialog = await confirmAction(() => noImageRetryButton().click(), 'accept');
  proof.confirmDialog = confirmDialog;
  const busySeen = await page
    .waitForFunction(
      () => {
        const box = document.querySelector('.pi-message-retry');
        if (!box) return false;
        return [...box.querySelectorAll('button')].some(
          (button) => button.textContent === '正在去掉图片重试…' && button.disabled,
        );
      },
      null,
      { timeout: 15_000 },
    )
    .then(() => true)
    .catch(() => false);
  proof.busyStateSeen = busySeen;
  if (busySeen) await shot('03b-removing-images');
  const branch = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.id !== source.id && session.title.startsWith('去掉图片重试 · '),
      ),
    '确认「去掉图片重试」后未出现「去掉图片重试 ·」分支',
    45_000,
  );
  assert.equal(branch.title, '去掉图片重试 · ' + originalTitle);
  assert.equal(branch.parentId, source.id, '去图重试分支应挂载在原会话下');
  assert.equal(
    (await snapshot()).sessions.filter((session) => session.parentId === source.id).length,
    1,
    '只能创建一个去图重试分支',
  );
  assert.equal((await snapshot()).sessions.length, sessionsBefore + 1, '只能创建一个去图重试分支');
  await eventually(
    async () =>
      (await page.locator('.pi-session-row.is-active').getAttribute('data-session-id')) === branch.id,
    '确认去图重试后页面未自动切换到新分支',
  );
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === branch.id,
    '确认去图重试后主聊天区未显示新分支',
  );
  await eventually(
    () => server.requests.length > requestsBeforeRetry,
    '确认「去掉图片重试」后未发出新的模型请求',
    30_000,
  );
  const retried = server.requests[requestsBeforeRetry];
  assert.equal(lastUser(retried.body), SECOND_PROMPT);
  const retriedUser = lastUserMessage(retried.body);
  assert.equal(textOf(retriedUser), SECOND_PROMPT, '最新一条 user 应保留原文');
  assert.deepEqual(imageParts(retriedUser), [], '最新一条 user 不应再带 image_url');
  if (Array.isArray(retriedUser.content))
    assert.ok(
      retriedUser.content.every((part) => part.type === 'text'),
      '最新一条 user 的 content 应为纯文本',
    );
  assert.equal(requestImages(retried.body), 1, '整请求应只继承第一轮的一张 image_url');
  assert.equal(retried.body.messages.filter((message) => message.role === 'user').length, 3);

  await eventually(
    async () => {
      const result = await view(branch.id);
      return (
        result.session.status === 'idle' &&
        result.messages.some((message) => message.role === 'assistant' && message.text === SECOND_ANSWER)
      );
    },
    '去掉图片重试分支未成功返回',
    60_000,
  );
  await chat().getByText(SECOND_ANSWER, { exact: true }).waitFor();
  const after = await view(branch.id);
  const afterUser = after.messages.findLast((message) => message.role === 'user');
  assert.equal(afterUser?.text, SECOND_PROMPT, '新分支最后一条 user 应保留原文');
  assert.ok(!afterUser?.materials?.some((material) => material.image), '新分支最后一条 user 不应有图片');
  assert.equal(imagesIn(after.messages).length, 1, '新分支应继承第一轮的一张图片快照');
  assert.equal(after.context?.images?.count, 1, '去图重试分支 view.context.images 应为继承的 1 张图片');
  assert.equal(
    after.context?.images?.bytes,
    firstImageBytes,
    '去图重试分支当前上下文图片字节数应与第一轮一致',
  );
  assert.equal(after.messages.find((message) => message.role === 'user')?.text, FIRST_PROMPT);
  assert.equal(after.session.title, '去掉图片重试 · ' + originalTitle);
  assert.equal(after.session.parentId, source.id);
  assert.equal(
    after.messages.some((message) => message.error),
    false,
    '成功的去图分支不应保留失败消息',
  );
  assert.equal(after.messages.at(-1)?.text, SECOND_ANSWER);
  assert.equal(await chat().locator('.pi-message-assistant.is-error').count(), 0);
  assert.equal(await chat().locator('.pi-message-retry').count(), 0);
  await assertBudgetHidden('去图重试分支继承 1 张小图');
  check(
    '确认去图重试后自动切到「去掉图片重试 · 原标题」分支：最新 user 纯文本、无 image_url，整请求 2→1 张，继承的上下文字节数保持且未超限时不常驻显示图片数字',
  );

  const original = await view(source.id);
  assert.equal(original.session.status, 'failed', '原失败分支应保留');
  assert.equal(original.session.title, originalTitle);
  assert.equal(imagesIn(original.messages).length, 2, '原分支应保留两张图片快照');
  assert.equal(original.context?.images?.count, 2, '原失败分支 view.context.images 应保留两张图片');
  assert.equal(original.context?.images?.bytes, failedImageBytes, '原失败分支图片字节数应保持不变');
  assert.equal(original.messages.at(-1)?.error, true, '原分支仍保留失败回复');
  check('原失败分支与两张图片快照保持不变，去图重试只写入新分支');
  await shot('04-image-retry-success');

  // 4. A pure-image message has nothing left after stripping, so no image-free retry is offered.
  const negativeId = await createSession('纯图片消息');
  await pasteImage();
  await draftThumbs().first().waitFor();
  await eventually(() => sendButton().isEnabled(), '纯图片消息的发送按钮应可点击');
  await composer().press('Enter');
  await failedMessage().waitFor({ timeout: 60_000 });
  await eventually(
    async () => (await view(negativeId)).session.status === 'failed',
    '纯图片消息失败后未进入 failed 状态',
    60_000,
  );
  await retryBox().waitFor();
  assert.equal(await retryButton().count(), 1, '纯图片消息失败后仍保留普通「重试」');
  assert.equal(await noImageRetryButton().count(), 0, '纯图片消息不应显示「去掉图片重试」');
  assert.equal(await retryBox().locator('button').count(), 1);
  const textlessRequests = server.requests.filter((record) => promptStem(record.body) === '');
  assert.equal(textlessRequests.length, 3, '纯图片请求应经历首次请求与两次自动重试');
  assert.ok(
    textlessRequests.every((record) => imageParts(lastUserMessage(record.body)).length === 1),
    '纯图片请求应携带那一张图片',
  );
  assert.equal(sawTextlessImageFailure, 3);
  const negativeView = await view(negativeId);
  const negativeUser = negativeView.messages.findLast((message) => message.role === 'user');
  assert.equal((negativeUser?.text ?? '').trim(), '', '纯图片消息应没有文字');
  assert.ok(
    negativeUser?.materials?.some((material) => material.image),
    '纯图片消息应有图片快照',
  );
  assert.equal(imagesIn(negativeView.messages).length, 1);
  assert.equal(negativeView.context?.images?.count, 1, '纯图片失败分支 view.context.images 应为 1 张图片');
  await assertBudgetHidden('纯图片失败分支 1 张小图');
  await shot('05-pure-image-no-strip-retry');
  const sessionsBeforeRejectedRetry = (await snapshot()).sessions.length;
  await assert.rejects(
    act({ type: 'retryWithoutImages', id: negativeId, messageId: negativeUser.id }),
    /去掉图片后没有可发送的文字内容/,
  );
  assert.equal((await snapshot()).sessions.length, sessionsBeforeRejectedRetry, 'host 拒绝不应创建分支');
  assert.equal((await view(negativeId)).session.status, 'failed');
  check('纯图片消息失败后只有「重试」没有「去掉图片重试」，host 也拒绝 retryWithoutImages 且不创建分支');

  // 5. Over-budget images show the warning again, and the warning/real budget survives an app restart.
  const overId = await createSession('图片超限预算');
  // The attachment cap is per submission. The 16 MiB context warning spans turns after native compression.
  const sizes = [];
  for (let n = 1; n <= 9; n++) {
    if (n === 4 || n === 7) {
      await composer().fill(OVER_PROMPT);
      await composer().press('Enter');
      await chat()
        .getByText(n === 4 ? '已收到第一批图片。' : '已收到第二批图片。', { exact: true })
        .waitFor({ timeout: 60_000 });
      await eventually(async () => (await view(overId)).session.status === 'idle', '第一批图片尚未处理完成');
      if (n === 4) await assertBudgetHidden('第一批三张图片');
    }
    const count = ((n - 1) % 3) + 1;
    sizes.push(await pasteImage({ noise: true, width: 1360, height: 1200, name: 'large-' + n + '.png' }));
    await eventually(async () => (await draftThumbs().count()) === count, '大图未进入草稿 ' + n);
  }
  assert.ok(sizes.every((n) => n > 0 && n < 10 * 1024 * 1024));
  assert.ok(sizes.reduce((n, next) => n + next, 0) > 16 * 1024 * 1024);
  await composer().fill(OVER_PROMPT);
  await composer().press('Enter');
  await chat().getByText(OVER_ANSWER, { exact: true }).waitFor({ timeout: 60_000 });
  await eventually(async () => (await view(overId)).session.status === 'idle', '超限图片消息未完成', 60_000);
  proof.large = { sizes, images: (await view(overId)).context?.images };
  await budget().waitFor();
  assert.equal(await budget().getAttribute('data-image-budget'), 'over');
  assert.equal(await budget().getAttribute('role'), 'alert');
  const overBudgetText = await budgetText();
  assert.match(overBudgetText, /图片媒体预算/);
  assert.match(overBudgetText, /当前上下文图片 9 张 · 约 [\d.]+ \/ 16\.0 MiB（含工具图片）/);
  assert.match(overBudgetText, /当前上下文图片已超限/);
  const overView = await view(overId);
  assert.equal(overView.context?.images?.count, 9, '超限会话 view.context.images 应为 9 张');
  const overBytes = overView.context?.images?.bytes ?? 0;
  assert.ok(overBytes > 16 * 1024 * 1024, '超限会话 view.context.images.bytes 应真实超过 16 MiB');
  assert.equal(requestImages(server.requests.at(-1).body), 9, '超限请求应携带九张图片');
  check(
    '九张合计超过 16 MiB 的图片发送后输入框重新显示图片媒体预算超限警告（alert/over），view.context.images 真实统计 9 张且字节数超过 16 MiB',
  );
  await shot('06-over-budget');

  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  await activate(source.id);
  const restartedSource = await view(source.id);
  assert.equal(restartedSource.session.status, 'failed', '重启后原失败会话应保留');
  assert.equal(restartedSource.imageUsage?.count, 2, '重启后原会话 imageUsage 仍应为 2 张');
  assert.equal(restartedSource.imageUsage?.bytes, failedImageBytes, '重启后原会话图片字节数应保持不变');
  assert.equal(imagesIn(restartedSource.messages).length, 2, '重启后原会话两张图片快照应保留');
  await assertBudgetHidden('重启后原会话 2 张小图');
  await activate(overId);
  const restartedOver = await view(overId);
  assert.equal(restartedOver.session.status, 'idle', '重启后超限会话应保持完成状态');
  assert.equal(restartedOver.imageUsage?.count, 9, '重启后超限会话 imageUsage 仍应为 9 张');
  assert.equal(restartedOver.imageUsage?.bytes, overBytes, '重启后超限会话图片字节数应保持不变');
  await budget().waitFor();
  assert.equal(await budget().getAttribute('data-image-budget'), 'over');
  assert.equal(await budget().getAttribute('role'), 'alert');
  assert.match(await budgetText(), /当前上下文图片 9 张 · 约 [\d.]+ \/ 16\.0 MiB（含工具图片）/);
  assert.match(await budgetText(), /当前上下文图片已超限/);
  check(
    '重启后原会话与超限会话的 imageUsage 真实统计保持不变；未超限不显示图片数字，超限仍显示 9 张与超预算警告',
  );
  await shot('07-restart-budget-persistence');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS image media budget warning and confirmed 去掉图片重试 branch');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  if (page) await shot('failure').catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  proof.sawImageFailure = sawImageFailure;
  proof.sawTextlessImageFailure = sawTextlessImageFailure;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
