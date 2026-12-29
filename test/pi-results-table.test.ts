import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sourceRows } from '../src/pi/delivery-source-rows';
import { filterTable } from '../src/pi/renderer/read-table';
import { ChatTable, messageTable, tableKey } from '../src/pi/renderer/ChatTable';
import { ResultsTable } from '../src/pi/renderer/ResultsTable';
import { workTab } from '../src/pi/renderer/workspace-tabs';

test('filter the entire read-only sheet while retaining original record coordinates', () => {
  const csv = ['分区,金额,人数,进度,编号,说明', '北区,0.1,2 人,10%,0003,"含\n换行"', '南区,0.2,3 人,20%,0004,普通',
    '北区1,0.3,4 人,20%,0005,普通', '合计,0.6,9 人,50%,,'].join('\n');
  const [head, ...rows] = sourceRows('table.csv', csv).rows;
  const all = filterTable(rows, head.cells, '');
  assert.deepEqual(all.sums, [undefined, '0.6', '9 人', undefined, undefined, undefined]);
  assert.equal(all.visible.length, 4);
  const selected = filterTable(rows, head.cells, '北区', 0);
  assert.equal(selected.total, 3);
  assert.equal(selected.count, 2);
  assert.equal(selected.sums[1], '0.4');
  assert.deepEqual(selected.visible.map(r => r.row), [2, 5]);
  assert.equal(filterTable(rows, head.cells, '普通', 0).count, 0);
  assert.equal(filterTable(rows, head.cells, '普通').count, 2);
  assert.equal(filterTable(rows, head.cells, '未知').sums[1], undefined);
  assert.equal(rows[3].cells[1], '0.6');
});

test('avoid inferring numeric values from mixed units, dates and percentages', () => {
  const [head, ...rows] = sourceRows('data.tsv', '条目\t数量\t价格\t时间\t金额\n甲\t2 件\t95%\t01:20\t1,002.30\n乙\t4 份\t90%\t02:22\t-0.10').rows;
  assert.deepEqual(filterTable(rows, head.cells, '').sums, [undefined, undefined, undefined, undefined, '1002.20']);
  const html = renderToStaticMarkup(createElement(ResultsTable, { name: '结果', rows: [head, ...rows] }));
  assert.match(html, /小计/);
  assert.match(html, /1002.20/);
  assert.match(html, /当前 2 \/ 2 行/);
});

test('a chat table routes by message and table identity without copying message data into the tab', () => {
  const table = { kind: 'table' as const, header: ['列', '值'], rows: [['新值','1']], alignment: [undefined,undefined] };
  const id = tableKey(table);
  const text = '|列|值|\n|---|---|\n|旧值|0|\n\n|列|值|\n|---|---|\n|新值|1|';
  const message = { role: 'assistant' as const, id: 'msg', text, at: 1 };
  assert.deepEqual(messageTable(message, id), table);
  assert.equal(messageTable({ ...message, text: text.replace('新值','变化') }, id), undefined);
  assert.equal(messageTable({ ...message, text: '```md\n' + text + '\n```' }, id), undefined);
  assert.equal(messageTable({ ...message, running: true }, id), undefined);
  const tab = workTab('s', { tab: 'table', tableKey: id, messageId: 'msg' });
  assert.doesNotMatch(JSON.stringify(tab), /新值/);
  assert.match(renderToStaticMarkup(createElement(ChatTable,{ table, open() {}, children:'表格' })), /在工作台查看/);
});
