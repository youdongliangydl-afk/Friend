// Isolated Electron acceptance for the workspace read_image model tool.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  repo,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'read-image');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);

// A real 200x100 PNG: dark border, orange square, blue circle and a baseline.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAAB+klEQVR42u3dPU4CURSGYTDugcSVUE/saeip3IArYAVswMqeht6wHNZhYWKHRvmZ85153spCzXXuk3NHQJwvhuVMunYPLoHAUkyP3x8d9weXQxc2rFcmlhyFAksCS2AJLAksgSWwBJYElsASWBJYmkW9bOZPPb2/5v7Mp83OxptYmtLE0oW9bD9+/oS37TNYug6mc5+ciAyscqTOfXkWL7Dqejr33SKEuXnPUHWf72xiTZRU0OFoYgWPk8qjC6zsnS5rC6z4Pa5pC6wOu1vQFlhN9rWaLbD67GgpW2C1mhN11gNWt7vmIqsCS2AZDDlrA6vns3WjrxAsgSWwnIMTXydYAsu4ylktWAJLYAks9bzBGnfNYAksgSWwJLAElsCSwBJYAksCa6QS37JxrDWDJbAElsBS29usEVcLlsAytHLWCZbAElhOw4mvEKyGtiqsDSyBZTDkrAqsVrbqrAesPntZSjlYTXa02uwEq8O+FrzbAyt+d2v+DgFW9h6XfTgNrOCdrvwgrX/de6v9vun7B9V/TsnEytv7iNftmFj3sHWV6ZX14lWwAg7HxD87A2ucw/FXZImYwPJgvZt3TWpinTY7104mlsASWBJYAkuT/a3wq2G9cgV7d9wfTCw5CgWWdO97rH8fwDKxJLAElno3XwxLV0EmlsDShPsEkVaLVEBYNkoAAAAASUVORK5CYII=';
const PNG = Buffer.from(PNG_BASE64, 'base64');
const PNG_NAME = 'read-image-fixture.png';
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');
const DATA_URL = 'data:image/png;base64,' + PNG_BASE64;

const PROMPT_A = 'READ-IMAGE-A 请读取工作区里的图片文件。';
const ANSWER_A = '已读取工作区图片 read-image-fixture.png。';
const PROMPT_B = 'READ-IMAGE-B 请确认这张图片仍在上下文中。';
const ANSWER_B = '已确认图片仍在上下文中。';

const imageParts = (body) =>
  body.messages.flatMap((message) =>
    typeof message.content === 'string' ? [] : (message.content ?? []),
  ).filter((part) => part?.type === 'image_url');
const lastUserMessage = (body) => body.messages.findLast((message) => message.role === 'user');
const lastUserText = (body) => textOf(lastUserMessage(body));

