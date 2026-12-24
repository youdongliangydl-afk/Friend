// Mermaid / ECharts lazy chunks from the packaged file:// renderer build.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const buildDir = realpathSync.native(
  exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'),
);
const { sourceSha256 } = JSON.parse(readFileSync(join(buildDir, 'build-info.json')));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'graph-assets');
mkdirSync(output, { recursive: true });

const proof = {
  sourceSha256,
  packaged: !!exe,
  passed: false,
  checks: [],
  errors: [],
  screens: [],
  chunks: { pageUrl: '', pageInPackage: false, startup: [], mermaid: [], chart: [], failures: [] },
};
const screens = [];
const check = (description) => {
  proof.checks.push(description);
  console.log('PASS', description);
};

const mermaidPrompt = '请用流程图展示先开始、再结束这两个步骤的关系。';
const mermaidReply = [
  '流程图如下：',
  '',
  '```mermaid',
  'flowchart TD',
  '  A["开始"] --> B["结束"]',
  '```',
  '',
  '以上是完整流程。',
].join('\n');
const chartPrompt = '请用柱状图展示一月、二月、三月的销量，分别为 12、20、15。';
const chartReply = '柱状图已生成。';
const chartOption = {
  title: { text: '季度销量' },
  xAxis: { type: 'category', data: ['一月', '二月', '三月'] },
  yAxis: { type: 'value' },
  series: [{ name: '销量', type: 'bar', data: [12, 20, 15] }],
};

const server = await fixture((body) => {
  const ask = lastUser(body);
  if (ask === chartPrompt) {
    assert.ok(toolNames(body).includes('show_chart'), '模型收到的工具清单缺少 show_chart');
    const latest = body.messages.at(-1);
    if (latest?.role === 'tool') {
      assert.equal(latest.tool_call_id, 'chart_once');
      return chartReply;
    }
    return tool('show_chart', { title: '季度销量', option: chartOption }, 'chart_once');
  }
  if (ask === mermaidPrompt) return mermaidReply;
  return '已收到。';
});

const client = await isolatedApp(server, exe);
let page, app;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });

