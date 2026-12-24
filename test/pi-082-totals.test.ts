import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { CheckpointItem } from '../src/pi/ptc-receipt';
import { checkpointTotals } from '../src/pi/ptc-totals';

const SHA = 'a'.repeat(64);
type Scalar = string | number | boolean | null;

function fieldsItem(
  path: string,
  value: Record<string, Scalar>,
  extra: { missing?: string[]; truncated?: string[] } = {},
): CheckpointItem {
  return {
    path,
    ok: true,
    value,
    sha256: SHA,
    cached: false,
    ...(extra.missing ? { missing: extra.missing } : {}),
    ...(extra.truncated ? { truncated: extra.truncated } : {}),
  };
}

function hitsItem(path: string, hits: number): CheckpointItem {
  return { path, ok: true, hits, sha256: SHA, cached: false };
}

function countsItem(path: string, counts: number[]): CheckpointItem {
  return { path, ok: true, counts, sha256: SHA, cached: false };
}

function failedItem(path: string): CheckpointItem {
  return { path, ok: false, error: 'boom' };
}

test('字段模式仅加总共有且为安全整数的字段，忽略其它元数据', () => {
  const result = checkpointTotals([
    fieldsItem('a.json', { id: 1, score: 10, name: '甲', flag: true, nothing: null }),
    fieldsItem('b.json', { id: 2, score: 30, name: '乙', flag: false, nothing: null }),
    fieldsItem('c.json', { id: 3, score: -5, name: '丙', flag: true, nothing: null }),
  ]);
  assert.deepEqual(result, { fields: { id: 6, score: 35 } });
});

test('字段模式排除缺失、截断、非整数、非数字及非共有字段', () => {
  const result = checkpointTotals([
    fieldsItem(
      'a.json',
      {
        id: 1,
        onlyA: 5,
        mixed: 2,
        float: 1.5,
        unsafe: Number.MAX_SAFE_INTEGER + 1,
        neg: -2,
        miss: null,
        trunc: 'x'.repeat(500),
        numericString: '7',
        booleanish: true,
        letters: '7',
      },
      { missing: ['miss'], truncated: ['trunc'] },
    ),
    fieldsItem(
      'b.json',
      {
        id: 2,
        mixed: '2',
        float: 2.5,
        unsafe: 0,
        neg: -3,
        miss: null,
        trunc: 'y'.repeat(500),
        numericString: 8,
        booleanish: 1,
        letters: '7',
      },
      { missing: ['miss'], truncated: ['trunc'] },
    ),
  ]);
  assert.deepEqual(result, { fields: { id: 3, neg: -5 } });
});

test('缺失或截断标记的字段即使值为数字也不参与汇总', () => {
  const result = checkpointTotals([
    fieldsItem('a.json', { keep: 1, gone: 2, cut: 3 }, { missing: ['gone'], truncated: ['cut'] }),
    fieldsItem('b.json', { keep: 4, gone: 5, cut: 6 }, { missing: ['gone'], truncated: ['cut'] }),
  ]);
  assert.deepEqual(result, { fields: { keep: 5 } });
});

test('没有共有安全整数字段或字段相加溢出返回 undefined', () => {
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', { name: 'a', flag: true }),
      fieldsItem('b.json', { name: 'b', flag: false }),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', { count: '1' }),
      fieldsItem('b.json', { count: '2' }),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', { id: 1, total: Number.MAX_SAFE_INTEGER }),
      fieldsItem('b.json', { id: 2, total: 1 }),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', { id: 1, total: Number.MIN_SAFE_INTEGER }),
      fieldsItem('b.json', { id: 2, total: -1 }),
    ]),
    undefined,
  );
});

test('字段并集不同的条目不会互相补齐', () => {
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', { left: 1 }),
      fieldsItem('b.json', { right: 2 }),
    ]),
    undefined,
  );
  assert.deepEqual(
    checkpointTotals([
      fieldsItem('a.json', { common: 1, extra: 2 }),
      fieldsItem('b.json', { common: 3 }),
    ]),
    { fields: { common: 4 } },
  );
});

