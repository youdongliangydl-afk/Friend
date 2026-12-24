// Opt-in. Use the actual configured model and isolated applications with synthetic project files.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
assert.ok(process.argv[2] && process.argv.includes('--live'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'real-visuals');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
    'utf8',
  ),
);
const client = await isolatedApp(undefined, exe, { live: true });
const run = {
  passed: false,
  sourceSha256,
  packaged: !!exe,
  checks: [],
  screenshots: [],
  errors: [],
  calls: {},
};
let page;
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
async function shot(name) {
  await page.screenshot({
    path: join(out, name + '.png'),
    scale: 'css',
    animations: 'disabled',
    mask: [page.locator('.pi-model-button')],
    maskColor: '#e8e8e8',
  });
  run.screenshots.push(name + '.png');
}
async function submit(id, question, scope) {
  await input().fill(question);
  await input().press('Enter');
  const v = await eventually(
    async () => {
      const v = await view(id);
      if (v.session.status === 'failed' || v.session.quota || v.pending.length)
        throw Error('执行中断或等待用户回应');
      return (
        v.session.status === 'idle' &&
        v.messages.some((m) => m.role === 'user' && m.text.includes(question.slice(0, 10))) &&
        v
      );
    },
    '等待模型完成超时',
    190000,
  );
  const tools = v.messages.filter((m) => m.role === 'tool');
  run.calls[scope] = tools.map((m) => ({ name: m.tool, error: !!m.error, summary: m.text.slice(0, 260) }));
  assert.equal(v.messages.filter((m) => m.role === 'user').length, 1);
  const card = tools.findLast((m) => m.tool === 'show_ui' && !m.error);
  assert.ok(card, '模型未成功调用 show_ui');
  assert.equal(v.messages.at(-1).role, 'assistant');
  return { tools, card: JSON.parse(card.text) };
}
try {
  const nonce = randomUUID().slice(0, 8);
  const inputRows = [
    ['松林', 87],
    ['青溪', 126],
    ['云谷', 95],
  ];

  ({ page } = await client.launch());
  page.on('pageerror', (e) => run.errors.push(e.message));
  await input().waitFor();
  await act({ type: 'settings', patch: { desktop: { nextStepCard: false, nextSentence: false } } });
  const { id, workspace } = (await snap()).sessions.find((s) => s.kind === 'chat');
  assert.ok(workspace.startsWith(client.root + '/'));
  for (const [name, fee] of inputRows)
    writeFileSync(
      join(workspace, name + '.json'),
      JSON.stringify({ name, fee, unit: '元/月', batch: nonce }),
    );
  await page.locator('[data-visible-session="' + id + '"]').waitFor();
  const { tools, card } = await submit(
    id,
    '请先用 codemode 并行读取工作区的 松林.json、青溪.json、云谷.json 三个文件，提取各文件的 name、fee 和同一个 batch。随后直接用 show_ui 做两列交互对比表格，第一列是场地名，第二列是月租数字，单位元/月。文字结论注明最低月租和共同批号。只用这两个工具，不写文件。',
    'ordinary',
  );
  assert.ok(tools.every((t) => ['codemode', 'show_ui'].includes(t.tool)));
  assert.ok(tools.some((t) => t.tool === 'codemode' && !t.error && t.text.includes(nonce)));
  assert.ok((await view(id)).messages.at(-1).text.includes(nonce));
  assert.equal(card.kind, 'table');
  assert.deepEqual(card.rows.slice().sort(), inputRows.slice().sort());
  const table = page.locator('[data-generated-ui="table"]').last();
  await table.locator('[data-generated-view="bar"]').click();
  await table.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await shot('01-workspace');
  run.checks.push('真实主模型在 Pi 原生沙箱读取三份文件，批号和全部数据吻合，切换柱状图');
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('.pi-manager-chat').waitFor();
  const aid = (await snap()).assistantId;
  const calc = await submit(
    aid,
    '请现在在助理对话里直接调用一次 show_ui 创建可交互的读书会预算计算器，不要委派任务，不用其他工具。用一个滑块 people 控制参加人数，最少 10 人、最多 60 人、步长 1、初始 20 人。只展示一项指标「总预算」，等于固定场租 80 元加每人茶点 12 元，单位元，精确到整数。',
    'assistant',
  );
  assert.ok(calc.tools.every((t) => t.tool === 'show_ui'));
  assert.equal(calc.card.kind, 'calculator');
  const slider = page.locator('[data-generated-slider="people"]').last();
  const amount = page.locator('[data-generated-result="0"]').last();
  assert.match(await amount.innerText(), /320/);
  await slider.press('ArrowRight');
  await eventually(async () => /332/.test(await amount.innerText()), '滑块没有更新计算');
  await input().fill('保留草稿');
  await page.locator('[data-generated-draft]').last().click();
  assert.match(await input().inputValue(), /^保留草稿[\s\S]*332/);
  assert.equal((await view(aid)).messages.filter((m) => m.role === 'user').length, 1);
  await shot('02-calculator');
  run.checks.push('助理生成预算计算器，人数从 20 到 21 时结果从 320 到 332，保留草稿且未发送');
  assert.deepEqual(run.errors, []);
  run.passed = true;
  console.log('PASS real ordinary and assistant visual tools');
} catch (error) {
  run.errors.push(String(error.message).slice(0, 280));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(run, null, 2));
  await client.close();
}
