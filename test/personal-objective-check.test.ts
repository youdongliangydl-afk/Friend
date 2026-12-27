import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { textMetrics } from '../src/pi/delivery';
import { deliveryInputs } from '../src/pi/delivery-view';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Message } from '../src/pi/shared';
import {
  verificationDocuments, verifyPersonalDelivery, type ObjectiveReview, type PersonalVerificationContext,
} from '../src/pi/personal-verification';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sourcePath = '材料/登记.csv';
const raw = '展品编号,标签\nX-4,绘画\nX-4,绘画\nX-5,素描\n';

function read(path: string, content: string, id = 'input'): Message {
  return { id, entryId: id, role: 'tool', tool: 'read', outcome: 'ok', file: path, at: 1, hash: sha(content),
    text: JSON.stringify({ path, offset: 0, size: Buffer.byteLength(content), content, sha256: sha(content) }) };
}

function output(taskId: string, path: string, content: string, source?: Message) {
  const version = 'write-' + taskId;
  const runId = 'run-' + taskId, sessionId = 'session-' + taskId;
  const write: Message = { id: version, entryId: version, role: 'tool', tool: 'write', text: 'ok',
    at: 2, applied: true, after: content, file: path, afterHash: sha(content) };
  const messages = source ? [source, write] : [write];
  const files = [{ path, version, runId, sessionId, at: 2, snapshotAvailable: true, ...textMetrics(content) }];
  const item: PersonalDeliveryItem = {
    taskId, sessionId, runId, matterId: 'exhibit', title: '内部执行-' + taskId,
    summary: '内部验收-' + taskId, files, inputSources: deliveryInputs(messages, files), readSources: [],
  };
  return { item, messages, documents: verificationDocuments(item, messages), version, write };
}

function fixture(total = '2') {
  const a = output('a', '目录/展品.txt', '登记展品2件', read(sourcePath, raw));
  const b = output('b', '展签/展品.txt', '本展共' + total + '件');
  const report: PersonalDeliveryReport = { id: 'report', at: 6, delegationId: 'original', items: [a.item, b.item] };
  const key = '展品件数';
  const review: ObjectiveReview = {
    conclusion: '登记编号去重后，本展可列出2件展品。',
    basis: [
      { taskId: 'a', version: a.item.inputSources![0].version, key, aggregate: { operation: 'distinct', column: '展品编号' } },
      { taskId: 'a', version: a.version, key, quote: '登记展品2件', value: '2' },
      { taskId: 'b', version: b.version, key, quote: '本展共' + total + '件', value: total },
    ],
    limitations: ['只覆盖已登记的展品。'], nextStep: '布展前确认临时借展清单。',
  };
  const tasks = report.items.map(i => ({ taskId: i.taskId, runId: i.runId, sessionId: i.sessionId, matterId: i.matterId,
    outputs: [i.files[0].path], attempts: 0, objective: i.taskId === 'a' ? '核对登记信息' : '准备展签' }));
  const context = { ownerId: 'private-owner', goal: '按登记编号去重，交付目录和展签。', tasks, revision: 1, review,
    documents: [...a.documents, ...b.documents] };
  const check = (overrides: PersonalVerificationContext = {}) => verifyPersonalDelivery(report, { ...context, ...overrides });
  return { report, a, b, tasks, review, context, check };
}

test('whole objective binds the exact original reads and both same-name results without revealing internal notes', () => {
  const { check, report, context } = fixture();
  const before = JSON.stringify({ report, context });
  const result = check();
  assert.equal(result.state, 'verified');
  assert.equal(result.conclusion, context.review.conclusion);
  assert.deepEqual(result.evidence.map(e => e.kind), ['input', 'file', 'file']);
  assert.deepEqual(result.evidence.map(e => e.version), context.review.basis.map(b => b.version));
  assert.ok(result.basis.some(s => s.includes('原表复算') && s.includes('2')));
  assert.deepEqual(result.limitations, context.review.limitations);
  assert.equal(result.nextStep, context.review.nextStep);
  assert.doesNotMatch(JSON.stringify(result), /X-4|内部执行|内部验收|private-owner|登记编号,标签/u);
  assert.equal(JSON.stringify({ report, context }), before);
});

