import assert from 'node:assert/strict';
import test from 'node:test';
import {
  numericTokens,
  sourceRows,
  traceDeliveryNumber,
  type SourceDocument,
  type SourceFocus,
} from '../src/pi/delivery-source';

function original(text: string, path = '原始清单.csv'): SourceDocument {
  return { ...sourceRows(path, text), path, version: 'archived-input', role: 'source' };
}

function delivery(text: string, path = '交付.csv'): SourceDocument {
  return { ...sourceRows(path, text), path, version: 'published-version', role: 'result' };
}

function focus(file: SourceDocument, row?: number, column?: number): SourceFocus {
  return { path: file.path, version: file.version, row, column };
}

test('CSV and TSV preserve physical lines, quoted separators, newlines and exact source text', () => {
  const table = sourceRows('p.CSV', '\ufeff编号,描述,金额\r\nAA,"a,""b""\r\nc",14.80\r\n\r\nBB,红,9\r\n');
  assert.deepEqual(table, {
    complete: true,
    rows: [
      { row: 1, cells: ['编号', '描述', '金额'] },
      { row: 2, cells: ['AA', 'a,"b"\r\nc', '14.80'] },
      { row: 5, cells: ['BB', '红', '9'] },
    ],
  });
  assert.deepEqual(sourceRows('b.tsv', '名称\t重量\r"左\t箱"\t3\r右\t0').rows[1], {
    row: 2,
    cells: ['左\t箱', '3'],
  });
});

test('malformed and excessive records do not become complete tables', () => {
  for (const text of [
    'a,b\nx,"1',
    'a,b\nx,"a"0',
    'a,b\nx',
    'a,b\nx,0,',
    'a,b\nx,a"b',
    'a,b\n1,\0',
    'a,b\n' + '1,x\n'.repeat(4096),
    ','.repeat(64),
    'a'.repeat(8193),
  ]) {
    const table = sourceRows('a.csv', text);
    assert.equal(table.complete, false);
    assert.ok(table.reason);
  }
  assert.equal(sourceRows('r.md', 'a|b\n-|-\nx|2|3').complete, false);
  assert.equal(sourceRows('r.txt', 'x'.repeat(200_001)).complete, false);
  const headers = ('a|'.repeat(63) + 'a\n' + '-|'.repeat(63) + '-\n\n').repeat(641);
  assert.equal(sourceRows('r.md', headers).complete, false);
});

test('Chinese prose locates exact numeric tokens by page or physical line, never verifies a claim', () => {
  const source = original(
    '编号 Q32，132 元或 32.2 元。\n\n已收到 ￥32.00 元。\r下一批 -32 元。\n=32 * 2',
    '流水.txt',
  );
  const output = delivery('结算金额为 32 元。', '说明.md');
  const trace = traceDeliveryNumber('¥32', [source, output]);
  assert.equal(trace.status, 'located');
  assert.deepEqual(
    trace.hits.map((item) => [item.path, item.version, item.row, item.column]),
    [
      [source.path, source.version, 3, 1],
      [output.path, output.version, 1, 1],
    ],
  );
  assert.deepEqual(
    traceDeliveryNumber('-32', [source]).hits.map((hit) => hit.row),
    [4],
  );
  assert.equal(traceDeliveryNumber('3', [source]).status, 'unknown');
  assert.equal(traceDeliveryNumber('32元或33元', [source]).status, 'unknown');
  assert.equal(
    traceDeliveryNumber('32', [
      { ...output, path: '说明.pdf', rows: [{ page: 3, row: 2, cells: ['金额 32 元'] }] },
    ]).hits[0].page,
    3,
  );
  assert.deepEqual(trace.checks, []);
});

test('Markdown alignment rows are not records and escaped pipes stay inside the original field', () => {
  const source = original('名称\t重量\n红|箱\t4\n黑箱\t6', '称重.tsv');
  const result = delivery(
    '# 清单\n\n| 名称 | 重量 |\n| :--- | ---: |\n| 黑箱 | 6 |\n| 红\\|箱 | 4 |\n| 合计 | 10 |\n结束',
    '报告.md',
  );
  const check = traceDeliveryNumber('4', [source, result], focus(result, 6, 2));
  assert.equal(check.status, 'matched');
  const item = check.checks.find((entry) => entry.label.includes('红|箱'))!;
  assert.deepEqual(
    item.sources.map((hit) => hit.row),
    [2],
  );
  assert.deepEqual(
    item.results.map((hit) => hit.row),
    [6],
  );
  assert.equal(item.actual, '4');
  assert.equal(traceDeliveryNumber('4', [source, result], focus(result, 5, 2)).status, 'located');
  assert.notEqual(
    traceDeliveryNumber('4', [source, delivery('```\na|b\n-|-\nx|4\n```', '代码.md')]).status,
    'matched',
  );
});

