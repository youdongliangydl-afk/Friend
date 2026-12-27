import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { deliveryInputs, loadDeliveryView } from '../src/pi/delivery-view';
import { sourceRows } from '../src/pi/delivery-source';
import type { DeliveryDocument } from '../src/pi/delivery-view-contract';
import type { Message, Task } from '../src/pi/shared';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { reportCards, type ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { DeliveryReader, PersonalReportFiles } from '../src/pi/renderer/DeliveryReader';
import { DeliveryAudit } from '../src/pi/renderer/DeliveryAudit';
import { DeliveryDocumentPage, positionFor } from '../src/pi/renderer/DeliveryDocumentPage';
import { PersonalDeliveryReceipt, PersonalDeliveryTaskLinks, ReviewNotes } from '../src/pi/renderer/PersonalDeliveryReceipt';
import { personalReportMessage } from '../src/pi/renderer/personal-delivery-report';
import {
  deliveryFigure, deliveryVersionLabel, figureEntry, priorDocument, reportFileEntry, resolveReceipt,
} from '../src/pi/renderer/delivery-reader';

const unexpected = () => assert.fail('rendering a report must not dispatch actions');

function fixture(revision: number, path = '本季汇总.txt') {
  const runId = 'run-' + revision;
  const file = { path, runId, at: revision, sessionId: 'published', version: 'v-' + revision,
    snapshotAvailable: true, characters: 2, lines: 1 };
  const item: PersonalDeliveryItem = {
    taskId: 't', runId, sessionId: file.sessionId, matterId: 'm', title: '内部执行名',
    summary: '已保存 ' + path + '。', files: [file], readSources: [],
  };
  const report: PersonalDeliveryReport = { id: 'r-' + revision, at: revision + 1, items: [item], delegationId: 'd-' + revision };
  const message: Message = { id: report.id, role: 'assistant', at: report.at, text: '内部执行名，内部说明', personalDelivery: report };
  const task: Task = {
    id: item.taskId, title: item.title, matterId: item.matterId, sessionId: item.sessionId,
    status: 'done', created: 1, updated: 40, topic: '盘点', summary: '新一轮', goal: '盘点', pending: [], files: [file],
    takeover: false, workspace: '/private/project', delegationId: report.delegationId,
    runs: [{ id: runId, at: revision, sessionId: file.sessionId, delegationId: report.delegationId, status: 'done', summary: '' }],
  };
  return { task, file, item, report, message };
}

function markup(reportId: string, cards: ReceiptCard[]) {
  return render(h(DeliveryReader, {
    readOnly: false, reports: new Map([[reportId, cards]]),
    children: h(PersonalReportFiles, { reportId, items: cards, openSource: unexpected }),
  }));
}

test('U62 binds both published versions to their own report even while a third run is active', () => {
  const first = fixture(4), second = fixture(5);
  const task: Task = { ...second.task, status: 'running', currentRunId: 'next',
    files: [second.file, first.file], runs: [...second.task.runs, ...first.task.runs] };
  const reports = reportCards([first.message, second.message], [task]);
  assert.equal(reports.size, 2);
  for (const { file, report, item } of [second, first, second]) {
    const entry = reportFileEntry(reports, task, file, report.id);
    assert.ok(entry);
    assert.equal(entry.runId, item.runId);
    assert.equal(entry.file?.version, file.version);
    assert.equal(reportFileEntry(reports, task, file)?.reportId, report.id);
    assert.equal(resolveReceipt(entry, reports)?.task.id, task.id);
    const html = markup(report.id, reports.get(report.id)!);
    assert.match(html, new RegExp('data-file-version="' + file.version + '"'));
    assert.doesNotMatch(html, /内部执行名|private|data-delivery-role|打开任务|工作会话|分工|提交修改|data-task-id/);
    assert.doesNotMatch(html, report.id === first.report.id ? /v-5/ : /v-4/);
  }
  assert.equal(reportFileEntry(reports, task, second.file, first.report.id), undefined);
  assert.equal(reportFileEntry(reports, task, first.file, 'removed'), undefined);
  reports.set('ambiguous', reports.get(first.report.id)!);
  assert.equal(reportFileEntry(reports, task, first.file), undefined);
  assert.equal(reportFileEntry(reports, task, first.file, first.report.id)?.reportId, first.report.id);
});

test('wrong owner, file, run, revoked access or missing snapshot cannot fall back to a workspace', () => {
  const { message, task, file } = fixture(8);
  const reports = reportCards([message], [task]);
  const entry = reportFileEntry(reports, task, file)!;
  assert.ok(entry);
  for (const change of [{ at: 9 }, { runId: 'other' }, { sessionId: 'other' }, { path: '../本季汇总.txt' },
    { version: 'later' }, { snapshotAvailable: false }])
    assert.equal(reportFileEntry(reports, task, { ...file, ...change }, message.id), undefined);
  assert.equal(reportFileEntry(reports, { ...task, matterId: 'other' }, file), undefined);
  const card = reports.get(message.id)![0];
  card.task.projectParticipation = { ownerId: 'owner', token: 'p', directory: { dev: 2, ino: 3 }, withdrawn: true };
  assert.equal(resolveReceipt(entry, reports), undefined);
  assert.equal(reportFileEntry(reports, task, file), undefined);
  assert.equal(figureEntry(message, [card]), undefined);
  assert.equal(personalReportMessage(message, [card]).personalDelivery, undefined);
  delete card.task.projectParticipation;
  card.files = [{ ...file, snapshotAvailable: false }];
  const html = markup(message.id, [card]);
  assert.match(html, /本版快照不可用/);
  assert.doesNotMatch(html, /data-delivery-preview/);
});

test('Personal summary does not copy execution titles, rejected notes or raw provider errors', () => {
  const { item, message, task, report } = fixture(1);
  const before = structuredClone(message);
  const cards = reportCards([message], [task]).get(report.id)!;
  const result = personalReportMessage(message, cards);
  assert.equal(result.id, message.id);
  assert.equal(result.text, item.summary);
  assert.deepEqual(message, before);
  assert.equal(personalReportMessage(message, []).text, '暂时无法查看这份汇报。');
  item.status = 'failed';
  item.summary = '503: {"error":"private detail"}';
  item.failureEvidence = 'system';
  item.effects = [{ kind: 'write', path: '草稿.txt' }];
  cards[0].status = 'failed';
  const failure = personalReportMessage(message, cards);
  assert.match(failure.text, /未完成[\s\S]*尚未确认[\s\S]*已写入 草稿.txt/);
  assert.doesNotMatch(failure.text, /503|private|内部执行名/);
  const html = render(h(DeliveryReader, { readOnly: false, reports: new Map([[report.id, cards]]),
    children: h(ReviewNotes, { report }) }));
  assert.equal(html, '');
  assert.equal(markup(report.id, cards), '');
});

test('joint receipt keeps published scope and caveat, removes work navigation and technical notes', () => {
  const { item, task, report, message, file } = fixture(5, '刊物.pdf');
  const scope = { id: 'out', version: 5, required: ['PDF'], priority: [], excluded: ['Excel'], retained: 1,
    verified: { files: 1, tests: 2, pages: 3, footers: [3] } };
  item.delivery = { ...scope, role: 'build' };
  const check: PersonalDeliveryItem = { ...item, taskId: 'verify', sessionId: 'check', runId: 'proof',
    summary: '内部核验详情。未覆盖打印。', files: [], delivery: { ...scope, role: 'check' } };
  report.items.push(check);
  const cards = reportCards([message], [task, { ...task, id: 'verify', sessionId: 'check', files: [],
    runs: [{ ...task.runs[0], id: 'proof', sessionId: 'check' }] }]).get(report.id)!;
  const delivery = cards[0].presentation!;
  assert.ok(delivery);
  assert.equal(deliveryVersionLabel(cards[0], file), '第 5 版');
  const html = render(h(DeliveryReader, { readOnly: false, reports: new Map([[report.id, cards]]), children: [
    h(PersonalDeliveryReceipt, { delivery, key: 'receipt' }),
    h(PersonalDeliveryTaskLinks, { delivery, inspect: unexpected, key: 'actions' }),
  ] }));
  assert.match(html, /第 5 版交付/);
  assert.match(html, /本版不交付[\s\S]*Excel/);
  assert.match(html, /未覆盖打印/);
  assert.doesNotMatch(html, /内部核验详情|任务面板|分工|data-delivery-role|独立核验通过/);
  assert.equal(markup(report.id, cards).match(/data-delivery-preview/g)?.length, 1);
  assert.doesNotMatch(personalReportMessage(message, cards).text, /内部核验详情|内部执行名/);
});

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const audit = (documents: DeliveryDocument[], number: string) => render(h(DeliveryAudit, {
  documents, number, locate: unexpected, search: unexpected,
}));

test('a saved single value and archived input lead back to the real source rows without claiming a line-by-line check', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { file, item, report } = fixture(9);
  const csv = '编号,数量\nE1,12\nE2,31\nE3,8\n';
  const input: Message = { id: 'read-1', entryId: 'read-1', tool: 'read', role: 'tool', outcome: 'ok',
    file: '库存.csv', at: 1, hash: digest(csv), text: JSON.stringify({ path: '库存.csv', offset: 0,
      size: Buffer.byteLength(csv), sha256: digest(csv), content: csv }) };
  const write: Message = { id: file.version, entryId: file.version, tool: 'write', role: 'tool',
    applied: true, file: file.path, at: file.at, after: '51', afterHash: digest('51'), text: 'ok' };
  item.inputSources = deliveryInputs([input, write], [file]);
  const view = await loadDeliveryView(db, { reportId: report.id, taskId: item.taskId, runId: item.runId },
    () => ({ item, messages: [input, write], stamp: 'same', canRework: true }));
  assert.equal(deliveryFigure(view, file)?.formula, '12 + 31 + 8 = 51');
  const html = audit(view.documents, '51');
  assert.match(html, /合计与交付值相同/);
  assert.match(html, /12 \+ 31 \+ 8 = 51/);
  assert.match(html, /未逐行核对/);
  assert.match(html, /data-delivery-source[\s\S]*查看原表/);
  assert.doesNotMatch(html, /data-status="matched"|合计与明细一致/);
  const source = view.documents[1];
  const at = positionFor(source, 1, { ...source.rows[1], path: source.path, version: source.version, column: 2 });
  const table = render(h(DeliveryDocumentPage, { doc: source, at, move: unexpected, inspect: unexpected }));
  assert.match(table, /data-row-number="2" aria-selected="true"/);
  assert.match(table, /data-selected="true">12/);
  assert.match(table, /E2[\s\S]*31[\s\S]*E3[\s\S]*8/);
  assert.doesNotMatch(table, /data-review-number|data-propose-rework/);
});

