// Exercise a real Pi conversation and sandbox in Electron. Only the provider is scripted.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames } from './pi-desktop-fixture.mjs';
import { bicycle } from './fixtures/bicycle-widget.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'living');
mkdirSync(out, { recursive: true });
const report = { sourceSha256, packaged: !!exe, checks: [], errors: [], passed: false };
function check(name) {
  report.checks.push(name);
  console.log('PASS', name);
}
const prompt = '同样每分钟踩 60 圈，为什么自行车挂 7 档比 1 档快？可以让我自己试试吗？';
const probe = '检查视图隔离';
const broken = '检查卡片错误';
let retried = false;
const server = await fixture((body) => {
  const ask = lastUser(body);
  if (body.messages[0]?.content?.startsWith('你是 Friend 交互视图的独立核验员')) {
    assert.equal(toolNames(body).length, 0);
    if (JSON.parse(ask).blind) return JSON.stringify({ values: [] });
    const { samples } = JSON.parse(ask);
    assert.ok(samples.length && samples[0].text);
    const comparisons = samples.map(({ text }, sample) => {
      const shown = text.match(/\d+\.\d{2}(?=\s*km\/h)/)?.[0] || text.match(/\d+\.\d+/)?.[0];
      return { sample, shown, expected: Number(shown) };
    });
    return JSON.stringify({
      verdict: 'pass',
      comparisons,
      observed: samples[0].text.slice(0, 8),
      checks: ['已核对样本'],
    });
  }
  if (ask === '停止演示') {
    assert(!toolNames(body).includes('show_widget'));
    return '已切换到文字说明。';
  }
  assert.ok(toolNames(body).includes('show_widget'));
  if (body.messages.at(-1)?.role === 'tool') {
    assert(!JSON.stringify(body.messages.at(-1)).includes('<script>'));
    if (ask === broken && !retried) {
      assert.match(JSON.stringify(body.messages.at(-1)), /未定义变量/);
      retried = true;
      return tool(
        'show_widget',
        {
          title: '故障样例',
          html: '<button type="button" onclick="throw Error(\'test\')">触发交互故障</button>',
        },
        'fixed',
      );
    }
    return '前齿盘不变时，后齿轮越小，脚踏一圈带动后轮转得越多。';
  }
  const spec =
    ask === probe
      ? { title: '本地视图', html: '<h3 id="local">本地内容</h3>' }
      : ask === broken
        ? {
            title: '故障样例',
            html: '<b>加载失败</b><script>unsetValue()</script>',
          }
        : bicycle;
  return tool('show_widget', spec, ask === probe ? 'probe' : ask === broken ? 'broken' : 'bicycle');
});
const client = await isolatedApp(server, exe, { hidden: true });
let page, app;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const cards = () => page.locator('.pi-living-card');
const frame = () => cards().first().frameLocator('iframe');
const read = () => frame().locator('#speed').innerText();
const byName = (name) => page.getByRole('button', { name, exact: true }).first();
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
async function open() {
  ({ page, app } = await client.launch());
  assert.ok(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())),
  );
  page.on('pageerror', (error) => {
    if (!/test|unsetValue/.test(error.message)) report.errors.push(error.message);
  });
  await input().waitFor();
}
async function send(id, text) {
  const n = (await view(id)).messages.length;
  await input().fill(text);
  await input().press('Enter');
  const current = await eventually(
    async () => {
      const v = await view(id);
      assert.notEqual(v.session.status, 'failed', v.session.error);
      return v.messages.length > n && v.session.status === 'idle' && v;
    },
    '会话未正常完成',
    30000,
  );
  const m = current.messages.slice(n).findLast((m) => m.tool === 'show_widget');
  if (text !== '停止演示') assert(m?.widget && !m.error, m?.text || '缺少视图回执');
}
try {
  await open();
  await act({
    type: 'settings',
    patch: { desktop: { nextSentence: false, nextStepCard: false, theme: 'light' } },
  });
  const id = await eventually(
    async () =>
      (await page.evaluate(() => window.friendPi.snapshot())).sessions.find((s) => s.kind === 'chat')?.id,
    '未创建新会话',
  );
  await send(id, prompt);
  await cards().first().waitFor();
  await frame().locator('#speed').waitFor();
  assert.equal(await read(), '11.34');
  const verification = (await view(id)).messages.findLast((m) => m.widget)?.widgetReview;
  assert.equal(verification.status, 'checked');
  assert(verification.samples >= 2);
  await cards().first().locator('[data-widget-review=checked]').waitFor();
  await cards()
    .first()
    .screenshot({ path: join(out, 'bicycle.png'), scale: 'css' });
  await frame().locator('#gear7').click();
  assert.equal(await read(), '22.68');
  await frame().locator('#cadence').press('ArrowRight');
  assert.equal(await read(), '23.06');
  await frame().locator('#play').click();
  assert.equal(await frame().locator('#play').getAttribute('aria-pressed'), 'true');
  await frame().locator('#play').click();
  check('七档切换、踏频、实时车速、播放与暂停');
  await byName('放大交互视图').click();
  await page.locator('.pi-living-card dialog:modal').waitFor();
  assert.equal(await read(), '23.06');
  await frame().locator('#cadence').press('Escape');
  await byName('放大交互视图').waitFor();
  await page.evaluate(
    () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res()))),
  );
  const file = join(client.root, 'scene.html');
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, file);
  await byName('导出').click();
  await byName('保存交互网页').waitFor();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await byName('保存交互网页').click();
  await page.getByText('已保存', { exact: true }).first().waitFor();
  const exported = await Promise.all([
    app.waitForEvent('window'),
    app.evaluate(async ({ BrowserWindow }, file) => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'export-check',
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      await win.loadFile(file);
    }, file),
  ]).then(([w]) => w);
  const saved = exported.frameLocator('iframe');
  await saved.locator('#speed').waitFor({ timeout: 6000 });
  assert.equal(await saved.locator('#speed').innerText(), '23.06');
  assert.equal(await saved.locator('body').evaluate(() => window.origin), 'null');
  await saved.locator('#gear1').click();
  assert.equal(await saved.locator('#speed').innerText(), '11.53');
  await exported.close();
  writeFileSync(join(out, 'bicycle.html'), readFileSync(file));
  check('离线 HTML 保留选择，独立运行且不改变原卡片');
  await byName('按当前参数追问').click();
  await eventually(async () => /61/.test(await input().inputValue()), '草稿缺失当前踏频', 2400);
  assert.equal((await view(id)).messages.filter((m) => m.role === 'user').length, 1);
  check('全屏、键盘退出、带参追问仅进入草稿');
  await client.closeWindow();
  await open();
  if (!(await cards().count()))
    await page
      .locator('[data-session-id="' + id + '"] button')
      .first()
      .click();
  await eventually(async () => (await read()) === '23.06', '未还原数值');
  const reset = cards().first().locator('[data-living-reset]');
  await reset.evaluate((button) => button.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
  );
  await reset.click();
  await eventually(async () => (await read()) === '11.34', '未重置数值');
  check('重启回放与参数重置');
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(685, 800));
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await eventually(
    async () =>
      frame()
        .locator('.bike-card')
        .evaluate((el) => getComputedStyle(el).getPropertyValue('--paper').trim() === '#17232e'),
    '深色主题',
  );
  assert(
    await cards()
      .first()
      .evaluate((c) => c.scrollWidth <= c.clientWidth + 2),
  );
  await cards()
    .first()
    .screenshot({ path: join(out, 'narrow-dark.png'), scale: 'css' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1312, 880));
  check('深色模式和窄窗口');
  await act({ type: 'agentMode', op: 'switch', id, mode: 'standard' });
  await eventually(async () => (await view(id)).session.agentMode === 'standard', '标准模式');
  await send(id, probe);
  const isolated = cards().last().frameLocator('iframe');
  await isolated.locator('#local').waitFor();
  const isolation = await isolated.locator('#local').evaluate(async (n) => {
    let host = false,
      storage = false,
      network = false;
    try {
      host = !!parent.document;
    } catch {}
    try {
      storage = !!localStorage;
    } catch {}
    try {
      await fetch('https://example.invalid/', { mode: 'no-cors' });
      network = true;
    } catch {}
    return [
      window.origin,
      typeof window.friendPi,
      typeof window.require,
      typeof RTCPeerConnection,
      host,
      storage,
      network,
      n.textContent,
    ];
  });
  assert.deepEqual(isolation, ['null', 'undefined', 'undefined', 'undefined', false, false, false, '本地内容']);
  check('标准与 PTC 均可出卡，隔离宿主、网络和本地存储');
  await send(id, broken);
  assert(retried);
  check('初始脚本失败后将明确原因反馈给模型，修复后出卡');
  await cards().last().frameLocator('iframe').getByRole('button', { name: '触发交互故障' }).click();
  await byName('请 AI 修复').click();
  await eventually(async () => /故障样例/.test(await input().inputValue()), '修复草稿未出现', 2400);
  await act({ type: 'settings', patch: { desktop: { generativeUI: false } } });
  await send(id, '停止演示');
  assert.equal(await read(), '11.34');
  check('脚本异常可手动发起修复，关闭后不再提供工具并保留历史');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  if (!report.passed && page) {
    console.log(
      'diagnostic',
      report.errors,
      page.frames().map((f) => f.url().split('/').slice(-1)[0]),
    );
    await page.screenshot({ path: join(out, 'error.png'), scale: 'css' }).catch(() => {});
  }
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