test('flat JSON records use the physical source lines and exact decimal products, even after reordering', () => {
  const source = original(
    '[\n{"id":"c","count":3,"price":0.1},\n{"price":0.25,"id":"d","count":2}\n]',
    '出入库.json',
  );
  const result = delivery('订单号,单价,金额,数量\nd,0.25,0.50,2\nc,0.1,0.30,3\n合计,,0.80,5');
  const trace = traceDeliveryNumber('￥0.80', [source, result], focus(result, 4, 3));
  assert.equal(trace.status, 'matched');
  assert.deepEqual(
    trace.hits.map((hit) => hit.row),
    [4],
  );
  const detail = trace.checks.find((item) => item.label === 'c · 金额')!;
  assert.equal(detail.expression, '3 × 0.1 = 0.3');
  assert.deepEqual(
    detail.sources.map((hit) => [hit.row, hit.column, hit.version]),
    [
      [2, 2, source.version],
      [2, 3, source.version],
    ],
  );
  assert.deepEqual(
    detail.results.map((hit) => [hit.row, hit.column, hit.version]),
    [[3, 3, result.version]],
  );
  assert.equal(trace.checks.find((item) => item.label === '金额列合计')?.expected, '0.8');
  assert.equal(trace.checks.find((item) => item.label === '数量列合计')?.actual, '5');
  assert.ok(trace.checks.every((item) => item.status === 'matched'));
  assert.deepEqual(traceDeliveryNumber('0.80', JSON.parse(JSON.stringify([source, result]))), trace);
});

test('a correct total does not hide two compensating row edits or a changed unit price', () => {
  const source = original('编号,数量,单价\nP1,3,8\nP2,8,2');
  const result = delivery('编号,数量,单价,金额\nP1,2,9,18\nP2,11,2,22\n总计,,,40');
  const trace = traceDeliveryNumber('40', [source, result]);
  assert.equal(trace.status, 'mismatch');
  assert.deepEqual(
    trace.checks.filter((check) => check.status === 'mismatch').map((check) => check.label),
    ['P1 · 数量', 'P2 · 数量', '数量列合计', 'P1 · 单价', 'P1 · 金额', 'P2 · 金额'],
  );
  assert.equal(trace.checks.find((check) => check.label === '金额列合计')?.status, 'matched');
  const first = trace.checks.find((check) => check.label === 'P1 · 金额')!;
  assert.equal(first.expected, '24');
  assert.equal(first.actual, '18');
  assert.equal(first.results[0].cells[3], '18');
});

test('multiple independent measures and their totals are recomputed, including zero and negatives', () => {
  const source = original('项目,本期,上期\n东,0,10\n北,-9,12');
  const correct = delivery('项目,上期,本期\n北,12,-9\n东,10,0\n总计,22,-9');
  const changed = delivery('项目,上期,本期\n北,12,-8\n东,10,0\n总计,22,-9');
  const trace = traceDeliveryNumber('22', [source, correct]);
  assert.equal(trace.status, 'matched');
  assert.deepEqual(
    trace.checks.filter((check) => check.label.endsWith('列合计')).map((check) => check.actual),
    ['22', '-9'],
  );
  const other = traceDeliveryNumber('22', [source, changed]);
  assert.equal(other.status, 'mismatch');
  assert.equal(other.checks.find((check) => check.label === '交付表 · 本期合计')?.expected, '-8');
});

test('verify a stated total separately from a computed column sum and never silently round', () => {
  const source = original('id,amount\nA,"1,200.13"\nB,0.01');
  const exact = delivery('id,amount\nB,0.01\nA,1200.13');
  const stale = delivery('id,amount\nB,0.01\nA,1200.13\ntotal,1200.15');
  assert.equal(traceDeliveryNumber('1,200.14', [source, exact]).status, 'matched');
  assert.equal(traceDeliveryNumber('1200.15', [source, stale]).status, 'mismatch');
  assert.notEqual(traceDeliveryNumber('1200.14', [source, stale]).status, 'matched');
  const huge = original('[{"id":"A","amount":9007199254740993}]', 'data.json');
  assert.equal(
    traceDeliveryNumber('9007199254740992', [huge, delivery('id,amount\nA,9007199254740992')]).status,
    'mismatch',
  );
  assert.notEqual(
    traceDeliveryNumber('0.01', [original('id,qty,price\nA,0.00001,0.0001'), delivery('id,amount\nA,0.01')])
      .status,
    'matched',
  );
});

