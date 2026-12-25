import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { patchWidgetScript } from '../src/pi/widget-script';
import { fitWidget } from '../src/pi/widget-fit';
import { createWidgetVerifier, readWidgetVerdict } from '../src/pi/widget-review';
import { inspectVisualResponse, measuredVectors, relationIssues, sampledAngleIssue } from '../src/pi/widget-visual';
import { editRejectedWidget, readWidget, widgetProbe } from '../src/pi/widget';
import { checkWidgetClaims, widgetClaims } from '../src/pi/widget-claims';
import { reviewNumber } from '../src/pi/widget-prediction';
import { printedProductIssue } from '../src/pi/widget-math';

const card = { title: '图形', html: '<svg viewBox="0 0 200 100"><circle cx="190" cy="80" r="30"/></svg>' };
const original = [0, 0, 200, 100];
const views = [680, 360].map((width, i) => ({
  width,
  issues: ['circle 超出画面'],
  warnings: [],
  drawing: [...original, 0, 0, i ? 220 : 210, 110],
}));
const samples = [{ control: '初始值', text: '演示' }];

test('independent directional constraints follow the actual (possibly mirrored) reference in each frame', () => {
  const frame = { width: 680, warnings: [], issues: [], image: { marker: '7921', jpeg: '', blank: false } };
  const line = (id: string, dx: number, dy: number) => ({ id, dx, dy, stroke: '' });
  const links = JSON.stringify({ links: [{ reference: 'track', arrow: 'motion', relation: 'alongUp', subject: '运动' }] });
  const check = (ax: number, ay: number, rx: number, ry: number) =>
    relationIssues(links, [{ ...frame, vectors: [line('motion', ax, ay)], references: [line('track', rx, ry)] }]);
  assert.equal(check(-51, -2, 90, -52).length, 1);
  assert.equal(check(51, -30, -90, 52).length, 0);
  assert.equal(check(-51, -30, 90, 52).length, 0);
  assert.equal(check(-51, -2, 90, 0).length, 0);
});

test('a drawn corner must disagree with a changing degree label in two comparable states', () => {
  const view = (shown: number, drawn: number, corner = 0, width = 680) => ({
    width, issues: [], warnings: [], angle: { corner, shown, drawn },
  });
  const first = view(31,20.63), second = view(50,29.24);
  const check = (next: typeof second, note = '') => sampledAngleIssue([first,next], '调节角度', note);
  assert.match(check(second)!, /31° 和 50°.*20\.63° 和 29\.24°/);
  assert.equal(check(view(50,50)), undefined);
  assert.equal(check(view(50,29.24,1)), undefined);
  assert.equal(check(view(50,29.24,0,360)), undefined);
  assert.equal(check(first), undefined);
  assert.equal(check(second, '示意图未按比例绘制'), undefined);
});

test('partial repairs replace exact disjoint spans on the current rejected card and validate the result', () => {
  const edit = (before: string, after: string) => ({ before, after });
  assert.equal(editRejectedWidget(card, '新版', [edit('190', '140'), edit('80', '70')])?.html,
    card.html.replace('190', '140').replace('80', '70'));
  assert.equal(editRejectedWidget(card, '新版', [edit('190', '160'), edit('90', '80')]), undefined);
  assert.equal(editRejectedWidget(card, '新版', [edit('0', '8')]), undefined);
});

test('fit only adjusts the numeric viewBox for a single bounded drawing using every state', () => {
  const probe = { views, samples };
  const fit = fitWidget(card, probe)!;
  assert(fit.html.endsWith('<circle cx="190" cy="80" r="30"/></svg>'));
  const [x, y, w, h] = fit.html
    .match(/viewBox="([^"]+)"/)![1]
    .split(' ')
    .map(Number);
  assert(x < 0 && y < 0 && w + x > 220 && y + h > 110);
  assert(Math.abs(w / h - 2) < 0.001);
  for (const html of [
    card.html + card.html,
    card.html.replace('<svg', '<svg preserveAspectRatio="xMidYMid slice"'),
    '<script>x()</script>' + card.html,
    '<svg></svg>',
  ])
    assert(!fitWidget({ ...card, html }, probe));
  for (const n of [NaN, Infinity, 1e10, 500, 0])
    assert(
      !fitWidget(
        card,
        widgetProbe({ views: [{ ...views[0], drawing: [...original, 0, 0, n, 100] }], samples }),
      ),
    );
  assert(!fitWidget(card, { views: views.map((v) => ({ ...v, issues: [] })), samples }));
});

