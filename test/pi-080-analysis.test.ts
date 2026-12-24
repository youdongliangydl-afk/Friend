import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAdvice, parseInboxInput } from '../src/pi/secretary-analysis';

const valid = {
  summary: '张经理询问项目交付时间',
  action: '确认交付计划并回复张经理',
  draft: '张经理您好，已收到您的消息，我确认后尽快回复您。',
  due: '2026-12-31T18:00:00+08:00',
  important: true,
};

function adviceWith(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...valid, ...overrides });
}

test('parses related and relation only when the prior key exists', () => {
  for (const relation of ['update', 'correction', 'resolved'] as const) {
    const advice = parseAdvice(adviceWith({ related: '2', relation }), ['1', '2']);
    assert.equal(advice.related, '2');
    assert.equal(advice.relation, relation);
    assert.equal(advice.due, Date.UTC(2026, 11, 31, 10, 0, 0));
  }
});

test('omitted or all-null relationship yields no relationship fields', () => {
  for (const text of [JSON.stringify(valid), adviceWith({ related: null, relation: null })]) {
    for (const priorKeys of [[], ['1']]) {
      const advice = parseAdvice(text, priorKeys);
      assert.equal('related' in advice, false);
      assert.equal('relation' in advice, false);
    }
  }
});

test('rejects half-present or malformed relationship fields', () => {
  const malformed: Record<string, unknown>[] = [
    { related: '1' },
    { relation: 'update' },
    { related: null, relation: 'update' },
    { related: '1', relation: null },
    { related: '0', relation: 'update' },
    { related: '7', relation: 'update' },
    { related: '01', relation: 'update' },
    { related: ' 1', relation: 'update' },
    { related: '1 ', relation: 'update' },
    { related: 'a', relation: 'update' },
    { related: '', relation: 'update' },
    { related: 1, relation: 'update' },
    { related: {}, relation: 'update' },
    { related: ['1'], relation: 'update' },
    { related: '1', relation: 'followup' },
    { related: '1', relation: 'UPDATE' },
    { related: '1', relation: '' },
    { related: '1', relation: 1 },
    { related: '1', relation: true },
  ];
  for (const overrides of malformed) {
    assert.throws(
      () => parseAdvice(adviceWith(overrides), ['1']),
      /分析结果字段无效/,
      JSON.stringify(overrides),
    );
  }
});

test('unknown prior key is not bound but keeps the rest of the advice', () => {
  for (const priorKeys of [[], ['1', '2'], ['1']]) {
    const advice = parseAdvice(adviceWith({ related: '3', relation: 'update' }), priorKeys);
    assert.equal('related' in advice, false);
    assert.equal('relation' in advice, false);
    assert.equal(advice.summary, valid.summary);
    assert.equal(advice.due, Date.UTC(2026, 11, 31, 10, 0, 0));
  }
  const noPrior = parseAdvice(adviceWith({ related: '1', relation: 'resolved' }));
  assert.equal('related' in noPrior, false);
  assert.equal('relation' in noPrior, false);
});

test('rejects duplicate and unknown fields alongside relationship fields', () => {
  assert.throws(
    () => parseAdvice(adviceWith({ related: '1', relation: 'update', extra: 1 }), ['1']),
    /分析结果字段无效/,
  );
  const duplicated = adviceWith({ related: '1', relation: 'update' }).replace(
    '"related":"1"',
    '"related":"1","related":"1"',
  );
  assert.throws(() => parseAdvice(duplicated, ['1']), /分析结果字段无效/);
});

const baseInput = {
  now: Date.UTC(2026, 11, 24, 8, 0, 0),
  goal: '按期交付项目',
  channel: 'wechat',
  label: '客户',
  messages: [{ id: 'm1', sender: '张经理', body: '交付改到月底', at: Date.UTC(2026, 11, 24, 7, 0, 0) }],
  prior: [
    {
      key: '1',
      summary: '张经理询问原定交付时间',
      excerpt: '原定下周五交付',
      at: Date.UTC(2026, 11, 20, 7, 0, 0),
      deadline: Date.UTC(2026, 11, 26, 10, 0, 0),
    },
  ],
};