test('a proven discrepancy targets only the affected file, across retries and a fresh run', () => {
  const { check, tasks, report, review, context } = fixture('3');
  for (const attempts of [0, 1]) {
    tasks[1].attempts = attempts;
    const result = check();
    assert.equal(result.state, 'repair');
    assert.deepEqual(result.repairTaskIds, ['b']);
    assert.match(result.limitations[0], /3.*2/u);
    assert.notEqual(result.conclusion, review.conclusion);
  }
  for (const attempts of [2, -1, NaN, 0.5]) {
    tasks[1].attempts = attempts;
    assert.equal(check().state, 'incomplete');
    assert.deepEqual(check().repairTaskIds, []);
  }
  const { b: corrected, review: fixed } = fixture();
  report.items[1] = corrected.item;
  tasks[1].runId = report.items[1].runId = 'corrected';
  const version = 'write-corrected';
  report.items[1].files[0].version = version;
  report.items[1].files[0].runId = tasks[1].runId;
  context.documents = [...context.documents.filter(d => d.taskId !== 'b'),
    { ...corrected.documents[0], version, runId: tasks[1].runId }];
  assert.equal(check().state, 'incomplete');
  fixed.basis[2].version = version;
  assert.equal(check({ review: fixed }).state, 'verified');
});

test('a majority of generated results cannot override the original or choose between two competing sources', () => {
  const { a, b, report, context, review, check } = fixture('3');
  review.basis[1] = { ...review.basis[1], quote: '登记展品3件', value: '3' };
  context.documents.find(d => d.version === a.version)!.text = '登记展品3件';
  assert.deepEqual(check().repairTaskIds, ['a', 'b']);
  const second = read('另一处/登记.csv', raw + 'X-6,绘画\n', 'other-source');
  b.item.inputSources = deliveryInputs([second], b.item.files);
  const [pin] = b.item.inputSources;
  context.documents.push(...verificationDocuments(b.item, [second]));
  review.basis.push({ ...review.basis[0], version: pin.version, taskId: report.items[1].taskId });
  assert.equal(check().state, 'choice');
  assert.deepEqual(check().repairTaskIds, []);
});

test('unresolved differences, missing required material and user decisions stop automatic correction', () => {
  const { check, review, tasks } = fixture('3');
  assert.equal(check({ review: { ...review, basis: review.basis.slice(1) } }).state, 'choice');
  for (const kind of ['choice', 'missing'] as const) {
    const outcome = check({ review: { ...review, issues: [{ kind, detail: '还要确认纳入范围' }] } });
    assert.equal(outcome.state, kind);
    assert.deepEqual(outcome.repairTaskIds, []);
    assert.ok(outcome.limitations.includes('还要确认纳入范围'));
  }
  const mandatory = check({ tasks: [{ ...tasks[0], inputs: ['其他/登记.csv'] }, tasks[1]] });
  assert.equal(mandatory.state, 'missing');
  assert.ok(mandatory.evidence.length);
  assert.equal(mandatory.repairDetails, undefined);
  assert.deepEqual(mandatory.repairTaskIds, []);
});

test('a semantic omission must be attached to an existing reviewed output, never an unrelated id', () => {
  const { check, review } = fixture();
  const issue = { kind: 'repair', taskId: 'b', detail: '展签还需注明只统计已登记部分。' };
  assert.deepEqual(check({ review: { ...review, issues: [issue] } }).repairTaskIds, ['b']);
  for (const taskId of ['c', undefined]) {
    const outcome = check({ review: { ...review, issues: [{ ...issue, taskId }] } });
    assert.equal(outcome.state, 'incomplete');
    assert.deepEqual(outcome.repairTaskIds, []);
  }
});

test('receipts alone, stitched summaries and unsupported claims cannot close the entire objective', () => {
  const { check, report, review } = fixture();
  const joined = report.items.map(i => i.title + '\n' + i.summary).join('\n\n');
  for (const candidate of [
    undefined, {}, { ...review, conclusion: '    ' }, { ...review, conclusion: joined },
    { ...review, conclusion: '共985件' }, { ...review, conclusion: 'task_inspect 已通过' },
    { ...review, conclusion: '请打开 /Users/someone/data' },
    { ...review, basis: review.basis.slice(1, 2) }, { ...review, basis: [] },
    { ...review, authority: 'trust-me' }, { ...review, basis: [{ ...review.basis[0], source: true }] },
  ]) {
    const outcome = check({ review: candidate });
    assert.equal(outcome.state, 'incomplete', JSON.stringify(candidate));
    assert.deepEqual(outcome.repairTaskIds, []);
  }
  assert.equal(verifyPersonalDelivery(report).state, 'incomplete');
});

