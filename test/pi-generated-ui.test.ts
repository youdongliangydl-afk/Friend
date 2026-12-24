import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionMessageEntry, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { displayMessage } from '../src/pi/engine-history';
import {
  evaluateGeneratedCalculator,
  generatedCalculatorDraft,
  generatedTableDraft,
  generatedTotals,
  MAX_GENERATED_UI_CHARS,
  parseGeneratedNumber,
  readGeneratedUI,
  validateGeneratedUI,
  validSliderValue,
  visibleGeneratedRows,
  type GeneratedCalculator,
  type GeneratedTable,
} from '../src/pi/generated-ui';
import { toolFactory } from '../src/pi/tool-execution';
import { addGeneratedUITool } from '../src/pi/tool-ui';
import type { PiToolReceipt } from '../src/pi/tool-types';

const table: GeneratedTable = {
  kind: 'table',
  title: '方案比较',
  description: '示例预算',
  columns: [
    { label: '方案', type: 'text' },
    { label: '费用', type: 'number', unit: '元/月' },
    { label: '时延', type: 'number', unit: 'ms' },
  ],
  rows: [
    ['A', 80, 200],
    ['B', 120, 150],
    ['C', 95, null],
  ],
  view: 'table',
};

const calculator: GeneratedCalculator = {
  kind: 'calculator',
  title: '月预算测算',
  sliders: [
    { id: 'calls', label: '请求量', min: 1000, max: 100000, step: 1000, value: 5000, unit: '次/月' },
    { id: 'price', label: '单次费用', min: 0.02, max: 0.2, step: 0.01, value: 0.05, unit: '元' },
  ],
  metrics: [
    { label: '方案A', formula: '50 + calls * price', unit: '元/月', decimals: 2 },
    { label: '方案B', formula: '20 + calls * price * 1.2', unit: '元/月', decimals: 2 },
  ],
};

test('strict comparison payloads preserve literal text, units, and unknown cells', () => {
  assert.deepEqual(validateGeneratedUI(table), table);
  const literal: GeneratedTable = { ...table, rows: [['<img src="https://example.com">', 80, null]] };
  assert.deepEqual(readGeneratedUI(JSON.stringify(literal)), literal);
  const textOnly = {
    kind: 'table',
    title: 'Notes',
    columns: [{ label: 'Note', type: 'text' }],
    rows: [['one'], ['two']],
  };
  assert.deepEqual(validateGeneratedUI(textOnly), textOnly);
  for (const invalid of [
    { ...table, title: '   ' },
    { ...table, html: '<script>alert(1)</script>' },
    { ...table, sliders: calculator.sliders, metrics: calculator.metrics },
    { ...table, columns: [{ label: 'A', type: 'text', onClick: 'fetch()' }], rows: [['value']] },
    {
      ...table,
      columns: [
        { label: 'A', type: 'text' },
        { label: ' A ', type: 'number' },
      ],
      rows: [['value', 1]],
    },
    { ...table, rows: [['A', 80]] },
    { ...table, rows: [['A', '80', 200]] },
    { ...table, rows: [['A', 80, { url: 'http://example.com' }]] },
    { ...table, rows: [['A', NaN, 0]] },
    { ...table, rows: [['A', Infinity, 0]] },
    { ...table, rows: [['A', 1e13, 0]] },
    { ...textOnly, view: 'line' },
    { ...table, rows: Array.from({ length: 51 }, () => ['A', 1, 2]) },
    { ...table, rows: [['x'.repeat(201), 1, 2]] },
    JSON.parse(JSON.stringify(table).replace('"label":"方案"', '"label":"方案","__proto__":{"x":1}')),
  ]) {
    assert.throws(() => validateGeneratedUI(invalid));
  }
  const large = {
    ...table,
    columns: Array.from({ length: 8 }, (_, i) => ({ label: String(i), type: 'text' })),
    rows: Array.from({ length: 50 }, () => Array(8).fill('x'.repeat(200))),
  };
  assert.throws(() => validateGeneratedUI(large), /过长/);
  assert.equal(readGeneratedUI(' '.repeat(MAX_GENERATED_UI_CHARS + 1)), undefined);
  assert.equal(readGeneratedUI('{"kind":"table"}'), undefined);
  assert.equal(readGeneratedUI('{'), undefined);
});