function withInput(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...baseInput, ...overrides });
}

test('parses optional prior material and returns its keys', () => {
  const parsed = parseInboxInput(withInput({}));
  assert.deepEqual(parsed.priorKeys, ['1']);
  const content = JSON.parse(parsed.content) as Record<string, unknown>;
  assert.deepEqual(content.prior, baseInput.prior);
  assert.equal((content.messages as unknown[]).length, 1);

  const withoutPrior = { ...baseInput } as Record<string, unknown>;
  delete withoutPrior.prior;
  const parsedWithout = parseInboxInput(JSON.stringify(withoutPrior));
  assert.deepEqual(parsedWithout.priorKeys, []);
  assert.equal('prior' in (JSON.parse(parsedWithout.content) as Record<string, unknown>), false);
});

test('accepts at most six prior entries with keys 1 to 6 and normalizes text', () => {
  const prior = Array.from({ length: 6 }, (_, i) => ({
    key: String(i + 1),
    summary: ` 旧摘要\u200b${i + 1} `,
    excerpt: '',
    at: 1000 + i,
  }));
  const parsed = parseInboxInput(withInput({ prior }));
  assert.deepEqual(parsed.priorKeys, ['1', '2', '3', '4', '5', '6']);
  const content = JSON.parse(parsed.content) as { prior: Record<string, unknown>[] };
  assert.equal(content.prior[0]?.summary, '旧摘要1');
  assert.equal('deadline' in (content.prior[0] ?? {}), false);

  assert.throws(
    () => parseInboxInput(withInput({ prior: [...prior, { key: '1', summary: 'x', excerpt: '', at: 1 }] })),
    /分析输入无效/,
  );
  assert.throws(() => parseInboxInput(withInput({ prior: null })), /分析输入无效/);
  assert.throws(() => parseInboxInput(withInput({ prior: {} })), /分析输入无效/);
});

test('rejects malformed prior entries and bounds', () => {
  const item = baseInput.prior[0] as Record<string, unknown>;
  const invalidPriorentries: unknown[] = [
    null,
    [],
    'x',
    { ...item, key: '0' },
    { ...item, key: '7' },
    { ...item, key: '01' },
    { ...item, key: 'a' },
    { ...item, key: '' },
    { ...item, key: 1 },
    { ...item, key: undefined },
    { ...item, summary: undefined },
    { ...item, summary: '' },
    { ...item, summary: ' \u200b\u0001 ' },
    { ...item, summary: 1 },
    { ...item, summary: 'a'.repeat(501) },
    { ...item, excerpt: undefined },
    { ...item, excerpt: 1 },
    { ...item, excerpt: 'a'.repeat(2001) },
    { ...item, at: undefined },
    { ...item, at: '1700000000000' },
    { ...item, at: Number.NaN },
    { ...item, at: Number.POSITIVE_INFINITY },
    { ...item, deadline: null },
    { ...item, deadline: '2026-12-31' },
    { ...item, deadline: Number.NaN },
    { ...item, deadline: Number.NEGATIVE_INFINITY },
  ];
  for (const prior of invalidPriorentries) {
    assert.throws(
      () => parseInboxInput(withInput({ prior: [prior] })),
      /分析输入无效/,
      JSON.stringify(prior),
    );
  }
  assert.throws(
    () => parseInboxInput(withInput({ prior: [item, { ...item, summary: '重复' }] })),
    /分析输入无效/,
  );
  assert.equal(
    parseInboxInput(withInput({ prior: [{ ...item, summary: 'a'.repeat(500), excerpt: 'a'.repeat(2000) }] }))
      .priorKeys.length,
    1,
  );
  assert.equal(parseInboxInput(withInput({ prior: [{ ...item, deadline: undefined }] })).priorKeys.length, 1);
});
