import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DeliveryDocument } from '../src/pi/delivery-view-contract';
import type { Message } from '../src/pi/shared';
import type { ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { sourceRows } from '../src/pi/delivery-source';
import { DeliveryBodies, DeliveryPreviewButton, DeliveryReader, deliveryNumbers } from '../src/pi/renderer/DeliveryReader';
import { DeliveryAudit } from '../src/pi/renderer/DeliveryAudit';
import { DeliveryDocumentPage, fileTarget, positionFor } from '../src/pi/renderer/DeliveryDocumentPage';
import {
  bodyTarget, columnName, deliveryFigure, figureEntry, numericParts, priorDocument, resolveReceipt, savedOffset, sourceLocation, summaryRef,
} from '../src/pi/renderer/delivery-reader';

function fixture() {
  const body = { source: 'work-final' as const, sessionId: 'session', runId: 'run', inputId: 'input',
    messageId: 'answer', sha256: 'a'.repeat(64), characters: 30, lines: 3, version: 'body', text: '第一行\r\n第二行 46 元\n<strong>原文</strong>' };
  const file = { version: 'v1', sessionId: 'session', path: '表.csv', at: 1, snapshotAvailable: true };
  const entry = { reportId: 'report', taskId: 'task', runId: 'run' };
  const card = {
    task: { id: entry.taskId, sessionId: 'session', status: 'done' },
    status: 'done', runId: entry.runId, files: [file],
  } as ReceiptCard;
  const item = { ...entry, matterId: 'matter', files: [file], readSources: [], sessionId: 'session', title: '物料', summary: '已交付', body };
  const message: Message = { id: entry.reportId, at: 1, role: 'assistant', text: '合计 46 元',
    personalDelivery: { id: entry.reportId, delegationId: 'delegation', at: 1, items: [item] } };
  const reports = new Map([[message.id, [card]]]);
  const html = () => renderToStaticMarkup(h(DeliveryReader, { reports, readOnly: false, children: [
    deliveryNumbers(message, [card], message.text),
    h(DeliveryBodies, { key: 'body', message, cards: [card] }),
    h(DeliveryPreviewButton, { key: 'file', reportId: message.id, card, file }),
  ] }));
  return { message, card, entry, file, reports, html };
}

test('Personal renders exact original lines separately from the summary, including body-only receipts', () => {
  const { card, message, html } = fixture();
  assert.match(html(), /data-delivery-preview="true" data-file-version="v1"/);
  card.files = [];
  const markup = html();
  assert.match(markup, /data-delivery-body="body"/);
  assert.match(markup, /复制正文/);
  assert.match(markup, /第一行\r\n第二行/);
  assert.match(markup, /&lt;strong&gt;原文&lt;\/strong&gt;/);
  assert.doesNotMatch(markup, /data-delivery-preview/);
  assert.equal(markup.match(/data-review-number/g)?.length, 2);
  const item = message.personalDelivery!.items[0];
  item.summary = item.body!.text;
  assert.match(html(), /aria-expanded="false"/);
  assert.doesNotMatch(html(), /<pre/);
  assert.match(html(), /复制正文/);
});

test('only the bound run and report can show content, and ambiguous summaries never infer a producer', () => {
  const { entry, message, card, html } = fixture();
  assert.deepEqual(summaryRef(message, [card]), entry);
  const report = message.personalDelivery!;
  report.items.push({ ...report.items[0], taskId: 'other' });
  assert.equal(summaryRef(message, [card]), undefined);
  report.items.pop();
  card.runId = 'another';
  assert.doesNotMatch(html(), /data-delivery-body|data-review-number/);
  card.runId = entry.runId;
  card.status = 'failed';
  assert.doesNotMatch(html(), /data-delivery-body|data-review-number|data-delivery-preview/);
  card.status = 'done';
  report.id = 'stale';
  assert.doesNotMatch(html(), /data-delivery-body|data-review-number/);
});

test('a removed card, withdrawn project, switched run, or same-path new version closes the active reader', () => {
  const { entry, file, reports, card } = fixture();
  const opened = { ...entry, file };
  assert.equal(resolveReceipt(opened, reports), card);
  assert.equal(resolveReceipt(opened, new Map()), undefined);
  assert.equal(resolveReceipt({ ...opened, runId: 'old' }, reports), undefined);
  card.files = [{ ...file, version: 'new' }];
  assert.equal(resolveReceipt(opened, reports), undefined);
  card.files = [{ ...file, snapshotAvailable: false }];
  assert.equal(resolveReceipt(opened, reports), undefined);
  card.task.projectParticipation = { ownerId: 'owner', token: 'project', directory: { dev: 1, ino: 1 }, withdrawn: true };
  assert.equal(resolveReceipt(entry, reports), undefined);
});

test('selection translates LF offsets to original CRLF without cutting a UTF-16 surrogate pair', () => {
  const body = { version: 'b', text: '甲\r\n🙂乙\r\n丙' };
  assert.equal(savedOffset(body.text, 2), 3);
  const selected = bodyTarget(body, savedOffset(body.text, 2), savedOffset(body.text, 6));
  assert.deepEqual(selected, { kind: 'body', version: 'b', start: 3, end: 8, text: '🙂乙\r\n' });
  for (const [start, end] of [[-1, 1], [3, 4], [4, 5], [1, 3], [2, 60], [3, 3]]) {
    assert.equal(bodyTarget(body, start, end), undefined);
  }
});

test('money links preserve exact visible text and exclude percentages, IDs and formulas', () => {
  const text = 'AA23 有 1,420.00 元，10% 已付 ¥142\n=3*2\n另计 5 件';
  const parts = numericParts(text);
  assert.equal(parts.map(p => p.text).join(''), text);
  assert.deepEqual(parts.filter(p => p.number).map(p => p.text), ['1,420.00 元', '¥142', '5']);
  assert.equal(numericParts(text, 1).filter(p => p.number).length, 1);
  assert.equal(numericParts(text, 1).map(p => p.text).join(''), text);
});

test('PDF empty pages remain visible without a text claim, scan or rework', () => {
  const doc: DeliveryDocument = { path: '手册.pdf', version: 'pdf', role: 'result', pageCount: 2, complete: false,
    rows: [{ row: 1, page: 1, cells: ['首页'] }, { row: 1, page: 2, cells: [''] }] };
  const at = { index: 0, page: 2 };
  const html = renderToStaticMarkup(h(DeliveryDocumentPage, { doc, at, move() {}, inspect() {} }));
  assert.match(html, /第 2 页 · 提取文字/);
  assert.match(html, /没有可提取的文字/);
  assert.doesNotMatch(html, /首页|核对通过/);
  assert.equal(fileTarget(doc, at), undefined);
  doc.complete = true;
  assert.equal(fileTarget(doc, at), undefined);
  assert.deepEqual(fileTarget(doc, { index: 0, page: 1 }), { kind: 'page', page: 1, version: 'pdf' });
});

test('row navigation and rework retain original worksheet and row, refuse ambiguous JSON and read-only sources', () => {
  const doc: DeliveryDocument = { version: 'v', path: '表.xlsx', complete: true, role: 'result',
    rows: Array.from({ length: 52 }, (_, i) => ({ row: i + 2, cells: ['a', String(i)], sheet: '第二表' })) };
  const at = positionFor(doc, 2, { ...doc.rows[50], path: doc.path, version: doc.version, column: 2 });
  assert.equal(at.page, 2);
  assert.equal(at.row, 52);
  assert.equal(columnName(28), 'AB');
  assert.equal(sourceLocation({ row: 5, record: 2 }), '第 5 行 · 第 2 条');
  assert.deepEqual(fileTarget(doc, at), { kind: 'row', version: 'v', row: 52, sheet: '第二表' });
  assert.equal(fileTarget({ ...doc, role: 'source' }, at), undefined);
  assert.equal(fileTarget({ ...doc, complete: false }, at), undefined);
  assert.equal(fileTarget({ ...doc, rows: [...doc.rows, doc.rows[50]] }, at), undefined);
});

test('a renamed revision compares only against its bound prior version', () => {
  const old: DeliveryDocument = { version: 'old', path: '表.csv', complete: true, role: 'result', rows: [] };
  const revised = { ...old, version: 'new', path: '表修订.csv', previousVersion: 'old' };
  const previous = { documents: [old, { ...revised, version: 'other' }] };
  assert.equal(priorDocument(previous, revised), old);
  assert.equal(priorDocument(previous, { ...revised, previousVersion: 'missing' }), undefined);
});

test('numeric audit never turns a location or a compensating wrong total into a successful check', () => {
  const source: DeliveryDocument = { path: '原表.csv', version: 'a', role: 'source',
    ...sourceRows('原表.csv', '编号,数量,单价\nP1,3,8\nP2,8,2') };
  const result: DeliveryDocument = { path: '交付.csv', version: 'b', role: 'result',
    ...sourceRows('交付.csv', '编号,数量,单价,金额\nP1,2,9,18\nP2,11,2,22\n总计,,,40') };
  const audit = (documents: DeliveryDocument[], number = '40') =>
    renderToStaticMarkup(h(DeliveryAudit, { documents, number, search() {}, locate() {} }));
  assert.match(audit([source, result]), /data-status="mismatch"/);
  assert.match(audit([source, result]), /本项有差异/);
  assert.match(audit([result]), /data-status="located"/);
  assert.match(audit([result]), /找到相同数字/);
  assert.match(audit([source], '888'), /data-status="unknown"/);
});

test('a report with just source receipts allows inspection without inventing a body or download', () => {
  const { card, message, entry, html } = fixture();
  const item = message.personalDelivery!.items[0];
  delete item.body;
  item.files = card.files = [];
  assert.equal(summaryRef(message, [card]), undefined);
  item.inputSources = [{ path: 'origin.csv', version: 'source-1', size: 46, sha256: 'a'.repeat(64), entries: ['read1'] }];
  assert.deepEqual(summaryRef(message, [card]), entry);
  assert.match(html(), /data-preview-sources/);
  assert.match(html(), /data-review-number="46 元"/);
  assert.doesNotMatch(html(), /data-copy-body|data-delivery-body|data-delivery-preview/);
  item.inputSources.push({ ...item.inputSources[0], version: 'source-2', path: 'next.csv' });
  assert.equal(html().match(/data-preview-sources/g)?.length, 1);
  card.status = 'failed';
  assert.doesNotMatch(html(), /data-review-number|data-preview-sources/);
});

test('formatted body renders Markdown as inert text and tables, preserving the raw switch for selection', () => {
  const { message, html } = fixture();
  const body = message.personalDelivery!.items[0].body!;
  body.text = [
    '**已送达**，请核对。', '', '|状态|说明|', '|---|---|', '|正常|\x60OK\x60|', '',
    '[链接](https://example.invalid) [文件](a.md) ![image](https://example.invalid/a.png)',
    '<img src=remote onerror=alert(1)>',
  ].join('\n');
  const markup = html();
  assert.match(markup, /<table>/);
  assert.match(markup, /<strong>已送达<\/strong>/);
  assert.match(markup, /<code>OK<\/code>/);
  assert.match(markup, /data-body-format="raw"/);
  assert.match(markup, /data-copy-body/);
  assert.match(markup, /&lt;img src=remote/);
  assert.doesNotMatch(markup, /<img |<a |<script|<iframe/);
  body.text = '章节\r\n第一行\r\n第二行';
  assert.match(html(), /<pre[^>]*>章节\r\n第一行/);
  assert.doesNotMatch(html(), /data-body-format/);
  body.text = '**说明**\n~~~mermaid\ngraph TD\nA-->B\n~~~';
  assert.match(html(), /<pre[^>]*>\*\*说明\*\*/);
  assert.doesNotMatch(html(), /data-body-format|<iframe/);
});

function focusedAudit(source: string, result: string, number: string, row?: number, column?: number) {
  const documents: DeliveryDocument[] = [
    { ...sourceRows('原件.csv', source), path: '原件.csv', role: 'source', version: 'src' },
    { ...sourceRows('交付.csv', result), path: '交付.csv', role: 'result', version: 'out' },
  ];
  return renderToStaticMarkup(h(DeliveryAudit, {
    documents, number, focus: row ? { path: '交付.csv', version: 'out', row, column } : undefined, search() {}, locate() {},
  }));
}

test('clicked total leads with the exact sum and amount rows, grouping quantity and price under the original row', () => {
  const source = '订单,数量,单价\nM1,2,45\nM2,3,12';
  const result = '订单,数量,单价,金额\nM1,2,45,90\nM2,3,12,36\n合计,,,126';
  const markup = focusedAudit(source, result, '126', 4, 4);
  const [main, other] = markup.split('<details class="fr-more">');
  assert.match(main, /合计与明细一致[\s\S]*90 \+ 36 = 126[\s\S]*M1 · 金额[\s\S]*2 × 45 = 90[\s\S]*3 × 12 = 36/);
  assert.doesNotMatch(main, /M1 · 数量|M1 · 单价/);
  assert.match(other, /M1 · 数量/);
  assert.equal(main.match(/data-source-row="2"/g)?.length, 2, 'one original row and one output row');
  assert.match(main, /B、C 列/);
  const detail = focusedAudit(source, result, '12', 3, 3).split('<details class="fr-more">')[0];
  assert.match(detail, /M2 · 单价/);
  assert.doesNotMatch(detail, /合计与明细一致|M1 · 数量/);
});

test('equal totals with offsetting changes display both formulas and both differences first', () => {
  const source = '订单号,数量,单价\nA,2,50\nB,3,36';
  const markup = focusedAudit(source, '订单号,金额\nA,90\nB,118\n合计,208', '208', 4, 2);
  assert.match(markup, /合计一致，2 行明细有差异/);
  assert.match(markup, /原表 100 \+ 108 = 208[\s\S]*交付表 90 \+ 118 = 208[\s\S]*2 × 50 = 100/);
  assert.equal(markup.match(/本项有差异/g)?.length, 2);
  const footer = focusedAudit(source, '订单号,金额\nA,100\nB,108\n合计,200', '200', 4, 2);
  assert.match(footer, /交付表填报 200，明细加总 208/);
  assert.doesNotMatch(footer, /合计与明细一致|合计一致，/);
});

test('comparison marks just the aligned cells that changed, without matching inserted rows by position', () => {
  const doc: DeliveryDocument = { role: 'result', path: '答复.csv', version: 'new', previousVersion: 'old',
    ...sourceRows('答复.csv', '编号,状态\nA,已确认\nB,待确认') };
  const before = (source: string) => renderToStaticMarkup(h(DeliveryDocumentPage, {
    doc, at: { index: 0, page: 1 }, move() {}, inspect() {},
    previous: { documents: [{ ...doc, version: 'old', path: '原稿.csv', ...sourceRows('原稿.csv', source) }] },
  }));
  assert.equal(before('编号,状态\nA,待确认\nB,待确认').match(/data-cell-changed/g)?.length, 2);
  assert.doesNotMatch(before('编号,状态\nB,待确认'), /data-cell-changed/);
});

test('implicit total search leads with the unique amount sum instead of the first numeric column', () => {
  const table = 'id,qty,amount\nA,2,6\nB,3,7';
  const markup = focusedAudit(table, table, '13');
  const first = markup.match(/<article class="fr-check".+?<\/article>/s)?.[0] ?? '';
  assert.match(first, /amount列合计[\s\S]*6 \+ 7 = 13/);
  assert.doesNotMatch(first, /2 \+ 3 = 5/);
  assert.match(markup, /2 \+ 3 = 5/);
  const both = 'id,qty,amount\nA,9,6\nB,4,7';
  const ambiguous = focusedAudit(both, both, '13');
  assert.doesNotMatch(ambiguous, /class="fr-check"|data-status="matched"/);
  assert.match(ambiguous, /多个|多列/);
});

test('a wrong total in the original is labelled with the original stated value', () => {
  const source = 'id,amount\nA,2\nB,3\ntotal,99';
  for (const table of ['id,amount\nA,2\nB,3\ntotal,5', 'id,amount\nA,2\nB,3']) {
    const markup = focusedAudit(source, table, '5');
    assert.match(markup, /data-status="mismatch"/);
    assert.match(markup, /原表填写值 <b>99<\/b>/);
    assert.doesNotMatch(markup, /交付 <b>99<\/b>/);
  }
});

test('Personal headline requires one unambiguous published text snapshot with a bounded archived input', () => {
  const { message, card, file, entry } = fixture();
  const report = message.personalDelivery!;
  const item = report.items[0];
  assert.equal(figureEntry(message, [card]), undefined);
  delete item.body;
  Object.assign(file, { path:'统计.txt', characters:2, lines:1 });
  assert.deepEqual(figureEntry(message, [card]), { ...entry, file: { path:file.path, version:file.version } });
  assert.equal(figureEntry({ ...message, id:'another' }, [card]), undefined);
  assert.equal(figureEntry(message, [{...card,status:'failed'}]), undefined);
  assert.equal(figureEntry(message, [{...card,differences:[{
    ...file, taskId:entry.taskId, claim:'2 行', metric:'lines', reported:2, actual:1,
  }]}]), undefined);
  assert.equal(figureEntry(message, [{...card,files:[{...file,version:'new'}]}]), undefined);
  assert.equal(figureEntry(message, [{...card,files:[{...file,snapshotAvailable:false}]}]), undefined);
  report.items.push(item);
  assert.equal(figureEntry(message, [card]), undefined);
  report.items.pop();
  item.inputSources = [{ path:'x.csv', version:'x', size:100, entries:['id'], sha256:'d'.repeat(64), identityHash:'live' }];
  assert.equal(figureEntry(message, [card]), undefined);
});

test('Personal headline never extracts a number from prose, incomplete snapshots or other versions', () => {
  const file = { path:'统计.txt',version:'v' };
  const result: DeliveryDocument = { ...file, role:'result', complete:true, rows:[{ row:1,cells:['67'] }] };
  const source: DeliveryDocument = { role:'source', path:'明细.csv',version:'a',
    ...sourceRows('明细.csv', '物品,数量\n春茶,29\n花束,38\n') };
  const read = (...documents: DeliveryDocument[]) => deliveryFigure({ documents },file);
  assert.deepEqual(read(result,source),{value:'67',formula:'29 + 38 = 67',terms:'春茶 29 ＋ 花束 38'});
  assert.equal(read(result,{...source,complete:false})?.formula,undefined);
  assert.equal(read({...result,rows:[{row:1,cells:['-0.250']}]})?.value,'-0.250');
  for (const cells of [['67 元'], ['2026-12-27'], ['009'], ['1.2.3'], [''], ['5','6'], ['7'.repeat(25)]])
    assert.equal(read({...result,rows:[{row:1,cells}]}),undefined);
  for (const doc of [{version:'v2'}, {path:'other.txt'}, {earlier:true}, {complete:false}, { rows:[] }])
    assert.equal(read({...result,...doc}),undefined);
  assert.equal(read(result,result),undefined);
});