test('missing, earlier, incomplete and ambiguous inputs do not turn matching digits into a verified delivery', () => {
  const result: DeliveryDocument = { role: 'result', version: 'final', path: '分数.txt', complete: true,
    rows: [{ row: 1, cells: ['16'] }] };
  const source: DeliveryDocument = { role: 'source', version: 'data', path: '数据.csv',
    ...sourceRows('数据.csv', '编号,数量\nA,7\nB,9') };
  const earlier = { ...source, earlier: true };
  assert.equal(deliveryFigure({ documents: [result, earlier] }, result)?.formula, undefined);
  assert.match(audit([result], '16'), /没有本次可用的原表/);
  assert.match(audit([result, earlier], '16'), /只有前轮读取/);
  assert.match(audit([result, { ...source, complete: false }], '16'), /原表提取不完整/);
  assert.match(audit([source], '16'), /未验证交付值/);
  for (const documents of [[result, earlier], [result, { ...source, complete: false }], [source],
    [result, source, { ...source, version: 'other', path: '重复.csv' }]])
    assert.doesNotMatch(audit(documents, '16'), /合计与交付值相同|data-status="matched"/);
});

test('a renamed revision compares only to its explicitly pinned previous version', () => {
  const doc: DeliveryDocument = { role: 'result', path: '改稿.csv', version: 'new', previousVersion: 'pinned',
    ...sourceRows('改稿.csv', '编号,数量\nB,2') };
  const old = { ...doc, path: '旧稿.csv', version: 'pinned' };
  const another = { ...doc, version: 'guess' };
  assert.equal(priorDocument({ documents: [old, another] }, doc), old);
  assert.equal(priorDocument({ documents: [another] }, doc), undefined);
  assert.equal(priorDocument({ documents: [old, { ...old }] }, doc), undefined);
});