test('exactly repeated label units are shown once while other parentheses are preserved', () => {
  const duplicate: GeneratedTable = {
    ...table,
    columns: [
      table.columns[0],
      { label: '费用（元/月）(元/月)', type: 'number', unit: '元/月' },
      { label: '时延(预计)', type: 'number', unit: 'ms' },
    ],
  };
  assert.deepEqual(validateGeneratedUI(duplicate), {
    ...duplicate,
    columns: [table.columns[0], table.columns[1], duplicate.columns[2]],
  });
  assert.deepEqual(readGeneratedUI(JSON.stringify(duplicate)), validateGeneratedUI(duplicate));
  assert.equal(duplicate.columns[1].label, '费用（元/月）(元/月)');
  const measured: GeneratedCalculator = {
    ...calculator,
    sliders: [{ ...calculator.sliders[0], label: '请求量 (次/月)' }, calculator.sliders[1]],
    metrics: [{ ...calculator.metrics[0], label: '方案A（元/月）' }, calculator.metrics[1]],
  };
  assert.deepEqual(validateGeneratedUI(measured), calculator);
  assert.throws(() =>
    validateGeneratedUI({
      ...duplicate,
      columns: [duplicate.columns[1], table.columns[1], table.columns[2]],
    }),
  );
});

test('selection indexes remain meaningful across sorting/filtering, edited values and incomplete totals', () => {
  assert.deepEqual(visibleGeneratedRows(table.rows, 'b'), [1]);
  assert.deepEqual(visibleGeneratedRows(table.rows, '95'), [2]);
  assert.deepEqual(visibleGeneratedRows(table.rows, '', { column: 1, direction: 'ascending' }), [0, 2, 1]);
  assert.deepEqual(visibleGeneratedRows(table.rows, '', { column: 1, direction: 'descending' }), [1, 2, 0]);
  assert.deepEqual(visibleGeneratedRows(table.rows, '', { column: 2, direction: 'descending' }), [0, 1, 2]);
  assert.deepEqual(visibleGeneratedRows(table.rows, '', { column: 2, direction: 'ascending' }), [1, 0, 2]);
  const edited = structuredClone(table.rows);
  edited[1][1] = 125;
  const selected = new Set([1, 2]);
  assert.deepEqual(visibleGeneratedRows(edited, 'A'), [0]);
  const totals = generatedTotals(table.columns, edited, selected);
  assert.deepEqual(
    totals.map(({ total, count }) => ({ total, count })),
    [
      { total: 220, count: 2 },
      { total: 150, count: 1 },
    ],
  );
  const draft = generatedTableDraft(table, edited, selected);
  assert.match(draft, /方案=B，费用=125 元\/月，时延=150 ms/);
  assert.match(draft, /方案=C，费用=95 元\/月，时延=未知/);
  assert.match(draft, /费用=220 元\/月/);
  assert.match(draft, /时延=150 ms（已知 1\/2 行）/);
  assert.doesNotMatch(draft, /方案=A/);
  assert.equal(parseGeneratedNumber('-2.5e-3'), -0.0025);
  assert.equal(parseGeneratedNumber('0x10'), undefined);
  assert.equal(parseGeneratedNumber('Infinity'), undefined);
  assert.equal(parseGeneratedNumber('1e13'), undefined);
});

test('calculations are deterministic decimal ASCII arithmetic on known sliders and preserve current results in a draft', () => {
  assert.deepEqual(validateGeneratedUI(calculator), calculator);
  assert.deepEqual(evaluateGeneratedCalculator(calculator, [5000, 0.05]), [300, 320]);
  assert.deepEqual(evaluateGeneratedCalculator(calculator, [10000, 0.1]), [1050, 1220]);
  assert.deepEqual(evaluateGeneratedCalculator(calculator, [5000, 0.051]), [null, null]);
  assert.equal(validSliderValue(calculator.sliders[1], 0.08), true);
  assert.equal(validSliderValue(calculator.sliders[1], 0.085), false);
  const draft = generatedCalculatorDraft(calculator, [10000, 0.1]);
  assert.match(draft, /请求量=10,000 次\/月/);
  assert.match(draft, /单次费用=0\.1 元/);
  assert.match(draft, /方案A=1,050\.00 元\/月/);
  const arithmetic: GeneratedCalculator = {
    ...calculator,
    metrics: [
      { label: '优先级', formula: '1 + 2 * 3 - (4 + 3) / .5' },
      { label: '结合律', formula: '20 / 2 / 5 + 10 - 3 - 2' },
      { label: '符号', formula: '-(price + .45) * 2 + +1e1' },
      { label: '分母为零', formula: '1 / (calls - 5000)' },
      { label: '超出范围', formula: '1 / (1e308 * 1e308)' },
    ],
  };
  assert.deepEqual(validateGeneratedUI(arithmetic), arithmetic);
  assert.deepEqual(evaluateGeneratedCalculator(arithmetic, [5000, 0.05]), [-7, 7, 9, null, null]);
  assert.match(generatedCalculatorDraft(arithmetic, [5000, 0.05]), /分母为零=不可计算/);
  const singleStep: GeneratedCalculator = {
    ...calculator,
    sliders: [{ id: 'p', label: '参数', min: 0.1, max: 0.3, step: 0.2, value: 0.1 }],
    metrics: [{ label: '输出', formula: 'p' }],
  };
  assert.deepEqual(validateGeneratedUI(singleStep), singleStep);
});