test('a second sandbox run must retain controls and pass, and cannot substitute scripts', async () => {
  for (const ok of [false, true]) {
    let calls = 0;
    const verify = createWidgetVerifier({
      owner: () => 'turn-1',
      question: () => '',
      redact: (s) => s,
      probe: async (html) => {
        if (++calls === 1) return { views, samples };
        assert.equal(html, fitWidget(card, { views, samples })!.html);
        return {
          views: views.map((v) => ({ ...v, issues: [] })),
          samples: ok ? samples : [{ control: 'other', text: '演示' }],
        };
      },
      complete: async () => {
        throw Error('no model expected');
      },
    });
    const task = verify(card, new AbortController().signal);
    if (ok) {
      const result = await task;
      assert(result.fitted);
      assert.equal(result.review.status, 'limited');
    } else await assert.rejects(task, /超出画面/);
    assert.equal(calls, 2);
  }
});

test('a structured visual defect overrides an inconsistent pass verdict', () => {
  const frames = [{ marker: '7654', verdict: 'pass', observation: '箭头可见', defects: ['箭头方向反了'] }];
  const images = [{ marker: '7654', jpeg: '/9j/', blank: false }];
  const verdict = inspectVisualResponse(JSON.stringify({ frames }), images);
  assert.equal(verdict?.passed, false);
  assert.match(verdict!.fixes[0], /箭头方向/);
  assert(!inspectVisualResponse(JSON.stringify({ frames: [{ ...frames[0], defects: [{}] }] }), images));
});

test('a confirmed visible formula defect overrides pass, invented text cannot force a repair', () => {
  const checked = (quote: string) =>
    readWidgetVerdict(
      JSON.stringify({
        verdict: 'pass',
        checks: ['读数可见'],
        observed: '示例',
        comparisons: [],
        defects: [{ quote, detail: '公式中的运算符与题设不一致' }],
      }),
      [{ text: '示例，标注 x + x = x', control: '初始' }],
    );
  assert.equal(checked('x + x = x')?.verdict, 'fix');
  assert.equal(checked('不存在的公式'), undefined);
});

test('a displayed constant claim needs support under the sampled conditions or a visible qualification', () => {
  const claim = '角度越小高度也越小，做的功不变';
  const rows = [
    { control: '初始', text: `倾角 30°，高度 2.50 m。${claim}` },
    { control: '调到 49°', text: `倾角 49°，高度 3.77 m。${claim}` },
  ];
  const check = (claims: string[], constants: unknown[]) =>
    checkWidgetClaims(JSON.stringify({ constants }), { constants: claims, motion: [] }, rows, 'm=10 kg, g=9.8, L=5 m');
  const work = {
    id: 0, condition: '',
    values: [
      { basis: '倾角 30°', formula: '10*9.8*5*sinDeg(30)' },
      { basis: '倾角 49°', formula: '10*9.8*5*sinDeg(49)' },
    ],
  };
  assert.deepEqual(widgetClaims(rows), { constants: [claim], motion: [] });
  assert.equal(check([claim], [work])?.issues.length, 1);
  assert.equal(check([claim], [])?.confirmed, false);
  const qualified = '若抬升到同一高度，做的功不变';
  const condition = { id: 0, condition: '抬升到同一高度' };
  assert.equal(check([claim], [condition])?.confirmed, false);
  assert.equal(check([qualified], [condition])?.confirmed, true);
  assert.equal(check([claim], [{ ...work, values: [work.values[1], work.values[0]] }])?.confirmed, false);
  const computed = [
    { control: '30°', text: 'm=10 kg，g=9.8，h=2.50 m，W=mgh' },
    { control: '49°', text: 'm=10 kg，g=9.8，h=3.77 m，W=mgh' },
  ];
  const derived = (h: string) => checkWidgetClaims(JSON.stringify({ constants: [{ id: 0, values: [
    { basis: 'W=mgh', formula: '10*9.8*2.50' }, { basis: 'W=mgh', formula: `10*9.8*${h}` },
  ] }] }), { constants: [claim], motion: [] }, computed);
  assert.equal(derived('3.77')?.issues.length, 1);
  assert.equal(derived('9.99')?.confirmed, false);
  assert.equal(derived('9.99')?.issues.length, 0);
});