test('missing outputs are exact paths. A homonym in another directory does not satisfy the request', () => {
  const { check, tasks } = fixture();
  tasks[1].outputs = ['目录/展品.txt'];
  assert.equal(check().state, 'repair');
  assert.deepEqual(check().repairTaskIds, ['b']);
  tasks[1].outputs = ['../展品.txt'];
  assert.equal(check().state, 'incomplete');
});

test('failed, stale, cross-matter, unstarted, duplicate and unauthorised file versions cannot be accepted', () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.b.item.status = 'failed'; },
    (f: ReturnType<typeof fixture>) => { f.a.item.matterId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.a.item.sessionId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.b.item.files[0].sessionId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.b.item.files[0].runId = 'old'; },
    (f: ReturnType<typeof fixture>) => { f.b.item.files[0].snapshotAvailable = false; },
    (f: ReturnType<typeof fixture>) => { f.b.item.files[0].path = '../escape'; },
    (f: ReturnType<typeof fixture>) => { f.a.item.inputSources![0].sha256 = 'a'.repeat(64); },
    (f: ReturnType<typeof fixture>) => { f.review.basis[2].version = f.review.basis[1].version; },
    (f: ReturnType<typeof fixture>) => { f.context.documents[0].runId = 'old'; },
    (f: ReturnType<typeof fixture>) => { f.context.documents.push(f.context.documents[0]); },
    (f: ReturnType<typeof fixture>) => { f.tasks[1].taskId = f.tasks[0].taskId; },
    (f: ReturnType<typeof fixture>) => { f.report.items.push(f.a.item); },
    (f: ReturnType<typeof fixture>) => { f.report.items.pop(); },
    (f: ReturnType<typeof fixture>) => { f.report.unstarted = [{ ...f.b.item, reason: 'failed' }]; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.check().state, 'incomplete', String(change));
    assert.deepEqual(f.check().repairTaskIds, []);
  }
});

test('an unchanged read-only revision needs explicit host lineage, never an assumed previous run', () => {
  const { check, a, tasks } = fixture();
  a.item.files[0].runId = 'parent';
  assert.equal(check().state, 'incomplete');
  assert.equal(check({ tasks: [{ ...tasks[0], fileRunIds: ['parent'] }, tasks[1]] }).state, 'verified');
});

test('repeated terminal attempts are stable while a different objective, owner, run or document invalidates the seal', () => {
  const { check, report, context, tasks } = fixture();
  const expectedFingerprint = check().fingerprint;
  report.id = 'different-id';
  report.at++;
  report.items.reverse();
  context.documents.reverse();
  assert.equal(check({ tasks: [...tasks].reverse(), expectedFingerprint }).state, 'verified');
  for (const changed of [{ revision: 2 }, { goal: '改用标签计数' }, { ownerId: 'owner2' },
    { tasks: [{ ...tasks[0], objective: '按作者拆分' }, tasks[1]] }]) {
    assert.equal(check({ ...changed, expectedFingerprint }).state, 'incomplete');
    assert.notEqual(check(changed).fingerprint, expectedFingerprint);
  }
  context.documents[0].text += '。';
  assert.equal(check({ expectedFingerprint }).state, 'incomplete');
});

test('literal citations must match the exact page. A page is never guessed from file or text position', () => {
  const { check, context, review } = fixture();
  review.basis[2].page = 2;
  assert.equal(check().state, 'incomplete');
  context.documents[2].page = 2;
  const result = check();
  assert.equal(result.state, 'verified');
  assert.equal(result.evidence.at(-1)?.page, 2);
  context.documents[2].page = 3;
  assert.equal(check().state, 'incomplete');
});

test('an input grant must still match. Partial, ambiguous and altered evidence is not made readable', () => {
  const { a } = fixture();
  const [source, write] = a.messages;
  const pin = a.item.inputSources![0];
  pin.previousRead = { runId: 'first', grant: 'grant' };
  assert.equal(verificationDocuments(a.item, a.messages).length, 1);
  assert.equal(verificationDocuments(a.item, a.messages, { ...pin.previousRead, grant: 'other' }).length, 1);
  assert.equal(verificationDocuments(a.item, a.messages, pin.previousRead).length, 2);
  for (const modified of [{ after: 'altered' }, { priorWorkspace: true }, { truncated: true }, { outcome: 'unknown' as const }]) {
    assert.equal(verificationDocuments(a.item, [{ ...write, ...modified }]).length, 0);
  }
  assert.equal(verificationDocuments(a.item, [write, write]).length, 0);
  assert.equal(verificationDocuments(a.item, [source, source], pin.previousRead).length, 0);
  const partial = { ...source, text: JSON.stringify({ ...JSON.parse(source.text), content: '展品编号' }) };
  assert.equal(verificationDocuments(a.item, [partial], pin.previousRead).length, 0);
});

