// Isolated desktop acceptance for attaching Office text documents (DOCX, XLSX, PPTX).
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, isolatedApp, repo, userTexts } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'office-attachment');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [] };

const reply = '已收到并读取这四份 Office 附件。';
const attachmentNames = [
  'office-sample.docx',
  'office-sample.xlsx',
  'office-sample.pptx',
  'office-shared-strings.xlsx',
];
// Each marker comes from a different fixture (including sharedStrings and speaker notes).
const requestMarkers = ['Friend 办公文档', '设计', '季度回顾', '演讲者备注', '共享字符串甲'];

const endpoint = await fixture(() => reply);
const client = await isolatedApp(endpoint, executable);
let page, electron;
try {
  const launched = await client.launch();
  page = launched.page;
  electron = launched.app;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  const initial = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find(
    (session) => session.kind === 'chat',
  );
  assert.ok(initial, '缺少可用于新建会话的初始工作区');

  for (const name of attachmentNames) {
    copyFileSync(
      fileURLToPath(new URL('./fixtures/' + name, import.meta.url)),
      join(initial.workspace, name),
    );
  }

  const created = await page.evaluate(
    (workspace) => window.friendPi.act({ type: 'new', workspace, title: 'Office 附件验收' }),
    initial.workspace,
  );
  assert.ok(created?.id, '未能新建 Office 附件会话');
  const paths = attachmentNames.map((name) => join(initial.workspace, name));
  await electron.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths });
  }, paths);
  const picked = await page.evaluate(id => window.friendPi.pickFiles(id), created.id);
  assert.deepEqual(picked, paths, '文件选择未返回 Office 附件');
  await page.evaluate(
    ({ id, paths }) =>
      window.friendPi.act({
        type: 'send',
        id,
        text: '请读取这四份 Office 附件，并复述各文档中的关键内容。',
        attachments: paths,
      }),
    { id: created.id, paths },
  );

  const request = await endpoint.waitFor(
    (body) => {
      const sent = JSON.stringify(body);
      return requestMarkers.every((marker) => sent.includes(marker));
    },
    'Office 附件文本没有同时进入模型请求（Word/Excel/PowerPoint/共享字符串）',
  );
  const sent = JSON.stringify(request.body);
  const bodyText = userTexts(request.body).join('\n');
  for (const marker of requestMarkers) assert.ok(sent.includes(marker), `模型请求缺少 ${marker}`);
  for (const name of attachmentNames) assert.ok(bodyText.includes(name), `模型请求缺少附件名 ${name}`);
  assert.ok(!sent.includes('word/document.xml'), '模型请求不得包含 Office ZIP 内部路径');
  assert.ok(
    !sent.includes('PK\u0003\u0004') && !sent.includes('PK\\u0003\\u0004'),
    '模型请求不应包含 ZIP 二进制头',
  );
  assert.ok(!sent.includes('UEsDB'), '模型请求不应包含 Office ZIP 的 base64 内容');
  proof.checks.push('四种 Office 文本同时进入模型请求，未夹带 ZIP 二进制或内部 XML 路径');

  const view = await eventually(async () => {
    const current = await page.evaluate((id) => window.friendPi.view(id), created.id);
    return current.session.status === 'idle' &&
      current.messages.some((message) => message.role === 'assistant' && message.text.includes(reply))
      ? current
      : undefined;
  }, 'Office 附件会话未完成');
  const user = view.messages.find(
    (message) => message.role === 'user' && Array.isArray(message.materials) && message.materials.length,
  );
  assert.ok(user, '会话未保留带 Office 附件的用户消息');
  assert.equal(user.materials.length, 4, '会话未保留四份附件快照');
  assert.deepEqual(
    user.materials.map((material) => material.name).sort(),
    [...attachmentNames].sort(),
    '会话未保留全部 Office 附件名',
  );
  // The view's message materials expose only name/text (and image for pictures), as typed in
  // src/pi/shared.ts. ComposerMaterial.summary is covered by pi-office-material.test.ts.
  const material = (name) => user.materials.find((item) => item.name === name);

  const docx = material('office-sample.docx');
  assert.ok(docx, 'view 缺少 office-sample.docx 附件');
  assert.ok(docx.text.includes('Friend 办公文档'), 'Word 快照缺少正文');
  assert.ok(docx.text.includes('交接\t小周'), 'Word 快照缺少表格结构');

  const xlsx = material('office-sample.xlsx');
  assert.ok(xlsx, 'view 缺少 office-sample.xlsx 附件');
  assert.ok(xlsx.text.includes('工作表') && xlsx.text.includes('概览'), 'Excel 快照缺少工作表名称');
  assert.ok(xlsx.text.includes('设计\t1200'), 'Excel 快照缺少单元格文本');

  const pptx = material('office-sample.pptx');
  assert.ok(pptx, 'view 缺少 office-sample.pptx 附件');
  assert.ok(
    pptx.text.includes('第一页正文') && pptx.text.includes('演讲者备注'),
    'PowerPoint 快照缺少正文或备注',
  );

  const shared = material('office-shared-strings.xlsx');
  assert.ok(shared, 'view 缺少 office-shared-strings.xlsx 附件');
  assert.ok(shared.text.includes('共享字符串甲'), '共享字符串快照缺少文本');
  proof.checks.push('完成后的 view 保留四份附件名及提取出的 Word/Excel/PowerPoint/共享字符串文本');

  const row = page.locator(`[data-session-id="${created.id}"]`);
  await row.waitFor();
  const named = row.getByRole('button', { name: 'Office 附件验收', exact: false }).first();
  if (await named.count()) await named.click();
  else await row.locator('button').first().click();
  await page.locator(`[data-session-id="${created.id}"] button[aria-current="true"]`).waitFor();
  await page.getByText(reply, { exact: true }).first().waitFor();
  await page.screenshot({ path: join(out, '01-office-attachment.png'), animations: 'disabled' });
  proof.checks.push('已保存完成态截图 01-office-attachment.png');

  assert.deepEqual(endpoint.errors, [], '确定性模型 fixture 出现错误');
  assert.equal(proof.errors.length, 0, '页面出现错误: ' + proof.errors.join('; '));
  proof.passed = true;
  console.log('PASS Office desktop attachments: DOCX/XLSX/PPTX/sharedStrings reached request and view');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
  if (page) {
    await page
      .screenshot({ path: join(out, 'failure.png'), animations: 'disabled' })
      .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await endpoint.close();
}