test('scattered quotes ground a counterexample only when their readings match the same observation', async () => {
  const claim = '做的功不变';
  const samples = ['2.50', '3.77'].map((height, i) => ({
    control: i ? '30 → 49' : '30', text: `h=${height} m\nm=10 kg，g=9.8 N/kg\n${claim}`,
  }));
  const claimData = widgetClaims(samples);
  const constants = [{ id: 0, condition: claim, values: [
    { basis: 'm=10 kg，g=9.8 N/kg，h=2.50 m', formula: '10*9.8*2.50' },
    { basis: ['m=10 kg', 'g=9.8 N/kg', 'h=3.77 m'], formula: '10*9.8*3.77' },
  ] }];
  const check = () => checkWidgetClaims(JSON.stringify({ constants }), claimData, samples);
  assert.match(check()!.issues[0], /245.*369\.46/);
  constants[0].values[1].basis = ['m=10 kg', 'h=2.50 m'];
  assert.deepEqual(check()!.unverified, [claim]);
  const verify = createWidgetVerifier({
    owner: () => 'turn', question: () => '演示斜面', redact: value => value, probe: async () => samples,
    complete: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '{}' }] }) as AssistantMessage,
  });
  await assert.rejects(verify(card, new AbortController().signal), /没有足够依据确认「做的功不变」/);
});

test('coupled motion formulas are checked together and a conflicting label remains identifiable', () => {
  const lines = ['后轮 Θ₁(t)=齿比·踏频t', '飞轮 Θ₂(t)=踏频t'];
  const samples = [{ control: '初始', text: [...lines, '踏频 60 rpm，齿比 2.10'].join('\n') }];
  const claims = widgetClaims(samples);
  assert.deepEqual(claims.motion.map((m) => m.label), lines);
  assert.deepEqual(claims.motion.map((m) => m.rate), [126, 60]);
  const check = checkWidgetClaims(JSON.stringify({ sameSpeedPairs: [[0, 1]] }), claims, samples);
  assert.equal(check?.confirmed, false);
  assert.match(check!.issues[0], /飞轮 Θ₂.*126 和 60.*同速/);
});

test('numeric review independently evaluates the expression in a printed equality', () => {
  assert.equal(reviewNumber('5 × 5 = 25', 25), 25);
  assert.equal(reviewNumber('5 × 5 = 24', 24), undefined);
  assert.equal(reviewNumber('5 × 5 = 25 = 24', 24), undefined);
  assert.equal(reviewNumber('5 × 5 = answer', 25), undefined);
});

test('the printed coefficient must fit two observed states, including display precision', () => {
  const question = '请用滑杆调节踏频，初始 60，实时显示速度。';
  const readings = (factor: string) => ['11.34', '15.69'].map((speed, i) => ({
    control: i ? 'cad: 60 → 83' : '初始画面 cad=60',
    text: `齿比 1.50\n速度 ${speed} km/h\n说明 | 速度 = 齿比 ×${factor}×踏频×0.001×60`,
  }));
  assert.match(printedProductIssue(readings('5.04'), question)!, /27\.216.*11\.34.*37\.6488.*15\.69/);
  assert.equal(printedProductIssue(readings('2.1'), question), undefined);
  assert.equal(printedProductIssue(readings('5.04'), '未标明滑杆的量'), undefined);
  const rounded = ['15.49', '19.49'].map((v, i) => ({
    control: `s=${i}`, text: `数量 ${i ? 19 : 15}\n总额 ${v}\n总额 = 数量 × 1`,
  }));
  assert.equal(printedProductIssue(rounded, ''), undefined);
  for (const suffix of ['%', ',500', 'e2', '‰']) {
    const scaled = readings('5.04').map(s => ({ ...s, text: s.text.replace('1.50', `1.50${suffix}`) }));
    assert.equal(printedProductIssue(scaled, question), undefined);
  }
});

