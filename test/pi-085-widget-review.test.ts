import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { createWidgetVerifier, readWidgetVerdict } from '../src/pi/widget-review';
import { widgetSamples, widgetReviewResult } from '../src/pi/widget';
import { widgetMathIssues } from '../src/pi/widget-math';
import { ToolFailure } from '../src/pi/tool-execution';

const question = '计算每分钟的转速';
const card = { title: '转速', html: '<input type="range" id="x"><output>60</output>' };
const signal = new AbortController().signal;
const samples = [
  { control: '初始', text: '60 rpm' },
  { control: '变化', text: '75 rpm' },
];
const obj = {
  comparisons: [
    { sample: 0, shown: '60', expected: 60 },
    { sample: 1, shown: '75', expected: 75 },
  ],
  verdict: 'pass',
  observed: '60 rpm',
  checks: ['每分钟 60 转'],
};
const reply = (data: unknown) =>
  ({
    stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify(data) }],
    usage: {
      input: 11,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 14,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }) as AssistantMessage;
const base = {
  owner: () => 'turn',
  question: () => question,
  probe: async () => samples,
  complete: async () => reply(obj),
  redact: (s: string) => s.replaceAll('PRIVATE_VALUE', '[隐藏]'),
};

test('arithmetic handles literals, operators, rounding and rejects clear impossible results', () => {
  for (const line of [
    '14 ÷ 42 = 3.000',
    '比值 = 14 / 42 = 3',
    '2 + 3 * 4 = 20',
    '(1+2)*3=8',
    '3/4=80%',
    '20% × 50=20',
    '1/0=0',
    '值=NaN',
  ])
    assert(widgetMathIssues([line]).length, line);
  for (const line of [
    '42/14=3.0',
    '3/4=75%',
    '2 + 3 × 4=14',
    '20% × 50 =10',
    '1 ÷ 3 = 0.33',
    '日期 2026-01-02',
    '2 km / 1 h = 0.556 m/s',
    '1 m +20 cm = 1.2 m',
    'x + 1 = 4',
    'x=2πr',
    '3:2 = 1.5',
    '1/3\n=8',
  ])
    assert.deepEqual(widgetMathIssues([line]), [], line);
  assert(widgetMathIssues(['('.repeat(5000)]).length === 0);
  assert(widgetMathIssues(['1+1=3\n2+2=0\n3+3=0\n4+4=0\n5+5=0']).length <= 4);
});

test('failed calculations never reach the model reviewer, repeated failures cannot be promoted', async () => {
  let calls = 0;
  let turn = 'a';
  const verify = createWidgetVerifier({
    ...base,
    owner: () => turn,
    complete: async () => {
      calls++;
      return reply(obj);
    },
    probe: async () => (turn === 'a' ? [{ control: '初始', text: '14 ÷ 42 = 3.000' }] : samples),
  });
  for (let n = 0; n < 3; n++) await assert.rejects(verify(card, signal), /0\.333/);
  await assert.rejects(verify(card, signal), /停止生成/);
  assert.equal(calls, 0);
  turn = 'b';
  const v = await verify(card, signal);
  assert.equal(v.review.status, 'checked');
  assert.equal(v.review.attempts, 1);
});
test('a repair must be rechecked; only a fresh successful generation can be delivered', async () => {
  let calls = 0;
  const verify = createWidgetVerifier({
    ...base,
    complete: async ({ data }) => {
      assert(!data.includes('PRIVATE_VALUE'));
      assert.deepEqual(JSON.parse(data).samples, samples);
      return reply(calls++ ? obj : { ...obj, verdict: 'fix', checks: ['单位错误'] });
    },
  });
  const wrong = { ...card, html: card.html + '<!-- PRIVATE_VALUE -->' };
  await assert.rejects(
    verify(wrong, signal),
    (e) => e instanceof ToolFailure && e.usage?.totalTokens === 14 && e.message.includes('单位错误'),
  );
  await assert.rejects(verify(wrong, signal), /单位错误/);
  const { review, usage } = await verify(card, signal);
  assert.equal(review.attempts, 3);
  assert.equal(review.status, 'checked');
  assert.equal(usage?.input, 11);
  assert.equal(calls, 2);
});

test('unavailable, ungrounded or unchanging samples stay limited, bounded response retries count usage', async () => {
  const miss = await createWidgetVerifier({
    ...base,
    complete: async () => reply({ ...obj, observed: '幻觉' }),
  })(card, signal);
  assert.equal(miss.review.status, 'limited');
  assert.equal(miss.review.model, false);
  assert.equal(miss.usage?.totalTokens, 28);
  const stuck = await createWidgetVerifier({ ...base, probe: async () => [samples[0], samples[0]] })(
    card,
    signal,
  );
  assert.equal(stuck.review.status, 'limited');
  const missing = await createWidgetVerifier({ ...base, probe: async () => undefined })(card, signal);
  assert.equal(missing.review.status, 'limited');
  assert.equal(missing.review.samples, 0);
  const uncertain = await createWidgetVerifier({
    ...base,
    complete: async () => reply({ ...obj, verdict: 'uncertain' }),
  })(card, signal);
  assert.equal(uncertain.review.status, 'limited');
  assert(!readWidgetVerdict('not json', samples));
  assert(
    !widgetReviewResult({ ...obj, status: 'checked', samples: 0, attempts: 1, model: true, findings: [] }),
  );
  assert.deepEqual(widgetSamples([{}, null, 123]), []);
});

test('aborts never downgrade into a successful card', async () => {
  const ctrl = new AbortController();
  const verify = createWidgetVerifier({
    ...base,
    complete: async () => {
      ctrl.abort();
      throw new Error('stop');
    },
  });
  await assert.rejects(verify(card, ctrl.signal), /abort/i);
});

