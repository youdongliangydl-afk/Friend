// End-to-end Pi + Electron. Keep the native clipboard intact in automated regression runs.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';
import { bicycle } from './fixtures/bicycle-widget.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'images');
mkdirSync(out, { recursive: true });
const report = { sourceSha256, packaged: !!exe, checks: [], errors: [], passed: false };
function pass(item) {
  report.checks.push(item);
  console.log('PASS', item);
}
const chart = {
  title: '进度演示',
  html:
    '<style>body{background:#fff}svg,canvas{display:block}</style>' +
    '<label>进度 <input type="range" aria-label="百分比" id="amount" value="15"></label>' +
    '<svg viewBox="0 0 300 90" width="300" height="90"><rect id="bar" x="10" y="5" width="15" height="44" fill="#2167fe"/>' +
    '<text x="10" y="72" id="readout" font-size="18">15%</text></svg>' +
    '<canvas width="250" height="52"></canvas>' +
    '<script>const input=document.querySelector("input"); input.oninput=()=>{const v=input.value;' +
    'document.querySelector("#bar").setAttribute("width", v*2);document.querySelector("#readout").textContent=v+"%";' +
    'const g=document.querySelector("canvas").getContext("2d");g.fillStyle="#02bf66";g.fillRect(0,0,v*2,48)};input.oninput()</script>',
};
let edited = false;
let editChecked = false;
const server = await fixture((body) => {
  const ask = lastUser(body);
  if (body.messages[0]?.content?.startsWith('你是 Friend 交互视图的独立核验员')) {
    const request = JSON.parse(ask);
    if (request.blind && request.question.includes('添加单位')) {
      assert.match(request.question, /图表/);
      assert.match(request.question, /百分比 80/);
      assert.doesNotMatch(ask, /#readout|<script>/);
      editChecked = true;
    }
    return JSON.stringify({ values: [] });
  }
  if (body.messages.at(-1)?.role === 'tool') return '已生成。';
  if (ask === '图表') return tool('show_widget', chart, 'progress');
  if (ask === '自行车') return tool('show_widget', bicycle, 'bike');
  if (ask === '画布')
    return tool(
      'show_widget',
      {
        title: '画布',
        html: '<canvas width="225" height="900"></canvas><script>const g=document.querySelector("canvas").getContext("2d");g.fillStyle="#02bf66";g.fillRect(0,815,190,70)</script>',
      },
      'canvas',
    );
  assert.match(ask, /添加单位/);
  assert.match(ask, /百分比 80/);
  assert.match(ask, /show_widget/);
  assert.match(ask, /#readout/);
  edited = true;
  return tool(
    'show_widget',
    { title: '进度演示', html: chart.html.replace('进度 ', '进度（%） ').replace('value="15"', 'value="80"') },
    'rev',
  );
});

const client = await isolatedApp(server, exe, { hidden: true });
let page, app;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const cards = () => page.locator('.pi-living-card[data-widget-id]');
const button = (name) => cards().last().getByRole('button', { name, exact: true });
const frame = () => cards().last().frameLocator('iframe');
async function launch() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (e) => report.errors.push(e.message));
  assert(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.isVisible())));
  await input().waitFor();
}
async function send(text) {
  const count = await cards().count();
  if (text) await input().fill(text);
  await input().press('Enter');
  await cards().nth(count).waitFor({ timeout: 30000 });
  await eventually(
    () =>
      page.evaluate(async () => {
        const id = localStorage.getItem('friend-pi-session');
        return id && (await window.friendPi.view(id)).session.status === 'idle';
      }),
    '未完成',
  );
  await eventually(async () => button('复制图片').isEnabled(), '未就绪');
  await button('导出').evaluate((b) => b.scrollIntoView({ behavior: 'instant', block: 'center' }));
}
async function exportFile(label, name, cancel = false) {
  const target = join(client.root, name);
  await app.evaluate(
    ({ dialog }, { target, cancel }) => {
      globalThis.saveInfo = undefined;
      dialog.showSaveDialog = async (_win, options) => {
        globalThis.saveInfo = options.filters[0].extensions;
        return { canceled: cancel, filePath: target };
      };
    },
    { target, cancel },
  );
  await button('导出').click();
  if (name === 'progress.svg') await page.screenshot({ path: join(out, 'menu.png'), scale: 'css' });
  await button(label).waitFor();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await button(label).click();
  await eventually(async () => await app.evaluate(() => globalThis.saveInfo), '没有保存对话框', 10000);
  assert.deepEqual(await app.evaluate(() => globalThis.saveInfo), [name.split('.').at(-1)]);
  await eventually(async () => button('导出').isEnabled(), '保存未结束');
  assert.equal(existsSync(target), !cancel);
  if (cancel) return;
  const bytes = readFileSync(target);
  writeFileSync(join(out, name), bytes);
  return bytes;
}
const pixels = async (file) =>
  app.evaluate(
    ({ nativeImage }, file) => {
      const image = nativeImage.createFromPath(file);
      const { width, height } = image.getSize();
      const bytes = image.toBitmap();
      let blue = 0,
        green = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const b = bytes[i],
          g = bytes[i + 1],
          r = bytes[i + 2];
        if (b > 200 && r < 60 && g < 145) blue++;
        if (g > 140 && r < 35 && b < 140) green++;
      }
      return { width, height, blue, green };
    },
    join(out, file),
  );

