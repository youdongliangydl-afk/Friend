// Deliberately wrong but runnable cards. The test provider fixes the mistake only
// if Pi receives a specific refusal. No malformed version may reach the renderer.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, tool, toolNames } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'audit');
mkdirSync(out, { recursive: true });
const cards = {
  equation: '如何计算传动比？',
  speed: '请做一个可以调踏频和轮周的速度卡，前盘42齿，后飞轮28齿，单位用km/h。',
  missing: '给我一个温度换算器。',
};
function scene(id, correct) {
  const equation =
    id === 'equation' ? (correct ? '42 ÷ 14 = 3.000' : '14 ÷ 42 = 3.000') : '前盘 42 齿，后飞轮 28 齿';
  if (id === 'missing') return { title: '温度', html: '<output>摄氏 20°</output>' };
  const factor = id === 'speed' && !correct ? '/60' : '*60/1000';
  return {
    title: id === 'equation' ? '传动比' : '车速',
    html:
      '<h3>' +
      equation +
      '</h3><label>踏频 <input id="rpm" type="range" min="40" max="120" value="60"></label>' +
      '<label>轮周 <select id="wheel"><option>2.1</option><option>2.4</option></select></label>' +
      '<p id="value"></p><script>let rpm=document.querySelector("#rpm"), wheel=document.querySelector("#wheel");function update(){document.querySelector("#value").textContent=(rpm.value*wheel.value*' +
      (id === 'equation' ? '3' : '1.5') +
      factor +
      ').toFixed(2)+" km/h"} rpm.oninput=wheel.onchange=update;update()</script>',
  };
}
const proof = { passed: false, checks: [], reviews: [], failures: [] };
const server = await fixture((body) => {
  const last = lastUser(body);
  if (body.messages[0].content.startsWith('你是 Friend 交互视图的独立核验员')) {
    assert.deepEqual(toolNames(body), []);
    if (JSON.parse(last).blind) return JSON.stringify({ values: [] });
    const { samples, question } = JSON.parse(last);
    const id = Object.keys(cards).find((k) => question.includes(cards[k]));
    assert(id, '缺少用户目标 ' + question.slice(0, 120));
    if (id === 'missing') return 'Just trust me';
    assert.equal(samples.length, 3);
    assert.notEqual(samples[0].text, samples[1].text);
    assert.notEqual(samples[1].text, samples[2].text);
    proof.reviews.push({ id, samples });
    if (id === 'speed' && samples[0].text.includes('3.15 km/h'))
      return JSON.stringify({
        verdict: 'pass', // Deliberately wrong verdict. Numeric evidence takes precedence.
        comparisons: [{ sample: 0, shown: '3.15', expected: 11.34, unit: 'km/h' }],
        observed: '3.15 km/h',
        checks: ['车速单位有误，米每秒误标成千米每小时。应为 11.34 km/h。'],
      });
    const observed = id === 'equation' ? '42 ÷ 14 = 3.000' : '11.34 km/h';
    assert(samples[0].text.includes(observed));
    const comparisons = (id === 'equation' ? [22.68, 30.24, 34.56] : [11.34, 15.12, 17.28]).map(
      (expected, sample) => ({ sample, shown: String(expected), expected, unit: 'km/h' }),
    );
    return JSON.stringify({
      verdict: 'pass',
      comparisons,
      observed,
      checks: ['初值和两次控件变更的读数符合换算关系。'],
    });
  }
  const id = Object.keys(cards).find((k) => last.includes(cards[k]));
  assert(id);
  const latest = body.messages.at(-1);
  if (latest.role !== 'tool') return tool('show_widget', scene(id, false), id + '-bad');
  if (latest.tool_call_id === id + '-bad' && id !== 'missing') {
    assert.match(latest.content, id === 'equation' ? /0\.333/ : /11\.34/);
    proof.failures.push(latest.content);
    return tool('show_widget', scene(id, true), id + '-fixed');
  }
  return '演示已生成。';
});
const client = await isolatedApp(server, process.argv[2], { hidden: true });
try {
  const { page } = await client.launch();
  const snap = () => page.evaluate(() => window.friendPi.snapshot());
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { nextSentence: false, nextStepCard: false } } }),
  );
  const session = await eventually(
    async () => (await snap()).sessions.find((s) => s.kind === 'chat'),
    '无普通会话',
  );
  const view = () => page.evaluate((id) => window.friendPi.view(id), session.id);
  const field = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  for (const [id, prompt] of Object.entries(cards)) {
    const n = (await view()).messages.length;
    await field.fill(prompt);
    await field.press('Enter');
    const result = await eventually(
      async () => {
        const v = await view();
        assert.notEqual(v.session.status, 'failed', v.session.error);
        return v.messages.length > n && v.session.status === 'idle' && v;
      },
      id + ' 未结束',
      35000,
    );
    const turns = result.messages.slice(n).filter((m) => m.tool === 'show_widget');
    assert.equal(turns.filter((m) => m.widget).length, 1, JSON.stringify(turns.map((m) => m.text)));
    const card = turns.at(-1);
    const review = card.widgetReview;
    assert.equal(review.status, id === 'missing' ? 'limited' : 'checked');
    assert.equal(review.attempts, id === 'missing' ? 1 : 2);
    if (id !== 'missing') {
      assert(turns[0].error && !turns[0].widget);
      assert.equal(review.samples, 3);
    }
    const visible = page.locator('.pi-living-card');
    await eventually(async () => (await visible.count()) === proof.checks.length + 1, '卡片重复');
    const renderedReview = visible.last().locator('[data-widget-review]');
    await renderedReview.waitFor();
    if (review.findings.length || review.visual?.findings.length)
      await renderedReview.locator('summary').click();
    else
      assert.equal(await renderedReview.locator('summary').count(), 0);
    await visible.last().screenshot({ path: join(out, id + '.png'), scale: 'css' });
    proof.checks.push({ id, review });
    console.log('PASS', id, review.status, review.samples, review.attempts);
  }
  assert.equal(proof.reviews.length, 3);
  assert.equal(proof.failures.length, 2);
  assert.deepEqual(server.errors, []);
  proof.passed = true;
} finally {
  if (!proof.passed)
    console.log(
      'fixture',
      server.errors.map((e) => e.slice(0, 220)),
    );
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
