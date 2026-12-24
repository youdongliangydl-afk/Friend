import { isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomInt } from 'node:crypto';

const arg = process.argv[2];
assert.ok(process.argv.includes('--live'), '仅支持 --live 真实模型');
assert.ok(
  arg === 'dev' || isAbsolute(arg ?? ''),
  '用法：node test/pi-capability-panel-live.mjs dev|<App可执行文件绝对路径> --live',
);
const exe = arg === 'dev' ? undefined : resolve(arg);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-panel');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
    'utf8',
  ),
);
const result = { sourceSha256, passed: false, checks: [], screenshots: [] };
const check = (t) => result.checks.push(t);
const capId = 'quote-price';
const v1Prompt =
  '请在创造模式用带 panel 的 define_capability 创建可操作的「报价计算」能力，ID 为 quote-price。逻辑和测试由你自行编写。它接收两个数字输入：数量(quantity)、单价(price)，返回两者乘积。面板标题「报价计算」，两个输入框标签分别为「数量」「单价」，默认值 3 和 5，提交按钮「计算报价」，结果以数字展示。只使用能力相关工具，不要使用终端、写本地文件或联网。';
const v2Prompt =
  '请修订刚才同一个 quote-price 能力到版本 2：每件加 2 元包装费，即按 数量×(单价+2) 计算，提交按钮改为「重新报价」，面板字段与标签保持不变。逻辑和测试同样由你更新，不要使用终端、写本地文件或联网。';

let cl, page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const panel = () => page.locator('[role="region"][aria-label="能力工作台"]:visible').first();
const openBtn = () => page.locator('button[aria-label="打开能力面板"]:visible').first();
const closeBtn = () => page.locator('button[aria-label="关闭能力面板"]:visible').first();
const cap = async () => (await snapshot()).capabilities?.find((c) => c.id === capId);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name), scale: 'css' });
  result.screenshots.push(name);
};
const send = async (id, text) => {
  const offset = (await view(id)).messages.length;
  await box().fill(text);
  await box().press('Enter');
  return eventually(
    async () => {
      const v = await view(id);
      assert.ok(!v.pending?.length && v.session.status !== 'failed', '出现未请求的授权或对话失败');
      return (
        v.session.status === 'idle' &&
        v.messages.slice(offset).findLast((m) => m.role === 'assistant' && m.text)?.text
      );
    },
    '等待真实模型回复',
    120000,
  );
};
const openPanel = async () => {
  await openBtn().waitFor();
  await openBtn().click();
  await panel().waitFor();
  return panel();
};
const closePanel = async () => {
  await closeBtn().waitFor();
  await closeBtn().click();
  await eventually(async () => (await panel().count()) === 0, '能力面板未关闭');
};
const expectNumber = async (region, expected, msg) => {
  await eventually(
    async () => {
      const text = await region
        .locator('.capability-panel-result > .capability-panel-number, .capability-panel-result > pre')
        .first()
        .textContent();
      return Number(text?.trim()) === expected;
    },
    msg,
    15000,
  );
};

try {
  cl = await isolatedApp(undefined, exe, { live: true });
  ({ page } = await cl.launch());
  await box().waitFor();
  const before = new Set((await snapshot()).sessions.map((s) => s.id));
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const id = await eventually(
    async () => (await snapshot()).sessions.find((s) => s.kind === 'chat' && !before.has(s.id))?.id,
    '新会话未创建',
  );
  const row = page.locator(`[data-session-id="${id}"]`);
  if (!(await row.locator('button[aria-current="true"]').count()))
    await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
  const picker = page.locator('[aria-label="切换会话模式"]:visible, [title="切换会话模式"]:visible').first();
  await picker.waitFor();
  await picker.click();
  await page.getByRole('option', { name: /创造模式/ }).click();
  await eventually(async () => (await view(id)).session.agentMode === 'create', '未切到创造模式');

  await send(id, v1Prompt);
  await eventually(async () => (await cap())?.version === 1, 'quote-price 版本 1 未保存', 30000);
  const msgs1 = (await view(id)).messages;
  assert.ok(
    msgs1.some((m) => m.tool === 'define_capability' && !m.error),
    '未真实执行 define_capability',
  );
  check('创造模式真实模型创建带 panel 的 quote-price 版本 1');
  const p1 = await openPanel();
  const q1 = p1.getByLabel('数量', { exact: true });
  const pr1 = p1.getByLabel('单价', { exact: true });
  await q1.waitFor();
  await pr1.waitFor();
  assert.equal(await q1.inputValue(), '3');
  assert.equal(await pr1.inputValue(), '5');
  await p1.getByRole('button', { name: '计算报价', exact: true }).click();
  await expectNumber(p1, 15, '默认 3×5 结果未显示 15');
  await shot('01-v1-panel.png');
  check('能力工作台输入默认 3/5，点击「计算报价」得到 15');
  await closePanel();

  await send(id, v2Prompt);
  await eventually(async () => (await cap())?.version === 2, 'quote-price 版本 2 未保存', 30000);
  check('同一会话修订为版本 2');
  const p2 = await openPanel();
  const q2 = p2.getByLabel('数量', { exact: true });
  const pr2 = p2.getByLabel('单价', { exact: true });
  await q2.waitFor();
  assert.equal(await pr2.inputValue(), '5');
  assert.equal(await p2.getByRole('button', { name: '计算报价', exact: true }).count(), 0, '旧按钮未替换');
  const qty = randomInt(2, 10);
  const price = randomInt(6, 20);
  await q2.fill(String(qty));
  await pr2.fill(String(price));
  const submit2 = p2.getByRole('button', { name: '重新报价', exact: true });
  await submit2.click();
  await expectNumber(p2, qty * (price + 2), `版本 2 未显示 ${qty}×(${price}+2)`);
  await shot('02-v2-panel.png');
  await closePanel();
  check(`版本 2「重新报价」随机 ${qty}/${price} 得 ${qty * (price + 2)}`);
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.message = e.message;
  result.at = String(e.stack ?? '')
    .split('\n')
    .find((s) => s.includes('pi-capability-panel-live.mjs:'))
    ?.split('mjs:')
    .pop();
  if (page) await shot('failure.png').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(result);
  if (cl) await cl.close();
}