test('duplicate keys, unverifiable records, partial versions or identical snapshots never count as proof', () => {
  const source = original('id,数量\nx,1\ny,2');
  const result = delivery('id,数量\nx,1\ny,2\n合计,3');
  for (const docs of [
    [result],
    [source],
    [{ ...source, complete: false }, result],
    [source, { ...result, complete: false }],
    [{ ...source, version: '' }, result],
    [source, { ...source, role: 'result' as const }],
    [source, { ...source, version: 'another-archive' }, result],
    [original('id,数量\nx,1\nx,2'), result],
    [source, delivery('id,数量\ny,1\ny,2\n合计,3')],
    [original('id,数量\nx,1'), result],
    [original('id,数量\nx,=1\ny,2'), result],
    [original('id,数量,数量\nx,1,3\ny,2,3'), result],
    [original('[{"id":"x","数量":0,"数量":1},{"id":"y","数量":2}]', 'data.json'), result],
  ])
    assert.notEqual(traceDeliveryNumber('3', docs).status, 'matched');
  assert.equal(
    traceDeliveryNumber('3', [source, result], { ...focus(result), version: 'old' }).status,
    'unknown',
  );
});

test('Office cells are bound to sheet and original row, not inferred by identical numbers elsewhere', () => {
  const source = original('id,总分\nx,18\ny,22');
  const file = delivery('id,总分\nx,18\ny,22\n合计,40');
  const excel = {
    ...file,
    path: '结果.xlsx',
    rows: file.rows.map((row) => ({ ...row, row: row.row + 2, sheet: '复选' })),
  };
  const coordinate = { ...focus(excel, 6, 2), sheet: '复选' };
  assert.equal(traceDeliveryNumber('40', [source, file, excel]).status, 'located');
  assert.equal(traceDeliveryNumber('40', [source, file, excel], coordinate).status, 'matched');
  assert.equal(
    traceDeliveryNumber('40', [source, excel], { ...coordinate, sheet: '初选' }).status,
    'located',
  );
  assert.equal(
    traceDeliveryNumber('40', [source, { ...excel, complete: false }], coordinate).status,
    'located',
  );
  assert.equal(traceDeliveryNumber('40', [source, excel], { ...coordinate, column: 1 }).status, 'located');
});

test('limit the aggregate input and output, never returning truncated proof as a successful trace', () => {
  const rows = Array.from({ length: 400 }, (_, i) => 'v' + i + ',1').join('\n');
  const source = original('id,数量\n' + rows);
  const result = delivery('id,数量\n' + rows + '\n合计,400');
  const limited = traceDeliveryNumber('1', [source, result]);
  assert.equal(limited.status, 'located');
  assert.equal(limited.hits.length, 80);
  assert.equal(limited.checks.length, 0);
  assert.equal(traceDeliveryNumber('400', [source, result]).status, 'located');
  assert.equal(
    traceDeliveryNumber(
      '1',
      Array.from({ length: 33 }, (_, index) => ({ ...source, version: String(index) })),
    ).status,
    'unknown',
  );
});

test('an unrelated literal in prose or an identifier is not verified by a coincidental column sum', () => {
  const source = original('id,qty\nA,2\nB,3');
  const result = delivery('上月金额 ¥5\n\nid|qty\n---|---\nA|2\nB|3', '说明.md');
  assert.equal(traceDeliveryNumber('5', [source, result]).status, 'located');
  assert.equal(traceDeliveryNumber('¥5', [source, result]).status, 'located');
  assert.notEqual(traceDeliveryNumber('¥5', [source, delivery('id,qty\nA,2\nB,3')]).status, 'matched');
  const data = 'id,qty\n5,2\n6,3';
  assert.equal(traceDeliveryNumber('5', [original(data), delivery(data)]).status, 'located');
  assert.notEqual(traceDeliveryNumber('5', [source, result], focus(result, 0, 0)).status, 'matched');
});

test('a short Markdown row cannot turn the rest of the table into ignored prose', () => {
  const source = original('|id|amount|\n|---|---|\n|A|10|\n|B|\n|C|999|', '明细.md');
  assert.equal(source.complete, false);
  assert.notEqual(traceDeliveryNumber('10', [source, delivery('id,amount\nA,10')]).status, 'matched');
});

test('text location never backtracks into percentages, precision, grouped digits or signs', () => {
  const source = original('涨幅 42.25%。\n票数 42,950%。\n昨日 −42，今日 +42。\n代码 42.9X。', '摘要.txt');
  assert.deepEqual(
    traceDeliveryNumber('42', [source]).hits.map((hit) => hit.row),
    [3],
  );
  assert.deepEqual(
    traceDeliveryNumber('-42', [source]).hits.map((hit) => hit.row),
    [3],
  );
});

