// Isolated desktop acceptance for attaching a two-page Chinese PDF.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'pdf-attachment');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [] };

const endpoint = await fixture(() => '已收到并读取这份 PDF。');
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

  const fixture = fileURLToPath(new URL('./fixtures/pdf-two-page.pdf', import.meta.url));
  copyFileSync(fixture, join(initial.workspace, 'pdf-two-page.pdf'));

  const created = await page.evaluate(
    (workspace) => window.friendPi.act({ type: 'new', workspace, title: 'PDF 附件验收' }),
    initial.workspace,
  );
  assert.ok(created?.id, '未能新建 PDF 附件会话');
  const pdfPath = join(initial.workspace, 'pdf-two-page.pdf');
  await electron.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, pdfPath);
  const picked = await page.evaluate(id => window.friendPi.pickFiles(id), created.id);
  assert.deepEqual(picked, [pdfPath], '文件选择未返回 PDF 附件');
  await page.evaluate(
    ({ id, path }) =>
      window.friendPi.act({
        type: 'send',
        id,
        text: '请读取这份 PDF，并复述两页各自的中文内容。',
        attachments: [path],
      }),
    { id: created.id, path: pdfPath },
  );
  const request = await endpoint.waitFor(
    (body) => JSON.stringify(body).includes('中文内容测试'),
    'PDF 文本没有进入模型请求',
  );
  const sent = JSON.stringify(request.body);
  assert.ok(sent.includes('--- 第 1 页 ---'), '模型请求缺少第 1 页标记');
  assert.ok(sent.includes('--- 第 2 页 ---'), '模型请求缺少第 2 页标记');
  assert.ok(sent.includes('总结与结论'), '模型请求缺少第 2 页中文正文');
  assert.ok(!sent.includes('%PDF-'), '不应把 PDF 二进制原样发给模型');
  proof.checks.push('PDF 两页中文文本按页进入模型请求');

  const view = await eventually(async () => {
    const current = await page.evaluate((id) => window.friendPi.view(id), created.id);
    return current.session.status === 'idle' ? current : undefined;
  }, 'PDF 附件会话未完成');
  const text = JSON.stringify(view.messages);
  assert.ok(text.includes('pdf-two-page.pdf'), '会话未保留 PDF 附件名');
  assert.ok(text.includes('--- 第 1 页 ---'), '会话未保留第 1 页标记');
  assert.ok(text.includes('中文内容测试'), '会话未保留提取文本');
  proof.checks.push('PDF 文本快照保存在会话中');

  await page.screenshot({ path: join(out, '01-pdf-attachment.png'), animations: 'disabled' });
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
