// Isolated desktop acceptance for exporting a session as Markdown.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'session-export');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };

const question = 'SESSION-EXPORT-QUESTION 请总结这一轮。';
const reply = 'SESSION-EXPORT-ANSWER 已完成总结。';
const mixedQuestion = 'SESSION-EXPORT-MIXED 请查看这张图。';
const fenceQuestion = 'SESSION-EXPORT-FENCE-ASK 请生成一段未闭合的 Python 代码。';
const fenceReply = 'SESSION-EXPORT-FENCE-ANSWER 代码示例：\n```python\nprint("FENCE-TEST")';
const fenceFollowUp = 'SESSION-EXPORT-FENCE-NEXT 围栏之后的新用户段。';
const fenceFollowUpReply = 'SESSION-EXPORT-FENCE-NEXT-ANSWER 后续用户段已收到。';
const fenceAttachmentQuestion = 'SESSION-EXPORT-FENCE-USER 带附件的未闭合围栏。\n```python\nprint("USER-FENCE")';
const fenceAttachmentName = 'export-fence.txt';
const fenceAttachmentBody = 'FENCE-ATTACHMENT-SECRET-BODY';
const photoName = 'export-photo.png';
// A valid 1x1 PNG. The exported Markdown must name it without exposing this payload.
const photoBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
const endpoint = await fixture((body) => {
  const user = lastUser(body);
  if (user.includes('SESSION-EXPORT-FENCE-USER')) return '收到';
  if (user.includes('SESSION-EXPORT-FENCE-NEXT')) return fenceFollowUpReply;
  if (user.includes('SESSION-EXPORT-FENCE-ASK')) return fenceReply;
  if (user.includes('SESSION-EXPORT-QUESTION')) return reply;
  return 'ok';
});
const client = await isolatedApp(endpoint, executable);
let page, electron;

/** A small CommonMark fence scan: the exported Markdown must not end with an open fence. */
function balancedFenceLines(markdown) {
  let open;
  let fenceLines = 0;
  for (const line of markdown.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    if (!open) {
      if (match[1][0] === '`' && match[2].includes('`')) continue;
      open = { marker: match[1][0], length: match[1].length };
      fenceLines += 1;
    } else if (
      match[1][0] === open.marker &&
      match[1].length >= open.length &&
      match[2].trim() === ''
    ) {
      open = undefined;
      fenceLines += 1;
    }
  }
  assert.equal(open, undefined, '导出 Markdown 仍有未闭合的代码围栏');
  assert.equal(fenceLines % 2, 0, '导出 Markdown 的代码围栏应为偶数行');
  return fenceLines;
}