try {
  await launch();
  await page.evaluate(() =>
    window.friendPi.act({
      type: 'settings',
      patch: { desktop: { nextSentence: false, nextStepCard: false, theme: 'light' } },
    }),
  );
  await send('图表');
  await frame().locator('#amount').fill('80');
  await frame().getByText('80%', { exact: true }).waitFor();
  await exportFile('导出 PNG', 'cancel.png', true);
  await exportFile('导出 PNG', 'progress.png');
  report.png = await pixels('progress.png');
  assert(report.png.blue > 20000 && report.png.green > 22000, JSON.stringify(report.png));
  pass('取消不写文件，PNG 保留当前 SVG 和 Canvas 的实际像素');
  const svg = (await exportFile('导出 SVG', 'progress.svg')).toString();
  assert.match(svg, /80%/);
  assert.match(svg, /width="160"/);
  assert.doesNotMatch(svg, /<script|<image|foreignObject|onclick|#readout/i);
  pass('SVG 保留当前数值和矢量几何，无脚本或位图替代');
  await app.evaluate(({ clipboard }) => {
    clipboard.writeImage = (image) => {
      globalThis.copied = image.toPNG().toString('base64');
    };
  });
  await button('复制图片').click();
  await cards().last().getByText('已复制图片').waitFor();
  assert.equal(
    await app.evaluate(() => globalThis.copied),
    readFileSync(join(out, 'progress.png')).toString('base64'),
  );
  pass('复制使用与 PNG 一致的原生图片');
  await input().fill('添加单位');
  await button('放大交互视图').click();
  await cards().last().locator('dialog:modal').waitFor();
  await button('继续编辑').click();
  await page
    .locator('.pi-quote-preview')
    .getByText(/百分比 80/)
    .waitFor();
  assert.equal(await input().inputValue(), '添加单位');
  assert.equal(await cards().count(), 1);
  const id = await cards().first().getAttribute('data-widget-id');
  await client.closeWindow();
  await launch();
  await page
    .locator('.pi-quote-preview')
    .getByText(/百分比 80/)
    .waitFor();
  await send();
  assert(edited);
  assert(editChecked, '核验需带回原题及修改要求，独立预测不含程序');
  report.editChecked = editChecked;
  await frame().getByText('进度（%）').waitFor();
  assert.equal(await cards().count(), 2);
  assert.equal(await cards().first().getAttribute('data-widget-id'), id);
  assert.equal(await cards().first().frameLocator('iframe').locator('#amount').inputValue(), '80');
  await page.locator('.pi-quote-sent .pi-quote-jump').first().click();
  await cards()
    .first()
    .evaluate((el) => {
      if (!el.classList.contains('pi-message-highlight')) throw Error('wrong origin');
    });
  pass('继续编辑不代发，保留草稿、参数、原图，重启后能修改并定位同名原图');
  await send('画布');
  await button('导出').click();
  await button('导出 SVG').waitFor({ timeout: 2000 });
  assert(await button('导出 SVG').isDisabled());
  await page.keyboard.press('Escape');
  await button('导出 PNG').waitFor({ state: 'hidden' });
  await exportFile('导出 PNG', 'canvas.png');
  report.canvas = await pixels('canvas.png');
  assert(report.canvas.height >= 1800 && report.canvas.green > 40000, JSON.stringify(report.canvas));
  pass('长画布导出超出视口的部分，无矢量内容时禁用 SVG');
  await send('自行车');
  await frame().locator('#gear7').click();
  await frame().locator('#cadence').press('ArrowRight');
  await frame().locator('#speed').filter({ hasText: '23.06' }).waitFor();
  await button('放大交互视图').evaluate((b) => b.scrollIntoView({ behavior: 'instant', block: 'center' }));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await button('放大交互视图').click();
  await cards().last().locator('dialog:modal').waitFor();
  await frame()
    .locator('body')
    .evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await exportFile('导出 PNG', 'bike.png');
  const bike = (await exportFile('导出 SVG', 'bike.svg')).toString();
  assert(bike.includes('linearGradient') && bike.includes('url(#') && bike.includes('42T'));
  pass('放大时导出含定义、渐变与变换的复杂图形');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  if (!report.passed && page) {
    console.log(
      'diagnostic',
      report.errors,
      await page
        .locator('.pi-living-card-status')
        .allTextContents()
        .catch(() => []),
    );
    await page.screenshot({ path: join(out, 'error.png'), scale: 'css' }).catch(() => {});
  }
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