test('two recalculated states can ground an exact control observation, with at most three displayed findings', () => {
  const samples = [{ control: '初始画面 r=3', text: '面积 9' }, { control: 'r: 3 → 5', text: '面积 25' }];
  const comparisons = ['3*3', '5*5'].map((formula, sample) => ({
    sample, formula, expected: sample ? 25 : 9, shown: sample ? '25' : '9',
  }));
  const review = (observed: string) => readWidgetVerdict(JSON.stringify({
    verdict: 'pass', observed, comparisons, checks: ['第一组', '第二组', '切换', '图例'],
  }), samples);
  assert.equal(review(samples[1].control)?.verdict, 'pass');
  assert.equal(review(samples[1].control)?.checks.length, 3);
  assert.equal(review('没有采样的控件'), undefined);
});

const interactive = {
  title: '速度',
  html: '<input type="range" id="speed"><script>const speed = document.getElementById("sped");update(speed.value);</script>',
};
const patch = { before: '"sped"', after: '"speed"' };
test('repair is a unique script-only replacement and cannot introduce other markup', () => {
  const apply = (value: unknown, html = interactive.html) =>
    patchWidgetScript({ ...interactive, html }, JSON.stringify(value));
  assert.equal(apply(patch)?.html, interactive.html.replace('"sped"', '"speed"'));
  for (const before of ['', 'speed', 'id="speed"', 'absent'])
    assert.equal(apply({ ...patch, before }), undefined);
  for (const after of ['', '"sped"', '</script><script>evil()', 'x'.repeat(501)])
    assert.equal(apply({ ...patch, after }), undefined);
  assert.equal(apply(patch, interactive.html + '<script>ok()</script>'), undefined);
  assert.equal(patchWidgetScript(interactive, 'invalid'), undefined);
});

test('repair retries the sandbox once and reviews the actual patched source, including usage', async () => {
  for (const fault of ['binding', 'number', 'inert', 'still broken', 'wrong result']) {
    const programs: string[] = [];
    const calls: string[] = [];
    const verify = createWidgetVerifier({
      owner: () => 'turn',
      question: () => '速度',
      redact: (value) => value,
      probe: async (html) => {
        programs.push(html);
        if (html.includes('"sped"') || fault === 'still broken') {
          if (fault === 'number') return [{ control: 'x', text: '值=NaN' }];
          throw Error('沙箱报错 null');
        }
        if (fault === 'inert') return samples;
        return [
          { control: 'x', text: '60 rpm' },
          { control: 'x', text: '70 rpm' },
        ];
      },
      complete: async ({ data }) => {
        const input = JSON.parse(data);
        calls.push(input.html ?? input.source);
        const reply = input.html
          ? patch
          : {
              verdict: 'pass',
              observed: '60',
              checks: ['已核对'],
              comparisons: [
                { sample: 0, shown: '60', expected: fault === 'wrong result' ? 40 : 60 },
                { sample: 1, shown: '70', expected: 70 },
              ],
            };
        return {
          stopReason: 'stop',
          content: [{ type: 'text', text: JSON.stringify(reply) }],
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        } as AssistantMessage;
      },
    });
    const check = verify(interactive, new AbortController().signal);
    if (fault === 'still broken' || fault === 'inert') {
      await assert.rejects(check, /沙箱报错/);
      assert.equal(calls.length, 1);
    } else if (fault === 'wrong result') await assert.rejects(check, /独立复算/);
    else {
      const result = await check;
      assert.equal(result.review.status, 'checked');
      assert.equal(result.usage?.totalTokens, 4);
      assert.equal(result.fitted?.html, programs[1]);
      assert.deepEqual(calls, programs);
      assert.match(result.review.findings[0], /修复交互脚本/);
    }
    assert.equal(programs.length, 2);
  }
});

