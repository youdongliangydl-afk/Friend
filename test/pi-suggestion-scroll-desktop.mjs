import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deferred, eventually, fixture, isolatedApp, model, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const { sourceSha256 } = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
  ),
);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'suggestion-scroll');
mkdirSync(out, { recursive: true });
const proof = { passed: false, sourceSha256, errors: [], positions: [] };
const gates = [deferred(), deferred(), deferred()];
const answer =
  '读书会将在本周末进行讨论。\n\n' +
  Array.from(
    { length: 16 },
    (_, i) => '第 ' + (i + 1) + ' 组已核对书目、参与人数、导读安排和负责人员。',
  ).join('\n\n') +
  '\n\n你需要按时间还是按负责人整理？';
const server = await fixture(
  () => answer,
  model,
  (body, i) => ({
    hold: gates[i].promise,
    content: JSON.stringify({
      sentence: '请标注需要联系的负责人和时间。',
      card: {
        question: '用哪种方式整理？',
        options: [
          '按时间整理，优先说明最早开始的讨论小组',
          '按负责人整理，列出各组待办',
          '只看还没有完成的部分',
        ],
      },
    }),
  }),
);
const client = await isolatedApp(server, exe);
let page;
const b = (name) => page.getByRole('button', { name, exact: true });
const chat = () => page.locator('.pi-chat-area').first();
const scroll = () => chat().locator('.pi-chat-scroll');
const card = () => chat().locator('.pi-next-step');
const shot = (name) =>
  page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
const gap = () => scroll().evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
async function submit(i) {
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('帮我核对第 ' + (i + 1) + ' 轮各小组读书会准备情况。');
  await input.press('Enter');
  await eventually(() => server.suggestions.length === i + 1, '未产生后续建议', 25000);
  await eventually(async () => (await gap()) < 3, '回复结束后没有固定在底部');
}
async function inspect(name) {
  await card().waitFor();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  const state = await chat().evaluate((el) => {
    const scroller = el.querySelector('.pi-chat-scroll');
    const viewport = scroller.getBoundingClientRect();
    const item = el.querySelector('.pi-next-step').getBoundingClientRect();
    const controls = el.querySelector('.pi-composer').getBoundingClientRect();
    const choices = Array.from(el.querySelectorAll('.pi-next-step > div button'));
    const clickable = choices.filter((choice) => {
      const { x, y, width, height } = choice.getBoundingClientRect();
      return choice.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    return {
      clickable: clickable.length,
      gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      scrollTop: scroller.scrollTop,
      viewTop: viewport.top,
      viewBottom: Math.min(controls.top, viewport.bottom),
      cardTop: item.top,
      cardBottom: item.bottom,
    };
  });
  proof.positions.push({ name, ...state });
  await shot(name);
  return state;
}
try {
  const state = await client.launch();
  page = state.page;
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await b('设置').waitFor();
  await state.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 620));
  await submit(0);
  gates[0].resolve();
  const first = await inspect('01-pinned');
  assert.equal(first.clickable, 3);
  assert.ok(
    first.gap < 3 && first.cardBottom <= first.viewBottom && first.cardTop >= first.viewTop,
    '建议卡片被输入框遮挡 ' + JSON.stringify(first),
  );
  await b('关闭本轮建议').click();
  await submit(1);
  const manual = await scroll().evaluate((node) => {
    node.scrollTop = 120;
    return node.scrollTop;
  });
  await b('回到最新消息').waitFor();
  gates[1].resolve();
  const away = await inspect('02-reading');
  assert.ok(
    Math.abs(away.scrollTop - manual) < 2 && away.cardTop > away.viewBottom,
    '上翻后被新卡片抢走位置',
  );
  await b('回到最新消息').click();
  const back = await inspect('03-back');
  assert.equal(back.clickable, 3);
  assert.ok(back.gap < 3 && back.cardBottom <= back.viewBottom && back.cardTop >= back.viewTop);
  await b('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  if (await b('收起工作台抽屉').isVisible()) await b('关闭我的事项').click();
  await submit(2);
  gates[2].resolve();
  const bunny = await inspect('04-bunny');
  assert.equal(bunny.clickable, 3);
  assert.ok(bunny.gap < 3 && bunny.cardBottom <= bunny.viewBottom && bunny.cardTop >= bunny.viewTop);
  await state.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 720));
  await page.waitForFunction(() => window.innerWidth >= 1200);
  if (!(await b('关闭我的事项').isVisible())) await b('我的事项').click();
  await b('关闭我的事项').waitFor();
  const docked = await inspect('05-docked');
  assert.equal(docked.clickable, 3);
  assert.ok(docked.cardBottom <= docked.viewBottom && docked.cardTop >= docked.viewTop);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS visible suggestions, reading history, jump to end and assistant layout', proof.positions);
} finally {
  gates.forEach((g) => g.resolve());
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
