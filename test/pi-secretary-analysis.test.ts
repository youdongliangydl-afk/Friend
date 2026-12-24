import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAdvice } from '../src/pi/secretary-analysis';

const valid = {
  summary: '张经理询问项目交付时间',
  action: '确认交付计划并回复张经理',
  draft: '张经理您好，已收到您的消息，我确认后尽快回复您。',
  due: '2026-12-31T18:00:00+08:00',
  important: true,
};

function withField(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...valid, ...overrides });
}

function withoutField(key: string): string {
  const copy: Record<string, unknown> = { ...valid };
  delete copy[key];
  return JSON.stringify(copy);
}

test('parses complete advice and converts timezone-aware ISO due to epoch ms', () => {
  const advice = parseAdvice(JSON.stringify(valid));
  assert.deepEqual(advice, {
    summary: valid.summary,
    action: valid.action,
    draft: valid.draft,
    due: Date.UTC(2026, 11, 31, 10, 0, 0),
    important: true,
  });
});

test('parses fenced JSON with or without language tag', () => {
  for (const language of ['json', 'JSON', '']) {
    const text = '```' + language + '\n' + JSON.stringify(valid) + '\n```';
    assert.equal(parseAdvice(text).summary, valid.summary);
  }
  const text = '```json\n' + JSON.stringify(valid) + '\n```\n';
  assert.equal(parseAdvice(text).due, Date.UTC(2026, 11, 31, 10, 0, 0));
});

test('omitted or null due yields no due field', () => {
  const omitted = parseAdvice(withoutField('due'));
  assert.equal('due' in omitted, false);
  const nulled = parseAdvice(withField({ due: null }));
  assert.equal('due' in nulled, false);
});

test('accepts valid offsets, Z suffix and fractional seconds', () => {
  assert.equal(
    parseAdvice(withField({ due: '2026-01-01T00:30:00-05:00' })).due,
    Date.UTC(2026, 0, 1, 5, 30, 0),
  );
  assert.equal(
    parseAdvice(withField({ due: '2026-06-30T23:59:59.5Z' })).due,
    Date.UTC(2026, 5, 30, 23, 59, 59, 500),
  );
  assert.equal(parseAdvice(withField({ due: '2024-02-29T00:00:00+00:00' })).due, Date.UTC(2024, 1, 29));
  assert.equal(
    parseAdvice(withField({ due: '9999-12-31T23:59:59Z' })).due,
    Date.UTC(9999, 11, 31, 23, 59, 59),
  );
});

test('rejects numeric due instead of guessing epoch or compact dates', () => {
  const invalidNumericDues: unknown[] = [0, 20261231, 1_767_225_600_000, -1, 1.5, Number.MAX_SAFE_INTEGER];
  for (const due of invalidNumericDues) {
    assert.throws(() => parseAdvice(withField({ due })), /分析结果日期无效/, String(due));
  }
});

test('normalizes control, zero-width, bidi and whitespace characters', () => {
  const advice = parseAdvice(
    withField({
      summary: '  a\u200b\u0001b\n  c\u202e ',
      action: '确认\t交付\r\n计划\u00ad',
      draft: '第一行\u0007\n\n第二行\u2066内容\u2069',
      due: null,
    }),
  );
  assert.equal(advice.summary, 'a b c');
  assert.equal(advice.action, '确认 交付 计划');
  assert.equal(advice.draft, '第一行 第二行内容');
});

test('removes other invisible format characters', () => {
  const advice = parseAdvice(
    withField({
      summary: 'a\u061cb\uFE0Fc\u{E0001}d',
      action: 'x\u200ey',
      due: null,
    }),
  );
  assert.equal(advice.summary, 'abcd');
  assert.equal(advice.action, 'xy');
});