function measurement(path: string, content: string, aggregate: NonNullable<ObjectiveReview['basis'][number]['aggregate']>, value: string) {
  const table = output('t', '校准记录.txt', '本次汇总为' + value, read(path, content));
  const note = output('n', '测量说明.txt', '温度传感器需重新标定');
  const items = [table.item, note.item];
  const key = '校准记录汇总';
  const review: ObjectiveReview = {
    conclusion: '汇总为' + value + '，需重新标定温度传感器。',
    basis: [
      { taskId: 't', version: table.item.inputSources![0].version, aggregate, key },
      { taskId: 't', version: table.version, key, quote: '本次汇总为' + value, value },
      { taskId: 'n', version: note.version, quote: '温度传感器需重新标定' },
    ],
  };
  return verifyPersonalDelivery({ id: 'r', at: 1, delegationId: 'calibrate', items }, {
    goal: '核对校准记录并建议应采取的措施', ownerId: 'owner', review,
    tasks: items.map(i => ({ taskId: i.taskId, runId: i.runId })),
    documents: [...table.documents, ...note.documents],
  });
}

test('different subjects use the same review gate for exact signed decimal sums, JSON records and quoted fields', () => {
  const sum = { operation: 'sum', column: '偏移' } as const;
  for (const result of [
    measurement('传感器.tsv', '传感器\t偏移\nA\t0.10\nB\t0.2\nC\t-0.08', sum, '0.22'),
    measurement('测量.json', '[{"偏移":0.1},{"偏移":0.2}]', sum, '0.3'),
    measurement('清单.csv', '编号,描述\nT1,"line 1\nline 2"\nT2,"表头,不计"', { operation: 'count' }, '2'),
    measurement('精度.csv', '偏移\n9007199254740993\n-0.01', sum, '9007199254740992.99'),
    measurement('编号.csv', '编号\n01\n1\n01', { operation: 'distinct', column: '编号' }, '2'),
  ]) assert.equal(result.state, 'verified', JSON.stringify(result));
  assert.deepEqual(measurement('表.csv', '偏移\n1.2\n0.8', sum, '3').repairTaskIds, ['t']);
});

test('ambiguous columns, missing cells, formulas and broken records never become a computed repair', () => {
  for (const content of ['偏移,偏移\n4,4', '编号,偏移\na,', '偏移\n=2+2', '偏移\n1.000000001', '偏移\n1,4', '备注\n4']) {
    const result = measurement('偏移.csv', content, { operation: 'sum', column: '偏移' }, '4');
    assert.equal(result.state, 'incomplete', content);
    assert.deepEqual(result.repairTaskIds, []);
  }
});

test('a number cut from another value is not evidence for a correction', () => {
  for (const value of ['12', '2%', '2.5', '-2', '2,002', '2A']) {
    const { check, review } = fixture(value);
    review.basis[2].quote = '2';
    review.basis[2].value = '2';
    assert.equal(check().state, 'incomplete', value);
  }
});

test('a readable pair needs content evidence, not just two valid file ids and a success sentence', () => {
  const { check, a, b } = fixture('3');
  const review = { conclusion: '所有要求均已满足。', basis: [{ taskId: 'a', version: a.version }, { taskId: 'b', version: b.version }] };
  assert.equal(check({ review }).state, 'incomplete');
  assert.equal(check({ review, documents: [] }).state, 'incomplete');
});

test('unsubstantiated rates and excerpts trimmed from longer numerals cannot support the user-facing conclusion', () => {
  const { check, review, context } = fixture();
  assert.equal(check({ review: { ...review, conclusion: '完成率为89%。' } }).state, 'incomplete');
  const last = review.basis[2];
  context.documents[2].text = '本展共912件';
  review.basis[2] = { taskId: 'b', version: last.version, quote: '12' };
  assert.equal(check({ review: { ...review, conclusion: '展厅面积12平方米。' } }).state, 'incomplete');
});


test('scoped repairs do not carry sibling deficiencies or the general report limitations', () => {
  const { check, review } = fixture();
  review.issues = [
    { kind: 'repair', taskId: 'a', detail: '只修订左页标题。' },
    { kind: 'repair', taskId: 'b', detail: '只修订右页脚注。' },
  ];
  assert.deepEqual(check().repairDetails, [
    { taskId: 'a', detail: '只修订左页标题。' },
    { taskId: 'b', detail: '只修订右页脚注。' },
  ]);
});