const server = await fixture((body, index) => {
  if (index === 0) return tool('read_image', { path: PNG_NAME }, 'call_read_image');
  if (index === 1) return ANSWER_A;
  if (index === 2) return ANSWER_B;
  return '未预期的验收输入';
});
const client = await isolatedApp(server, executable);
let page;
let sourceId;
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};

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

  await composer().fill(PROMPT_A);
  await composer().press('Enter');
  await chat().getByText(ANSWER_A, { exact: true }).waitFor();
  const finished = await eventually(
    async () => {
      const current = await view(source.id);
      return current.session.status === 'idle' ? current : null;
    },
    'read_image 会话未进入 idle',
    60_000,
  );

  assert.equal(server.requests.length, 2, '第一轮应为 read_image 工具调用 + 最终回答两个请求');
  const [callBody, resultBody] = server.requests.map((record) => record.body);
  assert.ok(toolNames(callBody).includes('read_image'), '图像模型请求 tools 缺少 read_image');
  assert.ok(toolNames(resultBody).includes('read_image'), '工具回传后的请求 tools 缺少 read_image');
  assert.match(lastUserText(callBody), new RegExp(PROMPT_A));

  const toolResult = resultBody.messages.filter((message) => message.role === 'tool').at(-1);
  assert.ok(toolResult, '请求 messages 缺少 role=tool 的结果');
  const toolResultText = typeof toolResult.content === 'string' ? toolResult.content : textOf(toolResult);
  assert.deepEqual(JSON.parse(toolResultText), {
    path: PNG_NAME,
    mimeType: 'image/png',
    size: PNG.length,
    sha256: PNG_SHA256,
  });
  const attached = imageParts(resultBody);
  assert.equal(attached.length, 1, '工具结果应附带一张图片');
  assert.equal(attached[0].image_url.url, DATA_URL, 'image_url 应为完整的 PNG data URL');
  const attachedMessage = resultBody.messages.find((message) =>
    Array.isArray(message.content) && message.content.some((part) => part?.type === 'image_url'),
  );
  assert.equal(attachedMessage?.role, 'user', 'OpenAI adapter 应把工具图片放入随后的 user 消息');
  assert.match(textOf(attachedMessage), /Attached image\(s\) from tool result:/);
  assert.equal(
    resultBody.messages.some(
      (message) =>
        message.role === 'tool' && JSON.stringify(message.content).includes(PNG_BASE64),
    ),
    false,
    'tool 消息文本本身不应包含 base64',
  );
  proof.toolResult = { role: 'tool', content: JSON.parse(toolResultText) };
  proof.imageBlock = {
    role: attachedMessage.role,
    type: 'image_url',
    urlPrefix: attached[0].image_url.url.slice(0, 48),
    bytes: PNG.length,
  };

  const toolMessage = finished.messages.find(
    (message) => message.role === 'tool' && message.tool === 'read_image',
  );
  assert.ok(toolMessage, '会话 view 缺少 read_image 工具结果消息');
  assert.equal(toolMessage.error, false);
  assert.equal(toolMessage.tool, 'read_image');
  assert.equal(toolMessage.file, PNG_NAME);
  assert.equal(toolMessage.hash, PNG_SHA256);
  assert.match(toolMessage.text, /"mimeType":"image\/png"/);
  assert.deepEqual(finished.context?.images, { count: 1, bytes: PNG.length });

  // Completed tool traces are collapsed by default; open the newest turn's trace.
  const trace = page.locator('.pi-tool-trace-collapse').last();
  await trace.locator(':scope > summary').click();
  const card = page.locator(`.pi-tool-card[data-message-id="${toolMessage.id}"]`);
  await card.waitFor();
  assert.equal((await card.locator('.pi-tool-label').innerText()).trim(), '读取图片');
  await card.locator('details > summary').click();
  await card.locator('.pi-tool-output').filter({ hasText: PNG_SHA256 }).waitFor();
  assert.match(await card.innerText(), new RegExp(PNG_NAME.replace('.', '\\.')));
  await shot('01-read-image-tool-card');
  check(
    '首轮模型 read_image → tool result JSON path/mimeType/size/sha256 + OpenAI image_url data URL；UI 工具卡片显示「读取图片」与 PNG 元数据，context.images=1 且 bytes 等于 PNG 字节数',
  );

  // A later text-only user message keeps the tool image in context and the tool in the model's list.
  await composer().fill(PROMPT_B);
  await composer().press('Enter');
  await chat().getByText(ANSWER_B, { exact: true }).waitFor();
  const afterB = await eventually(
    async () => {
      const current = await view(source.id);
      return current.session.status === 'idle' ? current : null;
    },
    '第二轮会话未进入 idle',
    60_000,
  );
  assert.equal(server.requests.length, 3);
  const followupBody = server.requests[2].body;
  assert.ok(toolNames(followupBody).includes('read_image'));
  assert.match(lastUserText(followupBody), /READ-IMAGE-B|读取图片/);
  assert.equal(imageParts(followupBody).length, 1, '第二轮请求应保留一张历史图片');
  assert.equal(imageParts(followupBody)[0].image_url.url, DATA_URL);
  assert.deepEqual(afterB.context?.images, { count: 1, bytes: PNG.length });
  await shot('02-followup-context-image');
  check('第二轮纯文本消息仍携带历史 image_url，read_image 仍在 tools，context.images 保持 1 张且 bytes 不变');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS read_image workspace image tool');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  if (page) {
    if (sourceId) {
      try {
        const current = await view(sourceId);
        proof.failureView = {
          status: current.session.status,
          messages: current.messages.slice(-3).map((message) => ({
            role: message.role,
            tool: message.tool,
            text: String(message.text ?? '').slice(0, 500),
          })),
          context: current.context,
        };
      } catch {}
    }
    await shot('failure').catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  proof.requestCount = server.requests.length;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
