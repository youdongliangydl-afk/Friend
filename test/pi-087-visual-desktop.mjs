// Actual Chromium layout/bitmap capture. The scripted text provider cannot
// read private image markers, so it must never be reported as visual evidence.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
  toolText,
} from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'visual-review');
mkdirSync(out, { recursive: true });
const sourceSha256 = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
  ),
).sourceSha256;
const report = { passed: false, sourceSha256, checks: [], images: [], errors: [] };
const fitHTML =
  '<section>一张图</section><svg width="240" height="140" viewBox="0 0 240 140"><circle cx="225" cy="70" r="34" fill="blue"/></svg>';
const cases = [
  [
    '窄屏裁切',
    '<style>@media (max-width:400px){#box{width:32px;overflow:hidden;white-space:nowrap}}</style><div id="box">这是一条不能截断的关键标注</div>',
    /360 px.*裁切/,
  ],
  [
    '控件遮挡',
    '<div style="position:relative;height:92px"><button style="position:absolute;left:12px">调节高度</button><button style="position:absolute;left:14px">旋转图形</button></div>',
    /按钮互相覆盖/,
  ],
  [
    '图形重叠',
    '<svg width="240" height="80"><text x="20" y="30">收入</text><text x="22" y="31">支出</text></svg>',
    /文字重叠/,
  ],
  [
    '圆形边缘被截断',
    '<svg width="340" height="180"><circle cx="250" cy="100" r="98" fill="none" stroke="black" /></svg>',
    /circle.*被裁切/,
  ],
  [
    '图形遮挡文字',
    '<svg viewBox="0 0 240 80"><text x="50" y="37">角度</text><g transform="translate(59,32) rotate(-30)"><rect x="-16" y="-11" width="32" height="22" fill="blue"/></g></svg>',
    /角度.*遮挡/,
  ],
  ['画布空白', '<canvas width="280" height="100"></canvas>', /空白/],
  [
    '脚本异常',
    '<div>图形加载中</div><script>document.getElementById("absent").value=1</script>',
    /沙箱报错.*null/,
  ],
  [
    '交互后重叠',
    '<input id="v" type="range" oninput="document.getElementById(\'label\').setAttribute(\'x\',20)"><svg width="240" height="70"><text x="18" y="26">初始</text><text id="label" x="160" y="26">结果</text></svg>',
    /文字重叠/,
  ],
  [
    '切换一组档位按钮后重叠',
    '<div><button class="on">档 1</button><button onclick="document.getElementById(\'second\').setAttribute(\'x\',20)">档 2</button></div><svg width="240" height="70"><text x="18" y="26">结果甲</text><text id="second" x="160" y="26">结果乙</text></svg>',
    /文字重叠/,
  ],
  [
    '倾角标签和三角形边线均联动但角度不符',
    '<input id="s" type="range" min="30" max="80" value="30" oninput="document.getElementById(\'angle\').textContent=this.value+\'°\';document.getElementById(\'face\').setAttribute(\'points\',\'10,170 310,170 310,\'+(170-2*this.value))"><svg viewBox="0 0 320 180" width="320" height="180"><polygon id="face" points="10,170 310,170 310,110" fill="#ddd"/><text id="angle" x="62" y="168" font-size="10">30°</text></svg>',
    /三角形同一顶点.*画面边线实测/,
  ],
];
const corrected =
  '<div style="padding:12px"><h3>核对完毕</h3><svg width="260" height="90"><rect width="230" height="80" fill="white"/><text x="18" y="35" stroke="white">收入</text><text x="18" y="35">收入</text><text x="150" y="35">支出</text><rect width="230" height="80" fill="blue" opacity="0.15"/></svg></div>';
let index = 0,
  issue;