test('a motion defect must cite real probe evidence; an unchanged reference diagram alone is fine', async () => {
  const v = { width: 680, issues: [], warnings: [] };
  const frames = [{ ...v }, { ...v, shapeChanged: false }, { ...v, width: 360, shapeChanged: 'false' }];
  const { views } = widgetProbe({ views: frames });
  assert.deepEqual(
    views.map((v) => v.shapeChanged),
    [undefined, false, undefined],
  );
  const scene = '角度: 30 → 49，SVG 轮廓采样未变';
  for (const issue of [true, false]) {
    let dataSeen: unknown;
    const verify = createWidgetVerifier({
      owner: () => 'test',
      question: () => '倾角变化',
      redact: (v) => v,
      probe: async () => ({
        views,
        samples: [
          { control: '初始', text: '角度' },
          { control: '角度: 30 → 49', text: '角度' },
        ],
      }),
      complete: async ({ data }) => {
        dataSeen = JSON.parse(data).geometry;
        const answer = {
          observed: '角度',
          checks: ['已核对'],
          verdict: 'pass',
          defects: issue ? [{ quote: 'SVG 轮廓采样未变', detail: '应改变的倾角没有变化' }] : [],
        };
        return {
          stopReason: 'stop',
          content: [{ type: 'text', text: JSON.stringify(answer) }],
        } as AssistantMessage;
      },
    });
    const run = verify(card, new AbortController().signal);
    if (issue) await assert.rejects(run, /倾角没有变化/);
    else assert((await run).review);
    assert.deepEqual(dataSeen, [scene]);
  }
});

test('full-page card boilerplate is stripped before probing, without relaxing the metadata boundary', () => {
  const head = '<!doctype html><html lang="zh-CN"><head>';
  const meta = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
  const tail = '</head><body>' + interactive.html + '</body></html>';
  const parse = (value: string) => readWidget({ ...interactive, html: head + value + tail });
  assert.equal(parse(meta)?.html, head + tail);
  for (const value of [
    meta + '<meta http-equiv=refresh>',
    '<meta charset="UTF-8" http-equiv="refresh">',
    '<meta name="viewport" content="x" onload="foo()">',
    "<script>const s='" + meta + "'</script>",
    '<meta name="viewport" content="width=device-width"><iframe>',
  ])
    assert.equal(parse(value), undefined);
});

test('opposite arrow direction overrides two inconsistent passes, without guessing from prose', () => {
  const observation = '斜面向右上，黄色推力 F 指向左下';
  const images = [{ marker: '7245', jpeg: '', blank: false }];
  const frame = { observation, marker: '7245', defects: [], verdict: 'pass' };
  const subject = '黄色推力 F';
  const directions = [{ subject, expected: '右上', shown: '左下' }];
  const visual = (rows: unknown) =>
    inspectVisualResponse(JSON.stringify({ frames: [{ ...frame, directions: rows }] }), images);
  assert.equal(visual(directions)?.passed, false);
  assert.match(visual(directions)!.fixes[0], /应指向右上.*左下/);
  assert(visual([{ subject, expected: '左', shown: '左下' }])?.passed);
  assert(visual([{ subject: '不存在', expected: '上', shown: '下' }])?.passed);
  const check = JSON.stringify({ verdict: 'pass', checks: ['复核'], observed: '演示', directions });
  assert.equal(readWidgetVerdict(check, samples, [observation])?.verdict, 'fix');
  assert.equal(readWidgetVerdict(check, samples)?.verdict, 'pass');
});

test('measured arrow geometry wins over a misread screenshot while frames stay independent', () => {
  const image = { marker: '7245', jpeg: '/9j/xxxx', blank: false };
  const view = { width: 680, issues: [], warnings: [], image };
  const line = { id: 'F', stroke: 'rgb(234, 156, 70)', dx: -33, dy: 29 };
  const probe = widgetProbe({
    views: [
      { ...view, vectors: [line, { ...line, dx: NaN }, { dx: 1, dy: 2 }, null] },
      { ...view, image: undefined },
      { ...view, width: 360, vectors: [{ ...line, dx: 33, dy: -29 }] },
    ],
  });
  const vectors = measuredVectors(probe.views);
  assert.equal(vectors[0].length, 1);
  assert.deepEqual(
    vectors.map((v) => v[0].shown),
    ['左下', '右上'],
  );
  const row = { line: 1, subject: '推力 F', expected: '右上', shown: '右上' };
  const frame = { marker: '7245', observation: '斜坡', verdict: 'pass', directions: [row] };
  const answer = inspectVisualResponse(JSON.stringify({ frames: [frame, frame] }), [image, image], vectors);
  assert.equal(answer?.passed, false);
  assert.equal(answer?.fixes.length, 1);
  assert.match(answer!.fixes[0], /画面 1.*右上.*左下/);
});
