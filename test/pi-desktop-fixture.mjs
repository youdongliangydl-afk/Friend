// Isolated Electron + deterministic OpenAI-compatible SSE model for Pi desktop acceptance.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

export const repo = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
export const model = 'friend-pi-desktop-fixture';
const apiKey = 'friend-pi-desktop-fixture-key';
// Electron installs the development binary lazily on first use. Signed-app tests skip that download.
const resolveDevElectron = () => createRequire(import.meta.url)('electron');
const devMain = join(repo, 'dist-pi/main.cjs');

export function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

export const userTexts = (body) => body.messages.filter((message) => message.role === 'user').map(textOf);
export const lastUser = (body) => userTexts(body).at(-1) ?? '';
export const toolText = (body) => body.messages.filter((message) => message.role === 'tool').map(textOf);
export const toolNames = (body) => body.tools?.map((tool) => tool.function.name) ?? [];

export function tool(name, input, id = `call_${name}`) {
  return { tool: { name, input, id } };
}

export function deferred() {
  return Promise.withResolvers();
}

export async function eventually(predicate, message, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((done) => setTimeout(done, 75));
  }
  throw new Error(message);
}

function within(root, path) {
  const child = relative(root, path);
  return child && child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

/** Accept explicit replies or { prefix, hold, content|tool }. Abort releases held HTTP handlers. */
export async function fixture(reply, expectedModel = model, suggest = () => '{"sentence":null,"card":null}',
  review = () => '{"status":"unknown"}', visualReview = () => '{"frames":[]}') {
  const reviews = [];
  const visualReviews = [];
  const requests = [];
  const titles = [];
  const suggestions = [];
  const errors = [];
  const blocked = [];
  const closing = deferred();
  const server = createServer(async (request, response) => {
    request.on('error', () => {});
    response.on('error', () => {});
    const disconnected = deferred();
    let record;
    response.once('close', () => {
      if (record && !response.writableFinished) record.abortedAt = Date.now();
      disconnected.resolve();
    });
    const frame = (data) => response.write(`data: ${JSON.stringify(data)}\n\n`);
    try {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        blocked.push({ method: request.method, url: request.url });
        response.writeHead(403).end('isolated fixture: blocked');
        return;
      }
      assert.equal(request.headers.authorization, `Bearer ${apiKey}`, '模型必须使用测试凭据');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      record = { receivedAt: Date.now(), body, headers: request.headers };
      const naming = body.messages[0]?.content?.startsWith?.('为这段对话生成一个简洁标题');
      const suggesting = body.messages[0]?.content?.startsWith?.('为 Friend 用户生成对话后续建议。');
      const reviewing = body.messages[0]?.content?.startsWith?.('你是 Friend 的交付检查员。');
      const visual = body.messages[0]?.content?.startsWith?.('你是 Friend 的卡片视觉检查员。');
      (naming ? titles : suggesting ? suggestions : reviewing ? reviews : visual ? visualReviews : requests).push(record);
      assert.equal(body.model, expectedModel, '实际请求模型');
      assert.equal(body.stream, true, 'SSE 实际请求');
      const value = naming
        ? '概括' + String(lastUser(body)).slice(0, 12)
        : suggesting
          ? await suggest(body, suggestions.length - 1)
          : reviewing ? await review(body, reviews.length - 1)
          : visual ? await visualReview(body, visualReviews.length - 1) : await reply(body, requests.length - 1);
      const answer = typeof value === 'string' ? { content: value } : value;
      if (answer?.httpError) {
        record.finishedAt = Date.now();
        response.writeHead(answer.httpError, { 'content-type': 'application/json', ...answer.headers });
        response.end(
          JSON.stringify({ error: { message: answer.message ?? '模拟核验请求失败，工作文件已保留。' } }),
        );
        return;
      }
      assert.ok(answer && (typeof answer.content === 'string' || answer.tool), '无对应的模拟响应');
      const common = {
        id: `chatcmpl_pi_${requests.length}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: expectedModel,
      };
      const delta = (content, finish_reason = null) =>
        frame({ ...common, choices: [{ index: 0, delta: content, finish_reason }] });
      if (response.destroyed) return;
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      delta({ role: 'assistant', content: answer.prefix ?? '' });
      if (answer.hold) await Promise.race([answer.hold, disconnected.promise, closing.promise]);
      if (response.destroyed || response.writableEnded) return;
      if (answer.tool) {
        const calls = Array.isArray(answer.tool) ? answer.tool : [answer.tool];
        for (const { name } of calls)
          assert.ok(toolNames(body).includes(name), `模型收到的工具清单缺少 ${name}`);
        delta({
          tool_calls: calls.map(({ name, input, id }, index) => ({
            index,
            id,
            type: 'function',
            function: { name, arguments: JSON.stringify(input) },
          })),
        });
        delta({}, 'tool_calls');
      } else {
        if (answer.content) delta({ content: answer.content });
        delta({}, 'stop');
      }
      frame({
        ...common,
        choices: [],
        usage: answer.usage ?? { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
      });
      record.finishedAt = Date.now();
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
      if (!response.destroyed && !response.writableEnded)
        response.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  server.on('connect', (request, socket) => {
    blocked.push({ method: 'CONNECT', url: request.url });
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    titles,
    reviews,
    visualReviews,
    suggestions,
    errors,
    blocked,
    async close() {
      closing.resolve();
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
    },
    async waitFor(predicate, description, timeout) {
      return eventually(
        () => requests.find((record) => predicate(record.body, record)),
        description,
        timeout,
      );
    },
  };
}

/** Reopening always uses these same synthetic directories. No inherited environment or user profile. */
export async function isolatedApp(endpoint, executablePath = process.env.FRIEND_TEST_CANDIDATE, {
  environmentModel = true, live = false, hidden = false, profileName = 'data',
} = {}) {
  if (
    live &&
    (!process.argv.includes('--live') ||
      !process.env.FRIEND_MODEL ||
      !process.env.FRIEND_API_KEY ||
      !process.env.FRIEND_BASE_URL)
  )
    throw Error('请显式指定 --live 并提供独立测试模型的环境变量。');
  if (executablePath && !isAbsolute(executablePath)) throw new Error('已打包 App 路径必须为绝对路径');
  if (executablePath && /^Friend-Pi-[a-z0-9-]+$/i.test(basename(executablePath)))
    profileName = basename(executablePath);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/.test(profileName)) throw new Error('测试资料目录名称无效');
  if (!existsSync(executablePath ?? devMain))
    throw new Error(`缺少 Pi 桌面构建：${executablePath ?? devMain}`);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-pi-desktop-')));
  const home = join(root, 'home');
  const data = join(root, profileName);
  const userData = join(root, 'chromium');
  const workspace = join(root, 'workspace');
  const xdgConfig = join(root, 'config');
  const xdgData = join(root, 'xdg-data');
  const piDir = join(root, 'pi');
  for (const path of [home, data, userData, workspace, xdgConfig, xdgData, piDir]) mkdirSync(path);
  writeFileSync(join(workspace, 'fixture.txt'), 'Friend 独立工作区 fixture: ALDER_6281\n');
  const env = {
    HOME: home,
    SHELL: '/bin/sh',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    TMPDIR: root,
    USER: 'friend-pi-test',
    LOGNAME: 'friend-pi-test',
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    PI_CODING_AGENT_DIR: piDir,
    FRIEND_PI_DATA_DIR: data,
    FRIEND_DATA_DIR: data,
    FRIEND_ISOLATED_TEST: '1',
    ...(live
      ? Object.fromEntries(
          [
            'FRIEND_BASE_URL',
            'FRIEND_MODEL',
            'FRIEND_API_KEY',
            'FRIEND_DISABLE_THINKING',
            'FRIEND_CONTEXT_WINDOW',
            'FRIEND_MAX_OUTPUT_TOKENS',
            'FRIEND_OUTPUT_TOKEN_FIELD',
          ]
            .filter((k) => process.env[k])
            .map((k) => [k, process.env[k]]),
        )
      : environmentModel
        ? { FRIEND_BASE_URL: `${endpoint.origin}/v1`, FRIEND_MODEL: model, FRIEND_API_KEY: apiKey }
        : {}),
  };
  let app;
  const args = [
    ...(hidden ? ['--friend-hidden-test'] : []),
    '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking',
    '--use-mock-keychain',
    '--force-color-profile=srgb',
    ...(live ? [] : [`--proxy-server=${endpoint.origin}`]),
    `--user-data-dir=${userData}`,
  ];
  async function launch(entry = devMain) {
    if (app) throw new Error('应用已打开，请先关闭');
    if (executablePath && entry !== devMain) throw new Error('安装包测试不可覆盖入口');
    app = await electron.launch({
      executablePath: executablePath ?? resolveDevElectron(),
      args: executablePath ? args : [...args, entry],
      env,
      cwd: workspace,
      timeout: 30_000,
    });
    const launchMarks = { electronReadyAt: Date.now() };
    const page = await app.firstWindow({ timeout: 30_000 });
    launchMarks.firstWindowAt = Date.now();
    const profile = await app.evaluate(({ app }) => app.getPath('userData'));
    assert.ok(within(root, profile), '桌面必须使用隔离 Chromium 配置：' + profile);
    assert.equal(profile, data, 'Friend 必须使用指定的隔离资料目录');
    if (executablePath) {
      const identity=await app.evaluate(({app})=>({executable:app.getPath('exe'),packaged:app.isPackaged,name:app.getName()}));
      assert.equal(realpathSync.native(identity.executable),realpathSync.native(executablePath));
      if (profileName.startsWith('Friend-Pi-')) {
        assert.equal(identity.packaged,true);
        assert.equal(identity.name,profileName);
        assert.equal(profile,data);
      }
      launchMarks.identity=identity;
      if (process.env.FRIEND_TEST_CANDIDATE)
        console.log(JSON.stringify({electronLaunch:identity,isolated:true}));
    }
    launchMarks.profileCheckedAt = Date.now();
    page.setDefaultTimeout(12_000);
    return { app, page, launchMarks };
  }
  async function closeWindow() {
    const running = app;
    app = undefined;
    if (running) await running.close();
  }
  return {
    root,
    data,
    workspace,
    launch,
    closeWindow,
    async close() {
      try {
        await closeWindow();
      } finally {
        if (process.env.FRIEND_PI_TEST_KEEP_PROFILE !== '1') rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