const chunkLog = [];
const chunkFailures = [];
let chunkPhase = 'startup';
const isJs = (url) => /\.m?js(?:[?#]|$)/i.test(url);
const filePath = (url) => {
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    const path = fileURLToPath(parsed);
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  } catch {
    return undefined;
  }
};
const inPackage = (path) => {
  if (!path) return false;
  const rel = relative(buildDir, path);
  return !!rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
};
function addChunk(url, phase) {
  if (!isJs(url)) return undefined;
  const file = url.startsWith('file:') ? filePath(url) : undefined;
  const entry = {
    phase,
    url,
    fileProtocol: url.startsWith('file:'),
    file: file ? relative(buildDir, file) : undefined,
    remote: url.startsWith('file:') ? undefined : url,
    insidePackage: inPackage(file),
    status: undefined,
  };
  chunkLog.push(entry);
  return entry;
}
const pendingByUrl = new Map();
const summarize = (entries) => {
  const unique = [...new Map(entries.map((entry) => [entry.url, entry])).values()];
  return {
    count: unique.length,
    files: unique.map(({ file, fileProtocol, insidePackage, status }) => ({
      file,
      fileProtocol,
      insidePackage,
      status,
    })),
  };
};

const shot = async (name, region) => {
  const options = { path: join(output, name + '.png'), animations: 'disabled', scale: 'css' };
  if (region) await region.screenshot(options);
  else await page.screenshot({ ...options, mask: [page.locator('.pi-model-button')], maskColor: '#888888' });
  screens.push(name + '.png');
};
async function resize(width, height) {
  await app.evaluate(
    ({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setContentSize(width, height),
    [width, height],
  );
  await page.waitForFunction((width) => innerWidth <= width + 30, width);
}
async function selectOrdinary(id) {
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  const item = page.locator(`[data-session-id="${id}"]`);
  await item.locator('button').first().click();
  await item.locator('button[aria-current="true"]').waitFor();
}
async function send(id, text, reply) {
  const before = (await view(id)).messages.filter((message) => message.role === 'user').length;
  await input().fill(text);
  await input().press('Enter');
  return eventually(
    async () => {
      const current = await view(id);
      assert.notEqual(current.session.status, 'failed', current.session.error);
      return (
        current.session.status === 'idle' &&
        current.messages.filter((message) => message.role === 'user').length === before + 1 &&
        current.messages.findLast(
          (message) => message.role === 'assistant' && message.text?.includes(reply),
        ) &&
        current
      );
    },
    '未完成预期用户消息和模型回复',
    45000,
  );
}
async function addedChunks(before, label) {
  await eventually(
    () => chunkLog.some((entry) => !before.has(entry.url)),
    `${label}渲染未触发动态 JS 分块`,
    20000,
  );
  const added = [
    ...new Map(chunkLog.filter((entry) => !before.has(entry.url)).map((e) => [e.url, e])).values(),
  ];
  for (const entry of added) {
    assert.ok(entry.fileProtocol, `${label}分块未使用 file://: ${entry.remote ?? entry.file}`);
    assert.ok(entry.insidePackage, `${label}分块不在包内: ${entry.file}`);
  }
  return added;
}

async function open() {
  ({ page, app } = await client.launch());
  page.setDefaultTimeout(20000);
  page.on('request', (request) => {
    const entry = addChunk(request.url(), chunkPhase);
    if (entry) pendingByUrl.set(request.url(), entry);
  });
  page.on('response', (response) => {
    const url = response.url();
    if (!isJs(url)) return;
    const entry = pendingByUrl.get(url) ?? addChunk(url, chunkPhase);
    if (!entry) return;
    entry.status = response.status();
    if (response.status() >= 400) {
      chunkFailures.push({
        phase: entry.phase,
        file: entry.file ?? entry.remote,
        reason: `HTTP ${response.status()}`,
      });
    }
  });
  page.on('requestfailed', (request) => {
    if (!isJs(request.url())) return;
    const reason = request.failure()?.errorText ?? 'request failed';
    if (reason === 'net::ERR_ABORTED' && chunkPhase === 'startup') return;
    const file = request.url().startsWith('file:') ? filePath(request.url()) : undefined;
    chunkFailures.push({
      phase: chunkPhase,
      file: file ? relative(buildDir, file) : request.url(),
      reason,
    });
  });
  page.on('console', (message) => {
    if (message.type() === 'error') proof.errors.push('console: ' + message.text());
  });
  page.on('pageerror', (error) => proof.errors.push('pageerror: ' + error.message));
  await input().waitFor();
  await resize(1150, 800);
  // Reload so the startup template and its chunks are observed from the first request.
  await page.reload({ waitUntil: 'load' });
  await input().waitFor();
  await eventually(
    () => chunkLog.some((entry) => entry.phase === 'startup' && entry.fileProtocol && entry.insidePackage),
    '启动未加载包内 JS 分块',
  );
}

try {
  await open();
  await act({
    type: 'settings',
    patch: { desktop: { generativeUI: true, nextSentence: false, nextStepCard: false, theme: 'light' } },
  });
  await eventually(
    async () => (await snapshot()).settings.desktop.generativeUI === true,
    '隔离配置未开启生成式 UI',
  );
  const ordinary = (await snapshot()).sessions.find((session) => session.kind === 'chat')?.id;
  assert.ok(ordinary, '隔离环境没有普通会话');
  await selectOrdinary(ordinary);
  await input().waitFor();
  assert.ok(await input().isVisible(), '应用白屏：输入框不可见');

  const pagePath = page.url().startsWith('file:') ? filePath(page.url()) : undefined;
  proof.chunks.pageUrl = pagePath ? relative(buildDir, pagePath) : page.url();
  proof.chunks.pageInPackage = inPackage(pagePath);
  assert.ok(
    page.url().startsWith('file:') && proof.chunks.pageInPackage,
    '启动模板未从包内 file:// 加载: ' + page.url(),
  );
  const startup = summarize(chunkLog.filter((entry) => entry.phase === 'startup'));
  assert.ok(startup.count > 0, '启动模板未加载 JS 分块');
  assert.ok(
    startup.files.every((item) => item.fileProtocol && item.insidePackage),
    '启动 JS 分块不在包内',
  );
  console.log('startup chunks', startup.files.map((item) => item.file).join(', '));

  const beforeMermaid = new Set(chunkLog.map((entry) => entry.url));
  chunkPhase = 'mermaid';
  await send(ordinary, mermaidPrompt, '以上是完整流程。');
  const block = page.locator('.markdown-mermaid').last();
  await block.waitFor();
  await eventually(
    async () => {
      const state = await block.getAttribute('data-state');
      if (state === 'error') {
        throw new Error(
          'Mermaid 渲染失败: ' +
            (await block
              .locator('.markdown-mermaid-error')
              .textContent()
              .catch(() => '')),
        );
      }
      return state === 'ready';
    },
    'Mermaid 未渲染为 SVG',
    45000,
  );
  const mermaidSvg = block.locator('.markdown-mermaid-canvas svg').first();
  await mermaidSvg.waitFor();
  await mermaidSvg.scrollIntoViewIfNeeded();
  assert.ok(await mermaidSvg.isVisible(), 'Mermaid SVG 不可见');
  assert.equal(await block.locator('.markdown-mermaid-error').count(), 0, 'Mermaid 显示降级文本');
  const labels = await mermaidSvg.evaluate((svg) =>
    [...svg.querySelectorAll('text, tspan, foreignObject')]
      .map((node) => node.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ''),
  );
  assert.ok(labels.includes('开始'), 'Mermaid 缺少中文节点 开始: ' + labels);
  assert.ok(labels.includes('结束'), 'Mermaid 缺少中文节点 结束: ' + labels);
  const links = await mermaidSvg.evaluate(
    (svg) =>
      [...svg.querySelectorAll('path.flowchart-link, path.edge-thickness-normal, .edgePaths path')].filter(
        (path) => (path.getAttribute('d') ?? '').trim().length > 0,
      ).length,
  );
  assert.ok(links >= 1, 'Mermaid 未渲染边: ' + links);
  const mermaidChunks = await addedChunks(beforeMermaid, 'Mermaid ');
  await shot('01-mermaid-flowchart', block);
  check(
    '真实助手消息中的 Mermaid flowchart 自动渲染为可见 SVG，含中文节点“开始”“结束”和一条边，动态分块来自包内 file://',
  );

  const beforeChart = new Set(chunkLog.map((entry) => entry.url));
  chunkPhase = 'chart';
  const chartResult = await send(ordinary, chartPrompt, chartReply);
  const receipts = chartResult.messages.filter(
    (message) => message.role === 'tool' && message.tool === 'show_chart',
  );
  assert.equal(receipts.length, 1, '应恰有一次 show_chart 工具回执');
  assert.ok(!receipts[0].error && !receipts[0].running, 'show_chart 回执失败: ' + receipts[0].text);
  const card = page.locator('.show-chart-card').last();
  await card.waitFor();
  await eventually(
    async () => {
      const fallback = card.locator('.show-chart-fallback');
      if (await fallback.isVisible().catch(() => false)) {
        throw new Error('柱状图渲染失败: ' + (await fallback.innerText()));
      }
      const svg = card.locator('.show-chart-host svg').first();
      return (await svg.count()) > 0 && (await svg.isVisible());
    },
    '柱状图未渲染为可见 SVG',
    45000,
  );
  assert.equal(await card.locator('.show-chart-fallback').count(), 0, '柱状图显示降级 option');
  const chartSvg = card.locator('.show-chart-host svg').first();
  await chartSvg.scrollIntoViewIfNeeded();
  const box = await chartSvg.boundingBox();
  assert.ok(box && box.width > 100 && box.height > 60, '柱状图绘制区域过小: ' + JSON.stringify(box));
  const chartInfo = await chartSvg.evaluate((svg) => ({
    shapes: [...svg.querySelectorAll('path, rect, line, polyline, polygon')].filter((node) => {
      const bounds = node.getBoundingClientRect();
      return bounds.width > 0 || bounds.height > 0;
    }).length,
    text: (svg.textContent ?? '').replace(/\s+/g, ''),
  }));
  assert.ok(chartInfo.shapes >= 2, '柱状图缺少图形元素: ' + JSON.stringify(chartInfo));
  assert.ok(
    chartInfo.text.includes('季度销量') || chartInfo.text.includes('一月'),
    '柱状图缺少坐标或标题文本: ' + chartInfo.text.slice(0, 120),
  );
  const chartChunks = await addedChunks(beforeChart, 'ECharts ');
  await shot('02-show-chart-bar', card);
  check(
    '真实 show_chart 工具回执只生成一张有效柱状图，自动渲染为可见 SVG 且无降级 fallback，依赖分块来自包内 file://',
  );

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(chunkFailures, [], '分块加载失败: ' + JSON.stringify(chunkFailures));
  assert.deepEqual(proof.errors, [], '存在白屏/CSP/控制台错误: ' + JSON.stringify(proof.errors));
  proof.mermaidChunks = mermaidChunks.length;
  proof.chartChunks = chartChunks.length;
  check(
    'Mermaid 与 ECharts 均自动渲染（无额外点击入口），启动模板及交互后新增 JS 分块全部从包内 file:// 成功加载，无 CSP 或页面错误',
  );
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error.stack ?? error));
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  throw error;
} finally {
  proof.screens = screens;
  proof.chunks = {
    pageUrl: proof.chunks.pageUrl,
    pageInPackage: proof.chunks.pageInPackage,
    startup: summarize(chunkLog.filter((entry) => entry.phase === 'startup')),
    mermaid: summarize(chunkLog.filter((entry) => entry.phase === 'mermaid')),
    chart: summarize(chunkLog.filter((entry) => entry.phase === 'chart')),
    failures: chunkFailures,
    allInPackage: chunkLog.length > 0 && chunkLog.every((entry) => entry.fileProtocol && entry.insidePackage),
  };
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