test('原型污染敏感字段名作为自有数据属性安全汇总', () => {
  const first = JSON.parse(
    '{"__proto__":2,"constructor":3,"prototype":4,"id":1}',
  ) as Record<string, Scalar>;
  const second = JSON.parse(
    '{"__proto__":5,"constructor":6,"prototype":7,"id":2}',
  ) as Record<string, Scalar>;
  const result = checkpointTotals([fieldsItem('a.json', first), fieldsItem('b.json', second)]);
  if (!result || !('fields' in result)) throw new Error('预期字段汇总结果');
  assert.equal(Object.getPrototypeOf(result.fields), Object.prototype);
  assert.deepEqual(Object.keys(result.fields).sort(), [
    '__proto__',
    'constructor',
    'id',
    'prototype',
  ]);
  const raw: Record<string, unknown> = result.fields;
  assert.equal(raw['__proto__'], 7);
  assert.equal(raw['constructor'], 9);
  assert.equal(raw['prototype'], 11);
  assert.equal(raw['id'], 3);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('纯函数不修改输入并返回独立对象', () => {
  const value: Record<string, Scalar> = { id: 1, total: 2 };
  const items: CheckpointItem[] = [
    fieldsItem('a.json', value),
    fieldsItem('b.json', { id: 3, total: 4 }),
  ];
  const before = JSON.stringify(items);
  const result = checkpointTotals(items);
  assert.deepEqual(result, { fields: { id: 4, total: 6 } });
  assert.equal(JSON.stringify(items), before);
  if (!result || !('fields' in result)) throw new Error('预期字段汇总结果');
  assert.notEqual(result.fields, value);
});

test('hits 同类汇总为单列 counts，无效值与溢出失败', () => {
  assert.deepEqual(checkpointTotals([hitsItem('a.json', 3), hitsItem('b.json', 4)]), {
    counts: [7],
  });
  assert.deepEqual(checkpointTotals([hitsItem('a.json', 0), hitsItem('b.json', 0)]), {
    counts: [0],
  });
  assert.equal(
    checkpointTotals([hitsItem('a.json', 1.5), hitsItem('b.json', 2)]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', -1), hitsItem('b.json', 2)]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', Number.MAX_SAFE_INTEGER + 1), hitsItem('b.json', 0)]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', Number.MAX_SAFE_INTEGER), hitsItem('b.json', 1)]),
    undefined,
  );
});

test('counts 同类同长度按列相加，长度或数值异常失败', () => {
  assert.deepEqual(
    checkpointTotals([
      countsItem('a.json', [1, 0, 5]),
      countsItem('b.json', [2, 7, 3]),
      countsItem('c.json', [4, 1, 0]),
    ]),
    { counts: [7, 8, 8] },
  );
  const wide = Array.from({ length: 16 }, (_, index) => index);
  assert.deepEqual(checkpointTotals([countsItem('a.json', wide), countsItem('b.json', wide)]), {
    counts: wide.map((value) => value * 2),
  });
  assert.equal(
    checkpointTotals([
      countsItem('a.json', [...wide, 16]),
      countsItem('b.json', [...wide, 16]),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', [1, 2]), countsItem('b.json', [1])]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', []), countsItem('b.json', [])]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', [1.5]), countsItem('b.json', [1])]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', [-1]), countsItem('b.json', [1])]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      countsItem('a.json', ['1' as unknown as number]),
      countsItem('b.json', [1]),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      countsItem('a.json', [Number.MAX_SAFE_INTEGER + 1]),
      countsItem('b.json', [0]),
    ]),
    undefined,
  );
  assert.equal(
    checkpointTotals([
      countsItem('a.json', [Number.MAX_SAFE_INTEGER, 1]),
      countsItem('b.json', [1, 1]),
    ]),
    undefined,
  );
});

test('失败、重复路径、混合模式与数量边界返回 undefined', () => {
  assert.equal(checkpointTotals([]), undefined);
  assert.equal(checkpointTotals([fieldsItem('a.json', { id: 1 })]), undefined);
  assert.equal(checkpointTotals([hitsItem('a.json', 1)]), undefined);
  assert.equal(
    checkpointTotals([fieldsItem('a.json', { id: 1 }), failedItem('b.json')]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', 1), countsItem('b.json', [1])]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', 1), fieldsItem('b.json', { hits: 1 })]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', [1]), fieldsItem('b.json', { id: 1 })]),
    undefined,
  );
  assert.equal(
    checkpointTotals([fieldsItem('a.json', { id: 1 }), fieldsItem('a.json', { id: 2 })]),
    undefined,
  );
  assert.equal(
    checkpointTotals([hitsItem('a.json', 1), hitsItem('a.json', 2)]),
    undefined,
  );
  assert.equal(
    checkpointTotals([countsItem('a.json', [1]), countsItem('a.json', [2])]),
    undefined,
  );
  const tooManyFields = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`f${index}`, 1]),
  );
  assert.equal(
    checkpointTotals([
      fieldsItem('a.json', tooManyFields),
      fieldsItem('b.json', tooManyFields),
    ]),
    undefined,
  );

  const sixtyFour = Array.from({ length: 64 }, (_, index) =>
    fieldsItem(`f${index}.json`, { id: index + 1 }),
  );
  assert.deepEqual(checkpointTotals(sixtyFour), { fields: { id: (64 * 65) / 2 } });
  const sixtyFive = Array.from({ length: 65 }, (_, index) =>
    fieldsItem(`f${index}.json`, { id: 1 }),
  );
  assert.equal(checkpointTotals(sixtyFive), undefined);
});