test('invalid slider definitions, extra nested fields and executable or unknown formula constructs are rejected', () => {
  for (const invalid of [
    { ...calculator, columns: table.columns, rows: table.rows },
    { ...calculator, sliders: [{ ...calculator.sliders[0], step: 0 }] },
    { ...calculator, sliders: [{ ...calculator.sliders[0], step: 3 }] },
    { ...calculator, sliders: [{ ...calculator.sliders[0], value: 5001 }] },
    { ...calculator, sliders: [{ ...calculator.sliders[0], max: 1 }] },
    { ...calculator, sliders: [{ ...calculator.sliders[0], remoteUrl: 'https://example.com' }] },
    { ...calculator, sliders: [calculator.sliders[0], { ...calculator.sliders[1], id: 'calls' }] },
    { ...calculator, sliders: [{ ...calculator.sliders[0], id: '__proto__' }] },
    { ...calculator, metrics: [{ ...calculator.metrics[0], decimals: 9 }] },
    { ...calculator, metrics: [{ ...calculator.metrics[0], html: '<script>0</script>' }] },
  ])
    assert.throws(() => validateGeneratedUI(invalid));
  for (const formula of [
    'window.location',
    'fetch("https://example.com")',
    'calls.constructor',
    'price[0]',
    'Math.round(price)',
    'calls ** 2',
    'unknown + 1',
    'calls; 1',
    '1e309',
    '(1 + 2',
    '1 2',
    '',
  ])
    assert.throws(
      () => validateGeneratedUI({ ...calculator, metrics: [{ label: 'Result', formula }] }),
      formula,
    );
});

test('show_ui returns only a validated Pi receipt and re-renders from the saved result content', async () => {
  const definitions: ToolDefinition[] = [];
  const receipts: PiToolReceipt[] = [];
  addGeneratedUITool(
    toolFactory(
      {
        workspace: '/unused',
        onReceipt: (receipt) => {
          receipts.push(receipt);
        },
      },
      () => true,
      definitions,
    ),
  );
  assert.equal(definitions.length, 1);
  const tool = definitions[0];
  assert.equal(tool.name, 'show_ui');
  assert.equal(Reflect.get(tool.parameters, 'type'), 'object');
  const execute = (input: Record<string, unknown>, signal?: AbortSignal) =>
    tool.execute('ui', input, signal, undefined, undefined as never);
  const result = await execute(table);
  assert.equal(result.isError, false);
  assert.equal((result.details as PiToolReceipt).status, 'ok');
  assert.deepEqual(result.details, receipts[0]);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(table) }]);
  const entry: SessionMessageEntry = {
    type: 'message',
    id: 'saved-ui',
    parentId: null,
    timestamp: new Date(1).toISOString(),
    message: {
      role: 'toolResult',
      toolCallId: 'ui',
      toolName: 'show_ui',
      content: result.content,
      details: JSON.parse(JSON.stringify(result.details)),
      isError: false,
      timestamp: 1,
    },
  };
  const history = displayMessage(entry);
  assert.ok(history);
  assert.equal(history.tool, 'show_ui');
  assert.deepEqual(readGeneratedUI(history.text), table);
  const measured = await execute(calculator);
  assert.equal(measured.isError, false);
  assert.equal((await execute({ ...table, rows: [[null]] })).isError, true);
  assert.equal(
    (await execute({ ...calculator, metrics: [{ label: 'Bad', formula: 'fetch(price)' }] })).isError,
    true,
  );
  const abort = new AbortController();
  abort.abort();
  assert.equal(((await execute(table, abort.signal)).details as PiToolReceipt).status, 'cancelled');
  const disabled: ToolDefinition[] = [];
  addGeneratedUITool(toolFactory({ workspace: '/unused' }, () => false, disabled));
  assert.deepEqual(disabled, []);
});