test('matching totals never mask two incorrect detail rows, and only their own source is linked', () => {
  const source: DeliveryDocument = { role: 'source', version: 'orig', path: '原始记录.csv',
    ...sourceRows('原始记录.csv', '编号,金额\nM,15\nN,18') };
  const output: DeliveryDocument = { role: 'result', version: 'output', path: '结果.csv',
    ...sourceRows('结果.csv', '编号,金额\nM,16\nN,17\n合计,33') };
  const html = render(h(DeliveryAudit, { documents: [output, source], number: '33', locate: unexpected, search: unexpected,
    focus: { path: output.path, version: output.version, row: 4, column: 2 } }));
  assert.match(html, /data-status="mismatch"/);
  assert.match(html, /合计一致，2 行明细有差异/);
  assert.match(html, /15 \+ 18 = 33[\s\S]*16 \+ 17 = 33/);
  assert.equal(html.match(/data-delivery-source=/g)?.length, 1);
  assert.equal(html.match(/本项有差异/g)?.length, 2);
  assert.doesNotMatch(html, /合计与明细一致/);
});

test('a failed joint review cannot expose the other side as a finished deliverable', () => {
  const { task, message, item, report } = fixture(2, '季度报表.pdf');
  const scope = { id: 'pair', version: 2, required: ['PDF'], priority: [], excluded: [], retained: 0 };
  item.delivery = { ...scope, role: 'build' };
  const rejected: PersonalDeliveryItem = { ...item, taskId: 'check', sessionId: 'verify', runId: 'run-verify',
    title: '内部检查', status: 'failed', failureEvidence: 'invalid', files: [], delivery: { ...scope, role: 'check' } };
  report.items.push(rejected);
  const cards = reportCards([message], [task, { ...task, id: 'check', sessionId: 'verify', files: [],
    runs: [{ ...task.runs[0], id: 'run-verify', status: 'failed', sessionId: 'verify' }] }]).get(message.id)!;
  assert.deepEqual(cards.map(card => card.status), ['failed', 'failed']);
  const projected = personalReportMessage(message, cards);
  assert.match(projected.text, /交付未完成[\s\S]*文件版本核对未通过/);
  assert.doesNotMatch(projected.text, /已保存|内部|分工/);
  assert.equal(markup(report.id, cards), '');
});
