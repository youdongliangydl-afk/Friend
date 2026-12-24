import { isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomInt, randomUUID } from 'node:crypto';
import { dirname, resolve, join, sep } from 'node:path';
import assert from 'node:assert/strict';

assert.ok(process.argv.includes('--live') && process.argv[2] && process.argv[2] !== '--live');
const exe = process.argv[2] === 'dev' ? undefined : resolve(process.argv[2]);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-ptc');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json'),
);
const result = { sourceSha256, passed: false, checks: [] };
const cl = await isolatedApp(undefined, exe, { live: true });
let page;
try {
  ({ page } = await cl.launch());
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const rows = (id) => page.evaluate((id) => window.friendPi.trajectory(id), id);
  const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
  const shot = (name) =>
    page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  async function newSession() {
    const old = new Set((await snapshot()).sessions.map((s) => s.id));
    await page.keyboard.press('Meta+n');
    const id = await eventually(
      async () => (await snapshot()).sessions.find((s) => !old.has(s.id))?.id,
      'new chat',
    );
    await page.locator('[data-visible-session="' + id + '"]').waitFor();
    const s = (await view(id)).session;
    assert.equal(s.agentMode, 'ptc');
    assert.ok(resolve(s.workspace).startsWith(resolve(cl.root) + sep));
    return s;
  }
  async function send(prompt) {
    await box().fill(prompt);
    await box().press('Enter');
  }
  await box().waitFor();
  const batch = await newSession();
  const unique = [randomInt(100, 1000), randomInt(1000, 2000), randomInt(2000, 3000)];
  const sum = unique.reduce((a, b) => a + b, 0);
  writeFileSync(join(batch.workspace, 'east.json'), JSON.stringify([unique[0], unique[1], unique[0]]));
  writeFileSync(join(batch.workspace, 'west.json'), JSON.stringify([unique[1], unique[2]]));
  await send(
    '请在一次 codemode 调用内用 tools.read 分别读取 east.json、west.json 两个数字数组。读取值是 JSON 字符串，先解析取 content，再解析数组。两个数组有相同数字，请先展开合并为一个数组，再对整个数组用 new Set 去除所有重复数字，然后对唯一数字求和。沙箱只返回最终总和，对话也只回复总和。不要调用外部工具，不写入、不运行命令、不联网。',
  );
  const answer = await eventually(
    async () => {
      const v = await view(batch.id);
      assert.ok(!v.pending.length && v.session.status !== 'failed');
      return v.session.status === 'idle' && v.messages.at(-1)?.role === 'assistant' && v.messages.at(-1).text;
    },
    'PTC answer',
    75000,
  );
  const calls = (await view(batch.id)).messages.filter((m) => m.role === 'tool');
  result.batchTools = calls.map((m) => m.tool);
  result.aggregate = {
    input: unique,
    expected: sum,
    observed: answer.match(/\d+/g),
    receipt: calls.at(-1)?.text.match(/\d+/g)?.slice(-8),
  };
  assert.ok(calls.length && calls.every((m) => m.tool === 'codemode'));
  assert.ok(calls.at(-1).text.includes(String(sum)) && answer.includes(String(sum)));
  const nested = (await rows(batch.id)).filter((r) => r.depth === 1 && !r.error && r.label === 'read');
  assert.equal(nested.length, 2);
  await tab('轨迹');
  await page.locator('.pi-trace-row').filter({ hasText: 'read' }).nth(1).waitFor();
  await shot('01-ptc');
  const subcalls = page.getByRole('button', { name: '子调用', exact: true });
  await subcalls.click();
  assert.equal(await page.locator('.pi-trace-row.is-nested').count(), 0);
  assert.equal(
    await page.locator('.pi-trace-row.is-tool').filter({ hasText: 'codemode' }).count(),
    calls.length,
  );
  await subcalls.click();
  assert.equal(await page.locator('.pi-trace-row.is-nested').count(), 2);
  result.checks.push(
    '新建 PTC 会话用原生 codemode 读取两份随机数据并去重求和，工具回执和回答与独立计算一致，轨迹可查看两次内部读取',
  );
  await tab('对话');
  const parent = await newSession();
  const token = 'LEAF-' + randomUUID().slice(0, 8);
  writeFileSync(join(parent.workspace, 'check.txt'), token);
  await send(
    '请只调用一次 spawn_agent 派发一项后台任务，让子 Agent 只调用 read 读取工作区的 check.txt 并原样回复文件中的校验码，不用别的工具。你自己不要读文件，不要调用 wait_agent 或其他工具。派发后本轮立即只回复「已派发」。等之后收到子任务自动汇报时再向我原样转达校验码。',
  );
  const id = await eventually(
    async () => (await snapshot()).sessions.find((s) => s.parentId === parent.id)?.id,
    'child',
    65000,
  );
  const state = await eventually(
    async () => {
      const p = await view(parent.id),
        c = await view(id);
      assert.ok(!p.pending.length && p.session.status !== 'failed' && c.session.status !== 'failed');
      if (c.pending.length) {
        for (const a of c.pending) {
          assert.ok(
            a.kind === 'approval' &&
              a.tool === 'read' &&
              /check\.txt/.test(a.target || a.detail || a.title || ''),
          );
          if (p.session.status !== 'idle') continue;
          const value =
            (a.options || []).find((v) => /一次|本次|仅/.test(v) && !/拒绝|不允许/.test(v)) ?? true;
          await page.evaluate((payload) => window.friendPi.act(payload), {
            type: 'answer',
            id,
            requestId: a.id,
            value,
          });
        }
      }
      result.progress = {
        parentTools: p.messages.filter((m) => m.tool).map((m) => m.tool),
        childTools: c.messages.filter((m) => m.tool).map((m) => m.tool),
        replies: p.messages.filter((m) => m.role === 'assistant' && m.text).length,
      };
      return (
        c.session.status === 'idle' &&
        p.session.status === 'idle' &&
        p.messages.at(-1)?.role === 'assistant' &&
        p.messages.at(-1).text.includes(token) &&
        p
      );
    },
    'automatic report',
    90000,
  );
  assert.equal(state.messages.filter((m) => m.role === 'user').length, 1);
  assert.deepEqual(result.progress.parentTools, ['spawn_agent']);
  assert.deepEqual(result.progress.childTools, ['read']);
  assert.ok(result.progress.replies >= 2);
  await shot('02-return');
  await tab('轨迹');
  await page
    .getByRole('button', { name: /下钻子任务/ })
    .first()
    .click();
  await page.locator('.pi-trace-row').filter({ hasText: 'read' }).first().waitFor();
  await shot('03-child-trace');
  await page.getByRole('button', { name: '返回上一层', exact: true }).click();
  await page
    .getByRole('button', { name: /下钻子任务/ })
    .first()
    .waitFor();
  result.checks.push(
    '主会话未等待，子任务只读一次随机校验码，父会话自动追加准确汇报。用户消息仍为一条，轨迹可以进入子任务并返回',
  );
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.line = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-ptc-trace-live.mjs:'))
    ?.split('mjs:')
    .pop();
  process.exitCode = 1;
  if (page) await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(result);
  await cl.close();
}