test('independent numeric observations outrank a contradictory pass; evidence must come from the correct sample', () => {
  const observed = [
    { control: 'start', text: '60 rpm  3.15 km/h' },
    { control: 'edit', text: '83 rpm  4.36 km/h' },
  ];
  const verdict = (comparisons: unknown) =>
    readWidgetVerdict(JSON.stringify({ ...obj, comparisons }), observed);
  assert.equal(verdict([{ sample: 0, shown: '3.15', expected: 11.34 }])?.verdict, 'fix');
  assert.equal(verdict([{ sample: 1, shown: '3.15', expected: 11.34 }]), undefined);
  assert.equal(verdict([]), undefined);
  assert.equal(
    verdict([
      { sample: 0, shown: '3.15', expected: 3.151 },
      { sample: 1, shown: '4.36', expected: 4.3575 },
    ])?.verdict,
    'pass',
  );
});

test('blind prediction receives controls without the card or readouts, host evaluates the formula before comparing', async () => {
  const predictions = {
    values: [
      { sample: 0, unit: 'km/h', formula: '60*42/28*2.1*60/1000', expected: 18.9 },
      { sample: 1, unit: 'km/h', formula: '83*42/28*2.1*60/1000', expected: 26.14 },
    ],
  };
  let calls = 0;
  const verify = createWidgetVerifier({
    ...base,
    predict: true,
    probe: async () => [
      { control: '初始', text: '车速 3.15 km/h' },
      { control: '60 → 83', text: '车速 4.36 km/h' },
    ],
    complete: async ({ data }) => {
      const input = JSON.parse(data);
      calls++;
      if (!input.blind) {
        assert.deepEqual(input.predictions, []);
        return reply({
          ...obj,
          observed: '3.15',
          comparisons: [
            { sample: 0, shown: '3.15', expected: 11.34, unit: 'km/h' },
            { sample: 1, shown: '4.36', expected: 15.687, unit: 'km/h' },
          ],
        });
      }
      assert(!input.source && !input.samples.some((s: { text?: string }) => s.text));
      assert(!data.includes('3.15'));
      return reply(predictions);
    },
  });
  await assert.rejects(verify(card, signal), /11\.34.*15\.687/);
  assert.equal(calls, 2);
});

test('ambiguous or differently labeled units cannot trigger automatic numerical rejection', async () => {
  const { predictionConflict } = await import('../src/pi/widget-prediction');
  const predictions = [0, 1].map((sample) => ({ sample, expected: 1, unit: 'm' }));
  assert.equal(
    predictionConflict(predictions, [
      { control: 'a', text: '20 m 40 m' },
      { control: 'b', text: '80 m' },
    ]),
    undefined,
  );
  assert.equal(
    predictionConflict(predictions, [
      { control: 'a', text: '20 mm' },
      { control: 'b', text: '80 m/s' },
    ]),
    undefined,
  );
});

test('an incorrect blind estimate alone cannot veto actual settings and matching evidence', async () => {
  const measured = [
    { control: '初始角度 = 31', text: '做功 252.4 J' },
    { control: '角度 31 → 50', text: '做功 375.4 J' },
  ];
  const requests: unknown[] = [];
  const verify = createWidgetVerifier({
    ...base,
    predict: true,
    probe: async () => measured,
    complete: async ({ data }) => {
      const input = JSON.parse(data);
      requests.push(input);
      if (input.blind)
        return reply({
          values: [
            { sample: 0, expected: 25.3, unit: 'J' },
            { sample: 1, expected: 37.5, unit: 'J' },
          ],
        });
      return reply({
        ...obj,
        observed: '252.4',
        comparisons: [
          { sample: 0, shown: '252.4', expected: 252.5, unit: 'J', formula: '10*9.8*5*sinDeg(31)' },
          { sample: 1, shown: '375.4', expected: 375.4, unit: 'J', formula: '10*9.8*5*sinDeg(50)' },
        ],
      });
    },
  });
  const { review } = await verify(card, signal);
  assert.equal(review.status, 'limited');
  assert.match(review.findings[0], /独立预测/);
  assert.equal(requests.length, 2);
  const { reviewNumber } = await import('../src/pi/widget-prediction');
  assert.equal(reviewNumber('10*9.8*5*sinDeg(31)', 25.3)?.toFixed(1), '252.4');
  assert.equal(reviewNumber('10*cosDeg(60)', 99)?.toFixed(1), '5.0');
  assert.equal(reviewNumber('1/0', 0), undefined);
  assert.equal(reviewNumber('alert(1)', 1), undefined);
});

test('two measurements in m/s labelled as km/h require correction even when a reviewer would accept them', async () => {
  const check = (a: string, b: string) =>
    createWidgetVerifier({
      ...base,
      predict: true,
      probe: async () => [
        { control: '60 rpm', text: '18 T 速度 ' + a + ' km/h' },
        { control: '90 rpm', text: '18 T 速度 ' + b + ' km/h' },
      ],
      complete: async ({ data }) => {
        const v = JSON.parse(data);
        if (v.blind) {
          assert(v.samples[0].options.includes('18 T'));
          assert(!data.includes(a + ' km/h'));
          return reply({
            values: [60, 90].map((rpm, sample) => ({
              sample,
              expected: rpm,
              unit: 'm/s',
              formula: '42/18*' + rpm + '*2.1/60',
            })),
          });
        }
        return reply({
          ...obj,
          observed: a,
          comparisons: [a, b].map((shown, sample) => ({ sample, shown, expected: Number(shown) })),
        });
      },
    })(card, signal);
  await assert.rejects(check('4.90', '7.35'), /17\.64.*26\.46/);
  assert.equal((await check('17.64', '26.46')).review.status, 'checked');
});
