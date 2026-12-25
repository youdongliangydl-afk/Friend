// Real native Pi settlement with a controlled provider. A valid short answer
// must not cause a second turn, and a repair must never replay side effects.
import { strict as assert } from 'node:assert';
import { existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'delivery-check');
mkdirSync(out, { recursive: true });
const sourceSha256 = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
  ),
).sourceSha256;
const report = { sourceSha256, passed: false, checks: [], reviews: [], errors: [] };
const parent = '把四月和五月分派给两个子任务，等双方交回后给我月份编号和合计。';
const missing = '两份计数一致，下面将直接汇总。';
const final = '四月 MAPLE-847，五月 PINE-364，合计 7 项。';
const children = [];
let scenario = 'collect',
  steps = 0,
  repairs = 0;
const server = await fixture(
  (body) => {
    const user = lastUser(body);
    if (user === '四月核对') return '四月 MAPLE-847 共 3 项';
    if (user === '五月核对') return '五月 PINE-364 共 4 项';
    if (user.includes('交付检查发现')) {
      repairs++;
      if (scenario === 'collect') {
        assert(user.includes(parent));
        assert(user.includes('MAPLE-847') && user.includes('PINE-364'));
      }
      if (scenario === 'repeat') return missing;
      if (scenario === 'effect')
        return tool('write', { path: 'should-not-exist.txt', content: 'duplicate' }, 'forbidden');
      return final;
    }
    if (scenario !== 'collect') {
      if (steps++ < 4) return tool('read', { path: 'fact.txt' }, scenario + steps);
      return scenario === 'short' ? '7' : missing;
    }
    const tail = body.messages.at(-1);
    if (tail.role !== 'tool') return tool('spawn_agent', { title: '四月', prompt: '四月核对' }, 'april');
    const data = JSON.parse(tail.content);
    if (tail.tool_call_id === 'april' || tail.tool_call_id === 'may') children.push(data.id);
    if (tail.tool_call_id === 'april') return tool('spawn_agent', { title: '五月', prompt: '五月核对' }, 'may');
    if (tail.tool_call_id === 'may')
      return tool('list_agents', { waitForAll: children, collectReady: true }, 'collect');
    assert.equal(data.receipts.length, 2);
    return missing;
  },
  undefined,
  undefined,
  async (body) => {
    assert.equal(toolNames(body).length, 0);
    const obj = JSON.parse(lastUser(body));
    report.reviews.push({ scenario, answer: obj.answer, results: obj.results.length });
    if (scenario === 'collect') {
      assert.equal(obj.request, parent);
      assert.equal(obj.results.length, 2);
    }
    if (scenario === 'short') return JSON.stringify({ status: 'complete', quote: '' });
    if (scenario === 'unknown') return JSON.stringify({ status: 'missing', quote: '虚构的答复' });
    return JSON.stringify(
      obj.answer === missing
        ? { status: 'missing', quote: '下面将直接汇总' }
        : { status: 'complete', quote: '' },
    );
  },
);
const client = await isolatedApp(server, exe, { hidden: true });
let page;
try {
  ({ page } = await client.launch());
  const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
  await act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } });
  const snap = () => page.evaluate(() => window.friendPi.snapshot());
  async function exercise(name, text, mode = 'ptc') {
    scenario = name;
    steps = 0;
    const { id } = await act({ type: 'new', title: '交付验收 ' + name });
    await act({ type: 'agentMode', op: 'switch', id, mode });
    const s = (await snap()).sessions.find((s) => s.id === id);
    writeFileSync(join(s.workspace, 'fact.txt'), '7');
    await act({ type: 'send', id, text, mode: 'followUp' });
    const v = await eventually(
      async () => {
        if (server.errors.length) throw Error(server.errors.join(' '));
        const v = await page.evaluate((id) => window.friendPi.view(id), id);
        if (v.pending.length) throw Error('意外触发了权限申请');
        return v.messages.length > 1 && ['idle', 'failed', 'interrupted'].includes(v.session.status) && v;
      },
      '未结束 ' + name,
      30000,
    );
    assert.equal(v.messages.filter((m) => m.role === 'user').length, 1);
    assert(!existsSync(join(s.workspace, 'should-not-exist.txt')));
    return v;
  }
  const collected = await exercise('collect', parent);
  assert.equal(collected.messages.at(-1).text, final);
  assert.equal(collected.session.status, 'idle');
  assert.equal(children.length, 2);
  assert.equal(repairs, 1);
  assert.equal(report.reviews.length, 2);
  assert.deepEqual(
    collected.messages.filter((m) => m.tool).map((m) => m.tool),
    ['spawn_agent', 'spawn_agent', 'list_agents'],
  );
  report.checks.push('两份回执到齐后只给进度预告，Pi 在本轮补齐结果，不重复派发');
  await page
    .locator('[data-session-id="' + collected.session.id + '"] button')
    .first()
    .click();
  await page.getByText(final, { exact: true }).first().waitFor();
  await page.screenshot({ path: join(out, 'corrected.png'), scale: 'css' });
  const short = await exercise('short', '核对四次后只回答一个数字', 'standard');
  assert.equal(short.messages.at(-1).text, '7');
  assert.equal(repairs, 1);
  const unknown = await exercise('unknown', '核对后汇总');
  assert.equal(unknown.session.status, 'idle');
  assert.equal(repairs, 1);
  report.checks.push('简短结果及缺乏原文证据的审阅不触发补答');
  const replay = await exercise('repeat', '汇总结果');
  assert.equal(replay.session.status, 'failed');
  assert.equal(repairs, 2);
  report.checks.push('补答仍缺结果时明确失败，不无限循环');
  const blocked = await exercise('effect', '汇总，不写文件', 'standard');
  assert.equal(repairs, 3);
  assert.ok(['interrupted', 'failed'].includes(blocked.session.status));
  report.checks.push('补答期间再次写入被拦截，无文件副作用');
  assert.deepEqual(server.errors, []);
  report.passed = true;
  console.log('PASS', report.checks);
} finally {
  if (!report.passed && page)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  report.errors.push(...server.errors.map((e) => String(e).slice(0, 145)));
  writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2));
  await client.close();
  await server.close();
}