test('rejects invalid, ambiguous or out-of-range due values', () => {
  const invalidDues: unknown[] = [
    '',
    '   ',
    '2026-12-31',
    '2026-12-31T18:00:00',
    '2026-12-31T18:00:00.1234Z',
    '2026-12-31t18:00:00z',
    '2026-02-30T10:00:00+08:00',
    '2025-02-29T00:00:00Z',
    '2026-13-01T10:00:00Z',
    '2026-00-10T10:00:00Z',
    '2026-12-00T10:00:00Z',
    '2026-12-31T24:00:00Z',
    '2026-12-31T18:60:00Z',
    '2026-12-31T18:00:60Z',
    '2026-12-31T18:00:00+24:00',
    '2026-12-31T18:00:00+08:60',
    '2026-12-31T18:00:00+0800',
    '2026-12-31 18:00:00Z',
    '1969-12-31T23:59:59Z',
    '1970-01-01T00:00:00+01:00',
    'not a date',
    '2026-12-31T18:00:00+08:00 extra',
    'a'.repeat(65),
    true,
    {},
    [],
  ];
  for (const due of invalidDues) {
    assert.throws(() => parseAdvice(withField({ due })), /分析结果日期无效/, JSON.stringify(due));
  }
});

test('rejects unknown, missing or mistyped fields', () => {
  assert.throws(() => parseAdvice(withField({ extra: 1 })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(JSON.stringify({ ...valid, ['__proto__']: 1 })), /分析结果字段无效/);
  for (const key of ['summary', 'action', 'draft', 'important']) {
    assert.throws(() => parseAdvice(withoutField(key)), /分析结果字段无效/, key);
  }
  assert.throws(() => parseAdvice(withField({ important: 'true' })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ important: 1 })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ summary: 1 })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ action: null })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ draft: ['x'] })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ summary: '' })), /分析结果字段无效/);
  assert.throws(() => parseAdvice(withField({ summary: ' \u200b\u0001 ' })), /分析结果字段无效/);
});

test('rejects duplicate JSON keys instead of taking the last one', () => {
  assert.throws(
    () => parseAdvice('{"summary":"a","summary":"b","action":"c","draft":"d","important":false}'),
    /分析结果字段无效/,
  );
  assert.throws(
    () => parseAdvice('{"summary":"a","\\u0073ummary":"b","action":"c","draft":"d","important":false}'),
    /分析结果字段无效/,
  );
  assert.throws(
    () =>
      parseAdvice(JSON.stringify(valid).replace('"important":true', '"important":true,"important":false')),
    /分析结果字段无效/,
  );
});

test('enforces field length limits', () => {
  assert.equal(parseAdvice(withField({ summary: 'a'.repeat(500) })).summary.length, 500);
  assert.throws(() => parseAdvice(withField({ summary: 'a'.repeat(501) })), /分析结果过长/);
  assert.equal(parseAdvice(withField({ action: 'a'.repeat(500) })).action.length, 500);
  assert.throws(() => parseAdvice(withField({ action: 'a'.repeat(501) })), /分析结果过长/);
  assert.equal(parseAdvice(withField({ draft: 'a'.repeat(2000) })).draft.length, 2000);
  assert.throws(() => parseAdvice(withField({ draft: 'a'.repeat(2001) })), /分析结果过长/);
});

test('rejects malformed envelopes instead of extracting or guessing JSON', () => {
  const empty = withField({ due: null });
  const cases: string[] = [
    '',
    '   ',
    'null',
    '[]',
    '"text"',
    '42',
    '{}',
    '{',
    '{not json}',
    empty + ' trailing',
    'prefix ' + empty,
    'Here is the result: ' + empty,
    empty + empty,
    '```\n' + empty + '\n```\n```',
    '```text\n' + empty + '\n```',
    '```json' + empty + '```',
    '```json\n' + empty + '\n```exact',
    '```\n```',
    'x'.repeat(20_001),
  ];
  for (const text of cases) {
    assert.throws(
      () => parseAdvice(text),
      /分析结果(无效|格式无效|字段无效|过长)/,
      JSON.stringify(text.slice(0, 40)),
    );
  }
  assert.throws(() => parseAdvice(undefined as unknown as string), /分析结果无效/);
  assert.throws(() => parseAdvice(null as unknown as string), /分析结果无效/);
});