test('more than one JSON record on the same line keeps a distinct record locator', () => {
  const source = original('[{"id":"A","amount":10},{"id":"B","amount":10}]', '条目.json');
  const trace = traceDeliveryNumber('10', [source, delivery('id,amount\nA,10\nB,10')]);
  assert.equal(trace.status, 'matched');
  assert.deepEqual(
    trace.hits.filter((point) => point.path === source.path).map((point) => [point.row, point.record]),
    [
      [1, 1],
      [1, 2],
    ],
  );
});

test('prose or a PDF with a single possible total links the inputs without certifying unseen detail', () => {
  const source = original('编号,件数,单价\n甲,3,7.12\n乙,2,1.45');
  const file = delivery('本期总计 24.26 元', '通知.txt');
  const trace = traceDeliveryNumber('¥24.26', [source, file]);
  assert.equal(trace.status, 'located');
  assert.equal(trace.checks.length, 1);
  const candidate = trace.checks[0];
  assert.equal(candidate.status, 'unknown');
  assert.equal(candidate.expression, '3 × 7.12 + 2 × 1.45 = 24.26');
  assert.deepEqual(candidate.results, []);
  assert.deepEqual(
    candidate.sources.map((point) => point.row),
    [2, 2, 3, 3],
  );
  assert.deepEqual(traceDeliveryNumber('24.26', [{ ...source, complete: false }, file]).checks, []);
  const ambiguous = original('id,净重,毛重\n甲,1,2\n乙,2,1');
  assert.deepEqual(traceDeliveryNumber('3', [ambiguous, delivery('重量 3', 'r.txt')]).checks, []);
});

test('renderer token offsets preserve Unicode and currency and share the exact tracing grammar', () => {
  const text = '📌 已收 ¥ 1,294.20，退款 22 元。A44 调整 42.53%。\r\n=SUM(D9:D11)*45\n余量 −7 件。';
  const tokens = numericTokens(text);
  assert.deepEqual(
    tokens.map((token) => token.text),
    ['¥ 1,294.20', '22 元', '−7'],
  );
  for (const token of tokens) {
    assert.equal(text.slice(token.index, token.index + token.text.length), token.text);
    assert.equal(traceDeliveryNumber(token.text, [original(text, '原件.txt')]).hits.length, 1);
  }
  assert.deepEqual(numericTokens('1'.repeat(200_001)), []);
  assert.equal(numericTokens('1 '.repeat(8_000)).length, 5000);
});

test('dates, clock readings and order IDs are not split into links for unrelated quantities', () => {
  const line =
    'Y-04 2026-06-12 16:30，2026年6月12日，６月８日，２１：４５，08:15:05，2026/6/12。金额：26 元，数量 12';
  assert.deepEqual(
    numericTokens(line).map((x) => x.text),
    ['26 元', '12'],
  );
  assert.equal(traceDeliveryNumber('16', [original(line, '通知.txt')]).status, 'unknown');
  assert.deepEqual(
    numericTokens('合计：12.50 元；退货 -9').map((x) => x.text),
    ['12.50 元', '-9'],
  );
});

test('implicit totals preserve a unique numeric binding and reject ambiguity within or across files', () => {
  const table = 'id,qty,amount\nA,2,6\nB,3,7';
  const source = original(table);
  const result = delivery(table);
  for (const value of ['13', '13.00', '￥13']) {
    const trace = traceDeliveryNumber(value, [source, result]);
    assert.equal(trace.status, 'matched');
    assert.deepEqual(trace.checks.filter(check => check.kind === 'implicit-total').map(check => check.actual), ['13']);
  }
  const ambiguous = delivery('id,qty,amount\nA,9,6\nB,4,7', '另一份.csv');
  for (const docs of [[source, ambiguous], [source, result, ambiguous], [source, ambiguous, result]]) {
    const trace = traceDeliveryNumber('13', docs);
    assert.equal(trace.status, 'unknown');
    assert.deepEqual(trace.checks, []);
    assert.match(trace.reason, /多个|多列/);
  }
  const literal = delivery('id,qty,amount\nA,13,6\nB,3,7');
  assert.ok(!traceDeliveryNumber('13', [source, literal]).checks.some(check => check.kind === 'implicit-total'));
});

test('source and result self-checks retain the side that supplied each stated total', () => {
  const source = original('id,amount\nA,2\nB,3\ntotal,99');
  const result = delivery('id,amount\nA,2\nB,3\ntotal,5');
  const trace = traceDeliveryNumber('5', [source, result]);
  assert.equal(trace.status, 'mismatch');
  assert.equal(trace.checks.find(c => c.kind === 'source-total')?.actual, '99');
  assert.equal(trace.checks.find(c => c.kind === 'result-total')?.actual, '5');
});