const server = await fixture(
  (body) => {
    if (index === cases.length) {
      if (body.messages[0].content.startsWith('你是 Friend 交互视图的独立核验员'))
        return JSON.stringify({ observed: '一张图', comparisons: [], verdict: 'pass', checks: ['图形完整'] });
      if (body.messages.at(-1).role === 'tool') return '绘图区已调整。';
      return tool('show_widget', { title: '自动适配', html: fitHTML }, 'fit');
    }
    const [label, html, expected] = cases[index];
    if (body.messages[0].content.startsWith('你是 Friend 交互视图的独立核验员')) {
      const arg = JSON.parse(lastUser(body));
      assert(!JSON.stringify(arg).includes('data:image'));
      return JSON.stringify({ observed: '核对完毕', comparisons: [], verdict: 'pass', checks: ['标题可见'] });
    }
    const last = body.messages.at(-1);
    if (last.role !== 'tool') return tool('show_widget', { title: label, html }, 'bad' + index);
    if (last.tool_call_id === 'bad' + index) {
      issue = toolText(body).at(-1);
      assert.match(issue, expected);
      return tool('show_widget', { title: label, html: corrected }, 'fixed' + index);
    }
    return '已修正。';
  },
  undefined,
  undefined,
  undefined,
  (body) => {
    assert.equal(toolNames(body).length, 0);
    const parts = body.messages.at(-1).content;
    const images = parts.filter((p) => p.type === 'image_url');
    assert.equal(images.length, 2);
    const picture = images[0].image_url.url;
    assert(picture.startsWith('data:image/jpeg;base64,/9j/'));
    assert(!parts[0].text.includes('marker'));
    report.images.push(images.map((p) => p.image_url.url.length));
    if (index === 0) {
      images.forEach((item, i) =>
        writeFileSync(
          join(out, 'render-' + i + '.jpg'),
          Buffer.from(item.image_url.url.split(',')[1], 'base64'),
        ),
      );
    }
    return JSON.stringify({
      frames: images.map(() => ({ marker: '0000', verdict: 'pass', observation: '看起来没有问题' })),
    });
  },
);
const client = await isolatedApp(server, exe, { hidden: true });
let page;
try {
  ({ page } = await client.launch());
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.waitFor();
  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } }),
  );
  const id = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find((s) => s.kind === 'chat').id;
  const view = () => page.evaluate((id) => window.friendPi.view(id), id);
  for (; index < cases.length; index++) {
    const [label] = cases[index];
    const n = (await view()).messages.length;
    issue = '';
    await input.fill(label);
    await input.press('Enter');
    const current = await eventually(
      async () => {
        if (server.errors.length) throw Error(String(server.errors[0]));
        const v = await view();
        if (v.session.status === 'failed') throw Error(v.session.error);
        return v.messages.length > n && v.session.status === 'idle' && v;
      },
      '未完成 ' + label,
      30000,
    );
    const attempts = current.messages.slice(n).filter((m) => m.tool === 'show_widget');
    assert.equal(attempts.length, 2);
    assert(attempts[0].error && !attempts[0].widget);
    const recovered = attempts[1];
    assert(recovered.widget && !recovered.error);
    assert.equal(recovered.widgetReview.attempts, 2);
    assert.deepEqual(recovered.widgetReview.visual.widths, [680, 360]);
    assert.equal(recovered.widgetReview.visual.status, 'layout');
    assert.equal(recovered.widgetReview.visual.frames, 0);
    assert(!JSON.stringify(current).includes('data:image/jpeg'));
    assert.equal(report.images.length, index + 1);
    report.checks.push({ label, issue, visual: recovered.widgetReview.visual });
    console.log('PASS', label);
  }
  const cards = page.locator('.pi-living-card[data-widget-id]');
  // Pi can report idle one render before React mounts the final card.
  await eventually(async () => (await cards.count()) === cases.length, '未显示所有已恢复的卡片');
  assert.equal(await cards.count(), cases.length);
  await cards.last().locator('[data-widget-review] summary').click();
  await cards.last().screenshot({ path: join(out, 'recovered.png'), scale: 'css' });
  const start = (await view()).messages.length;
  await input.fill('显示完整圆形，确认可视范围');
  await input.press('Enter');
  const fitted = await eventually(
    async () => {
      const now = await view();
      if (now.session.status !== 'idle' || now.messages.length <= start) return;
      return now.messages.slice(start).find((m) => m.tool === 'show_widget');
    },
    '未得到自动修正的卡片',
    30000,
  );
  assert(fitted.widget && !fitted.error, fitted.text);
  assert.equal(fitted.widgetReview.attempts, 1);
  assert.notEqual(fitted.widget.html, fitHTML);
  assert.equal(fitted.widget.html.replace(/viewBox="[^"]*"/, 'viewBox="0 0 240 140"'), fitHTML);
  await eventually(async () => (await cards.count()) === cases.length + 1, '等待适配后的渲染');
  const card = cards.last();
  const bounds = await card
    .frameLocator('iframe')
    .locator('circle')
    .evaluate((el) => {
      const outer = el.ownerSVGElement.getBoundingClientRect(),
        inner = el.getBoundingClientRect();
      return [
        inner.left - outer.left,
        outer.right - inner.right,
        inner.top - outer.top,
        outer.bottom - inner.bottom,
      ];
    });
  assert(
    bounds.every((n) => n > 0),
    JSON.stringify(bounds),
  );
  report.fit = { bounds, attempts: fitted.widgetReview.attempts };
  await card.screenshot({ path: join(out, 'auto-fit.png'), scale: 'css' });
  console.log('PASS 只调整绘图区并复查，一次工具调用交付完整图形');
  assert.deepEqual(server.errors, []);
  report.passed = true;
} finally {
  if (!report.passed && page)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  report.errors.push(...server.errors.map((e) => String(e).slice(0, 170)));
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