try {
  const instance = await client.launch();
  page = instance.page;
  electron = instance.app;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();

  const session = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find(
    (candidate) => candidate.kind === 'chat',
  );
  assert.ok(session);
  await page.evaluate(
    ({ id, text }) => window.friendPi.act({ type: 'send', id, text }),
    { id: session.id, text: question },
  );
  await endpoint.waitFor((body) => lastUser(body).includes('SESSION-EXPORT-QUESTION'), '导出测试消息未发出');
  await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    return view.session.status === 'idle' && view.messages.some((message) => message.text.includes(reply));
  }, '导出测试消息未完成');

  const target = join(out, 'exported-session.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, target);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.fill('/export');
  const option = page
    .getByRole('listbox', { name: '命令选择', exact: true })
    .getByRole('option', { name: '导出会话为 Markdown', exact: true });
  await option.waitFor();
  await option.click();
  await eventually(() => existsSync(target), 'Markdown 文件未写入');

  const exported = readFileSync(target, 'utf8');
  assert.ok(exported.includes(question), '导出缺少用户消息');
  assert.ok(exported.includes(reply), '导出缺少助手回复');
  assert.match(exported, /^# /, '导出缺少标题');
  assert.ok(exported.includes('## 用户'));
  assert.ok(exported.includes('## 助手'));
  proof.checks.push('/export 命令写入 Markdown 会话导出');

  const second = await page.evaluate((id) => window.friendPi.exportSession(id), session.id);
  assert.equal(second.path, target);
  assert.equal(second.canceled, undefined);
  proof.checks.push('exportSession 接口返回保存路径');
  await page.screenshot({ path: join(out, '01-exported-session.png'), animations: 'disabled' });
  proof.screenshots.push('01-exported-session.png');

  // A text-less user message with an image attachment must become a "## 用户" section
  // containing only the attachment list; the image payload must never be inlined.
  const photoPath = join(session.workspace, photoName);
  writeFileSync(photoPath, Buffer.from(photoBase64, 'base64'));
  await electron.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, photoPath);
  const picked = await page.evaluate(id => window.friendPi.pickFiles(id), session.id);
  assert.deepEqual(picked, [photoPath], '文件选择未返回 PNG 附件');
  await page.evaluate(
    ({ id, path }) => window.friendPi.act({ type: 'send', id, text: '', attachments: [path] }),
    { id: session.id, path: photoPath },
  );
  await endpoint.waitFor((body) => lastUser(body).includes(photoName), '图片附件消息未发出');
  const attachmentView = await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    const index = view.messages.findIndex(
      (message) =>
        message.role === 'user' &&
        message.text === '' &&
        message.materials?.some((material) => material.name === photoName),
    );
    return view.session.status === 'idle' &&
      index >= 0 &&
      view.messages.slice(index + 1).some((message) => message.role === 'assistant' && message.text === 'ok')
      ? view
      : undefined;
  }, '无文字图片消息未完成');
  const attachmentMessage = attachmentView.messages.find(
    (message) =>
      message.role === 'user' &&
      message.text === '' &&
      message.materials?.some((material) => material.name === photoName),
  );
  assert.ok(attachmentMessage, '会话未保留无文字图片消息');
  const attachmentPhoto = attachmentMessage.materials.find((material) => material.name === photoName);
  assert.ok(attachmentPhoto, '会话未保留图片附件名');
  assert.match(
    attachmentPhoto.image ?? '',
    /^data:image\/png;base64,/,
    '会话未保留图片附件快照: ' +
      JSON.stringify({
        text: attachmentMessage.text,
        materials: attachmentMessage.materials.map((material) => ({
          name: material.name,
          text: material.text?.length ?? null,
          image: material.image ? material.image.slice(0, 80) : (material.image ?? null),
        })),
      }),
  );
  proof.checks.push('文字为空的图片消息保存空 text、附件名与图片快照');

  const attachmentTarget = join(out, 'exported-session-attachments.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, attachmentTarget);
  const attachmentExport = await page.evaluate((id) => window.friendPi.exportSession(id), session.id);
  assert.equal(attachmentExport.path, attachmentTarget);
  await eventually(() => existsSync(attachmentTarget), '附件 Markdown 文件未写入');

  const withAttachments = readFileSync(attachmentTarget, 'utf8');
  assert.ok(
    withAttachments.includes(`## 用户\n\n附件：\n- \`${photoName}\`（图片）`),
    '导出缺少无文字图片消息的附件清单',
  );
  assert.ok(withAttachments.includes(`## 用户\n\n${question}`), '添加附件后原文字用户段丢失');
  assert.ok(withAttachments.includes(reply), '添加附件后原助手回复丢失');
  assert.equal(withAttachments.match(/^## 用户$/gm)?.length, 2, '无文字图片消息应生成独立的用户段');
  assert.ok(!withAttachments.includes('data:image'), '导出不应包含图片 data URL');
  assert.ok(!withAttachments.includes(photoBase64), '导出不应包含图片 base64 内容');
  proof.checks.push('无文字图片消息导出为「## 用户」附件清单，图片 payload 未内联');
  proof.checks.push('添加附件后原 text-only 用户段仍在');
  await page.screenshot({ path: join(out, '02-exported-attachments.png'), animations: 'disabled' });
  proof.screenshots.push('02-exported-attachments.png');

  await page.evaluate(
    ({ id, text, path }) => window.friendPi.act({ type: 'send', id, text, attachments: [path] }),
    { id: session.id, text: mixedQuestion, path: photoPath },
  );
  await endpoint.waitFor((body) => lastUser(body).includes('SESSION-EXPORT-MIXED'), '文字加附件消息未发出');
  await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    const index = view.messages.findIndex(
      (message) =>
        message.role === 'user' &&
        message.text === mixedQuestion &&
        message.materials?.some((material) => material.name === photoName),
    );
    return view.session.status === 'idle' &&
      index >= 0 &&
      view.messages.slice(index + 1).some((message) => message.role === 'assistant' && message.text === 'ok');
  }, '文字加附件消息未完成');

  const mixedTarget = join(out, 'exported-session-mixed.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, mixedTarget);
  const mixedExport = await page.evaluate((id) => window.friendPi.exportSession(id), session.id);
  assert.equal(mixedExport.path, mixedTarget);
  const withMixed = readFileSync(mixedTarget, 'utf8');
  assert.ok(
    withMixed.includes(`## 用户\n\n${mixedQuestion}\n\n附件：\n- \`${photoName}\`（图片）`),
    '同一消息的文字应位于附件清单之前',
  );
  assert.ok(!withMixed.includes('data:image'), '文字加附件导出不应包含图片 data URL');
  proof.checks.push('同一消息的文字在前、附件清单在后');

  // Relaunch against the same isolated profile and verify the persisted conversation
  // still exports the text-only and attachment pieces.
  await client.closeWindow();
  const relaunched = await client.launch();
  page = relaunched.page;
  electron = relaunched.app;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  const restoredTarget = join(out, 'exported-session-restarted.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, restoredTarget);
  const restoredExport = await page.evaluate((id) => window.friendPi.exportSession(id), session.id);
  assert.equal(restoredExport.path, restoredTarget);
  await eventually(() => existsSync(restoredTarget), '重启后 Markdown 文件未写入');

  const afterRestart = readFileSync(restoredTarget, 'utf8');
  assert.ok(afterRestart.includes(`## 用户\n\n${question}`), '重启后原文字用户段丢失');
  assert.ok(afterRestart.includes(reply), '重启后原助手回复丢失');
  assert.ok(
    afterRestart.includes(`## 用户\n\n附件：\n- \`${photoName}\`（图片）`),
    '重启后附件清单丢失',
  );
  assert.ok(
    afterRestart.includes(`## 用户\n\n${mixedQuestion}\n\n附件：\n- \`${photoName}\`（图片）`),
    '重启后文字加附件段丢失',
  );
  assert.ok(!afterRestart.includes('data:image'), '重启后导出不应包含图片 data URL');
  assert.ok(!afterRestart.includes(photoBase64), '重启后导出不应包含图片 base64 内容');
  assert.equal(afterRestart.match(/^## 用户$/gm)?.length, 3, '重启后应保留全部三个用户段');
  const withoutExportedAt = (markdown) =>
    markdown.replace(/^> 导出自 Friend · .*$/m, '> 导出自 Friend · <导出时间>');
  assert.equal(
    withoutExportedAt(afterRestart),
    withoutExportedAt(withMixed),
    '重启前后导出的会话内容应一致（仅导出时间不同）',
  );
  proof.checks.push('重启应用后导出仍保留文字用户段与图片附件清单');
  await page.screenshot({ path: join(out, '03-exported-restarted.png'), animations: 'disabled' });
  proof.screenshots.push('03-exported-restarted.png');

  // 0.50.0: an unclosed assistant fence must be closed before the next user section.
  const fenceInput = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await fenceInput.fill(fenceQuestion);
  await fenceInput.press('Enter');
  await endpoint.waitFor(
    (body) => lastUser(body).includes('SESSION-EXPORT-FENCE-ASK'),
    '未闭合代码围栏提问未发出',
  );
  const fenceView = await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    return view.session.status === 'idle' &&
      view.messages.some(
        (message) => message.role === 'assistant' && message.text.includes('FENCE-TEST'),
      )
      ? view
      : undefined;
  }, '未闭合代码围栏回复未完成');
  const unclosedReply = fenceView.messages.find(
    (message) => message.role === 'assistant' && message.text.includes('FENCE-TEST'),
  );
  assert.ok(unclosedReply, '会话未保留未闭合围栏的助手回复');
  assert.ok(
    unclosedReply.text.trimEnd().endsWith('print("FENCE-TEST")'),
    'fixture 助手回复应为未闭合代码围栏',
  );

  await fenceInput.fill(fenceFollowUp);
  await fenceInput.press('Enter');
  await endpoint.waitFor(
    (body) => lastUser(body).includes('SESSION-EXPORT-FENCE-NEXT'),
    '围栏后续用户问题未发出',
  );
  await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    const index = view.messages.findIndex(
      (message) => message.role === 'user' && message.text === fenceFollowUp,
    );
    return view.session.status === 'idle' &&
      index >= 0 &&
      view.messages
        .slice(index + 1)
        .some((message) => message.role === 'assistant' && message.text === fenceFollowUpReply);
  }, '围栏后续用户问题未完成');

  const fenceTarget = join(out, 'exported-session-fence.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, fenceTarget);
  const fenceExport = await page.evaluate((id) => window.friendPi.exportSession(id), session.id);
  assert.equal(fenceExport.path, fenceTarget);
  await eventually(() => existsSync(fenceTarget), '围栏 Markdown 文件未写入');

  const withFence = readFileSync(fenceTarget, 'utf8');
  assert.ok(
    withFence.includes(`${fenceReply}\n\`\`\`\n\n---\n\n## 用户\n\n${fenceFollowUp}`),
    '助手未闭合的代码围栏应在后续用户段之前闭合',
  );
  assert.equal(withFence.match(/^## 用户$/gm)?.length, 5, '围栏导出应保留五个用户段');
  assert.ok(
    withFence.includes(`## 用户\n\n${question}`) && withFence.includes(reply),
    '围栏导出丢失原有问答',
  );
  assert.ok(
    withFence.includes(`## 用户\n\n附件：\n- \`${photoName}\`（图片）`) &&
      withFence.includes(mixedQuestion),
    '围栏导出丢失原有图片附件段',
  );
  assert.equal(balancedFenceLines(withFence), 2, '助手围栏导出应只有一对闭合代码围栏');
  proof.checks.push('助手未闭合代码围栏在后续用户段前闭合，导出的代码围栏成对');
  proof.checks.push('围栏补齐后原有问答与图片附件段仍可见，用户段顺序与计数保留');
  await page.screenshot({ path: join(out, '04-exported-fence.png'), animations: 'disabled' });
  proof.screenshots.push('04-exported-fence.png');

  // A user message with both a fence and an attachment keeps the list outside the code block.
  const fenceAttachmentPath = join(session.workspace, fenceAttachmentName);
  writeFileSync(fenceAttachmentPath, `${fenceAttachmentBody}\n`);
  await electron.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, fenceAttachmentPath);
  const fenceAttachmentPicked = await page.evaluate(id => window.friendPi.pickFiles(id), session.id);
  assert.deepEqual(fenceAttachmentPicked, [fenceAttachmentPath], '文件选择未返回文本附件');
  await page.evaluate(
    ({ id, text, picked }) => window.friendPi.act({ type: 'send', id, text, attachments: picked }),
    { id: session.id, text: fenceAttachmentQuestion, picked: fenceAttachmentPicked },
  );
  await endpoint.waitFor(
    (body) => lastUser(body).includes('SESSION-EXPORT-FENCE-USER'),
    '带附件的未闭合围栏消息未发出',
  );
  await eventually(async () => {
    const view = await page.evaluate((id) => window.friendPi.view(id), session.id);
    const index = view.messages.findIndex(
      (message) =>
        message.role === 'user' &&
        message.text === fenceAttachmentQuestion &&
        message.materials?.some((material) => material.name === fenceAttachmentName),
    );
    return view.session.status === 'idle' &&
      index >= 0 &&
      view.messages
        .slice(index + 1)
        .some((message) => message.role === 'assistant' && message.text === '收到');
  }, '带附件的未闭合围栏消息未完成');

  const fenceAttachmentTarget = join(out, 'exported-session-fence-attachment.md');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, fenceAttachmentTarget);
  const fenceAttachmentExport = await page.evaluate(
    (id) => window.friendPi.exportSession(id),
    session.id,
  );
  assert.equal(fenceAttachmentExport.path, fenceAttachmentTarget);
  await eventually(() => existsSync(fenceAttachmentTarget), '围栏附件 Markdown 文件未写入');

  const withFenceAttachment = readFileSync(fenceAttachmentTarget, 'utf8');
  assert.ok(
    withFenceAttachment.includes(
      `## 用户\n\n${fenceAttachmentQuestion}\n\`\`\`\n\n附件：\n- \`${fenceAttachmentName}\`（文本）\n\n---\n\n## 助手\n\n收到`,
    ),
    '用户的未闭合代码围栏应在附件清单与后续助手段之前闭合',
  );
  assert.equal(
    withFenceAttachment.match(/^## 用户$/gm)?.length,
    6,
    '围栏附件导出应保留六个用户段',
  );
  assert.ok(!withFenceAttachment.includes(fenceAttachmentBody), '导出的文本附件清单不应内联正文');
  assert.equal(balancedFenceLines(withFenceAttachment), 4, '围栏附件导出应有两对闭合代码围栏');
  proof.checks.push('用户未闭合代码围栏在附件清单前闭合，附件清单与后续助手段可见');
  proof.checks.push('含围栏用户消息的文本附件正文未内联，导出代码围栏成对');
  await page.screenshot({ path: join(out, '05-exported-fence-attachment.png'), animations: 'disabled' });
  proof.screenshots.push('05-exported-fence-attachment.png');

  proof.passed = true;
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
  if (page) await page.screenshot({ path: join(out, 'failure.png'), animations: 'disabled' }).catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await endpoint.close();
}
