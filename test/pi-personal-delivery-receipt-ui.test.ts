import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Message, Task } from '../src/pi/shared';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { reviewPresentation, taskResultSummary } from '../src/pi/personal-failure';
import { unacceptedSteps } from '../src/pi/joint-delivery-result';
import { personalConversation, personalDeliveryOutcome } from '../src/pi/personal-delivery';
import { PersonalDeliveryReceipt, PersonalDeliveryTaskLinks, ReviewNotes } from '../src/pi/renderer/PersonalDeliveryReceipt';
import type { DeliveryProgress } from '../src/pi/delivery-journal';
import { DeliveryProgressView } from '../src/pi/renderer/DeliveryProgressView';
import { personalDeliveryFile } from '../src/pi/renderer/personal-delivery-report';

function fixture() {
  const scope = {
    id: 'report-export', version: 2, required: ['PDF'], priority: ['PDF'], excluded: ['Excel'], retained: 1,
    verified: { files: 4, tests: 2, pages: 2, footers: [1, 2] },
  };
  const build: PersonalDeliveryItem = {
    taskId: 'build', matterId: 'matter', sessionId: 'build-session', runId: 'build-2',
    title: '报表助手增加 PDF 和 Excel 导出',
    summary: '订单合计 **208**，五项测试均通过。限制：字体需要支持品名字符。',
    files: ['report.mjs', 'report.test.mjs', 'report.csv', 'report.pdf'].map((path, index) => ({
      path, sessionId: 'build-session', runId: 'build-2', at: 2, version: `frozen-${index}`, snapshotAvailable: true,
    })),
    readSources: [], delivery: { ...structuredClone(scope), role: 'build' },
  };
  const check: PersonalDeliveryItem = {
    taskId: 'check', matterId: 'matter', sessionId: 'check-session', runId: 'check-2',
    title: '独立测试 · 报表助手增加 PDF 和 Excel 导出',
    summary: '独立核对四笔订单。两次创建隔离临时副本因沙箱权限被拒，未在副本上重跑导出与目视检查。',
    files: [], readSources: [{ version: 'source-v2', title: '参考规范', url: 'https://example.com/reference', citedBy: [] }],
    delivery: { ...structuredClone(scope), role: 'check' },
  };
  const report: PersonalDeliveryReport = { id: 'delivery-report-2', delegationId: 'delegation-2', at: 3, items: [check, build] };
  const tasks: Task[] = [build, check].map((item) => ({
    id: item.taskId, matterId: item.matterId, sessionId: item.sessionId, delegationId: 'delegation-3',
    title: '第 3 版未完成', topic: '报表助手', goal: '修订', workspace: '/project', status: 'running',
    summary: '第 3 版', created: 1, updated: 4, takeover: false, pending: [], files: [...item.files],
    runs: [{ id: item.runId, sessionId: item.sessionId, delegationId: report.delegationId, at: 2, status: 'done', summary: item.summary }],
  }));
  tasks[0].files.unshift({ ...build.files[3], version: 'newer-pdf', runId: 'build-3', at: 4 });
  const message: Message = { id: report.id, at: report.at, role: 'assistant', finalAnswer: true,
    text: `第 2 版已交付 PDF。\n\n${build.summary}\n${check.summary}`, personalDelivery: report };
  return { message, report, tasks, build, check };
}

test('failed report notes from an earlier version stay traceable without overriding the verdict', () => {
  const { report, build, check } = fixture();
  build.status = 'failed';
  build.effects = [{ kind: 'write', path: 'report.pdf' }];
  build.summary = '可以交付。<a href="/wrong">未经确认的链接</a>';
  check.status = 'failed';
  check.failureEvidence = 'system';
  check.summary = '当前版本待核对。';
  const saved = JSON.stringify(report);
  const reopen = () => personalConversation([], {
    quietRequests: new Set(), reports: [JSON.parse(saved)],
  }).messages[0];
  const message = reopen();
  assert.match(message.text, /本次交付未完成[\s\S]+当前版本待核对[\s\S]+已写入 report.pdf/);
  assert.doesNotMatch(message.text, /可以交付|未经确认/);
  assert.equal(message.personalDelivery?.items[1].summary, build.summary);
  assert.equal(JSON.stringify(message.personalDelivery), saved);
  const note = renderToStaticMarkup(createElement(ReviewNotes, { report: message.personalDelivery! }));
  assert.match(note, /查看原始说明（验收未通过）/);
  assert.match(note, /可以交付。&lt;a/);
  assert.doesNotMatch(note, /<a | open=|当前版本待核对/);
  assert.deepEqual(reopen(), message);
  assert.equal(JSON.stringify(report), saved);
});

test('Personal keeps the HTTP response body out of the verdict and the bound task, with a collapsed plain-text trace', () => {
  const { build, check, report } = fixture();
  const raw = '422: {"message":"<a href=/details>bad request</a>"}';
  build.status = 'failed';
  build.failureEvidence = 'system';
  build.summary = raw;
  build.files = [];
  build.effects = [{ kind:'write', path:'local-draft.txt' }];
  check.status = 'failed';
  check.failureEvidence = 'system';
  check.summary = '独立测试未收到本版候选成果。';
  const record = JSON.stringify(report);
  const reopened = personalConversation([], { quietRequests: new Set(), reports:[JSON.parse(record)] }).messages;
  assert.equal(reopened.length,1);
  assert.match(reopened[0].text,/本次交付未完成[\s\S]+服务请求失败[\s\S]+独立测试未收到本版候选成果[\s\S]+已写入 local-draft.txt/);
  assert.doesNotMatch(reopened[0].text,/422|bad request|<a/);
  assert.equal(JSON.stringify(reopened[0].personalDelivery),record);
  const notes = renderToStaticMarkup(createElement(ReviewNotes, {report}));
  assert.match(notes,/查看服务错误原文/);
  assert.match(notes,/422:[\s\S]+&lt;a/);
  assert.doesNotMatch(notes,/<a | open=|独立测试未收到/);
  const task = {
    ...build, id:build.taskId, current:build.runId, authority:1, delegationId:report.delegationId,
    personalDelivery:true, personalReview:{ ...build, authority:1, delegationId:report.delegationId },
  } as unknown as Parameters<typeof taskResultSummary>[0];
  assert.match(taskResultSummary(task),/服务请求失败/);
  assert.equal(taskResultSummary({...task, current:'new',summary:'另一轮的结论'}),'另一轮的结论');
  assert.equal(JSON.stringify(report),record);
});

test('Only a failed system response with a structured payload is collapsed', () => {
  const {build} = fixture();
  const failure = { ...build, status:'failed' as const, failureEvidence:'system' as const };
  for (const summary of ['HTTP 503: {\n  "error":"busy"\n}', '400: [{"message":"invalid"}]', ' 502: {"error":']) {
    assert.equal(reviewPresentation({...failure,summary}).note,summary);
    assert.equal(reviewPresentation({...build,summary}).summary,summary);
    assert.doesNotMatch(reviewPresentation({...failure,failureEvidence:'review',summary}).summary,/服务请求失败/);
  }
  for (const summary of ['本次缺少指定文件，请核对项目位置。','服务返回 503，请稍后查看。','版本 422: {"field":4}','当前执行状态仍需核对。','422: 请先检查文件名。']) {
    assert.deepEqual(reviewPresentation({...failure,summary}),{summary});
  }
});

for (const failedRole of ['build', 'check'] as const) test(
  'A14 a rejected joint version has no independently accepted half · ' + failedRole, () => {
    const { report, build, check, tasks } = fixture();
    const rejected = failedRole === 'check' ? check : build;
    const other = rejected === check ? build : check;
    rejected.status = 'failed';
    tasks.find(task => task.id === rejected.taskId)!.runs[0].status = 'failed';
    rejected.summary = '本版存在唯一问题。';
    other.summary = '仍然保留这段分工说明。';
    delete rejected.delivery!.verified;
    delete other.delivery!.verified;
    const historic = JSON.stringify(report);
    const project = () => personalConversation([], { quietRequests: new Set(), reports: [report] }).messages[0];
    assert.equal(personalDeliveryOutcome(report), 'failed');
    const message = project();
    assert.match(message.text, /^本次交付未完成[\s\S]+第 2 版[\s\S]+PDF/);
    assert.match(message.text, /本版存在唯一问题/);
    assert.doesNotMatch(message.text, /已通过|部分完成|仍然保留这段分工说明/);
    const cards = reportCards([message],tasks).get(report.id)!;
    assert.deepEqual(cards.map(card => card.status), ['failed','failed']);
    assert.equal(cards.find(card => card.task.id === build.taskId)!.files.length,4);
    assert.ok(cards.every(card => !card.presentation));
    const notes = renderToStaticMarkup(createElement(ReviewNotes,{ report }));
    assert.match(notes, /仍然保留这段分工说明/);
    assert.doesNotMatch(notes, / open[=>]/);
    assert.equal(JSON.stringify(report),historic);
    assert.deepEqual(project(),message);

    const ordinary = { ...other, taskId:'independent', runId:'third', sessionId:'side', delivery:undefined,
      title:'独立需求', summary:'第三项交付达标。', files:[] };
    report.items.push(ordinary);
    assert.equal(personalDeliveryOutcome(report), 'partial');
    assert.match(project().text,/本次交付部分完成[\s\S]+第三项交付达标/);
    assert.doesNotMatch(project().text,/仍然保留这段分工说明/);
  });

test('only the matching failed version is withheld in a delegation with separate results', () => {
  const { report, build, check } = fixture();
  check.status = 'failed';
  const another = fixture();
  for (const item of another.report.items) {
    item.taskId += '-other';
    item.sessionId += '-other';
    item.runId += '-other';
    item.delivery!.id = 'separate-delivery';
  }
  report.items.push(...another.report.items);
  assert.deepEqual([...unacceptedSteps(report)],[build]);
  assert.equal(personalDeliveryOutcome(report),'partial');
  for (const patch of [
    { delivery: { ...check.delivery!, version: 3 } },
    { delivery: { ...check.delivery!, required: ['CSV'] } },
    { delivery: { ...check.delivery!, role: 'build' as const } },
    { sessionId: build.sessionId }, { runId: build.runId }, { matterId: 'separate' },
  ]) {
    const isolated = { ...report,items:[build,{...check,...patch}] };
    assert.equal(unacceptedSteps(isolated).size,0);
  }
});

test('a published pair keeps its frozen scope, direct answer, hard limitations, links, and PDF snapshot', () => {
  const { message, tasks, build, check } = fixture();
  const originalText = message.text;
  const cards = reportCards([message], tasks).get(message.id);
  const delivery = cards?.[0].presentation;
  assert.ok(delivery);
  assert.equal(cards?.[1].presentation, delivery);
  assert.deepEqual(delivery.files.map((file) => [file.path, file.version]), [['report.pdf', 'frozen-3'], ['report.csv', 'frozen-2']]);
  assert.deepEqual(delivery.supportFiles.map((file) => file.path), ['report.mjs', 'report.test.mjs']);
  assert.equal(personalDeliveryFile(delivery, 'report.pdf')?.version, 'frozen-3');
  assert.equal(personalDeliveryFile(delivery, 'report.test.mjs')?.version, 'frozen-1');
  assert.equal(personalDeliveryFile(delivery, 'another-project/report.pdf'), undefined);
  assert.equal(delivery.independentSummary, check.summary);
  assert.equal(message.text, originalText);
  assert.equal(build.summary, '订单合计 **208**，五项测试均通过。限制：字体需要支持品名字符。');

  const html = renderToStaticMarkup(createElement(PersonalDeliveryReceipt, { delivery, onOpenUrl: () => {} }));
  const [visible, evidence] = html.split('<details');
  assert.match(visible, /data-delivery-version="2"/);
  assert.match(visible, /交付范围<\/b> PDF/);
  assert.match(visible, /优先要求<\/b> PDF/);
  assert.match(visible, /本版不交付<\/b> Excel/);
  assert.match(visible, /任务面板保留 1 份副本/);
  assert.match(visible, /订单合计 <strong>208<\/strong>，五项测试均通过/);
  assert.match(visible, /字体需要支持品名字符/);
  assert.match(visible, /沙箱权限被拒，未在副本上重跑导出与目视检查/);
  assert.match(visible, /2 条独立核验记录 · PDF 共 2 页 · 核对 2 个 PDF 页脚/);
  assert.doesNotMatch(visible, /独立核对四笔订单/);
  assert.match(evidence, /data-delivery-evidence="true"><summary>独立核验原文与证据<\/summary>/);
  assert.match(evidence, /独立核对四笔订单/);
  assert.match(evidence, /参考规范/);

  const links = renderToStaticMarkup(createElement(PersonalDeliveryTaskLinks, { delivery, inspect: () => {} }));
  assert.match(links, /data-delivery-role="build"><span>实施分工 · 第 2 版 PDF/);
  assert.match(links, /data-delivery-role="check"><span>独立核验分工 · 第 2 版 PDF/);
  assert.doesNotMatch(links, /Excel|已核对|第 3 版/);
});

test('compact rendering requires a complete pair with matching matter, run, frozen scope, and evidence', () => {
  const changes: ((data: ReturnType<typeof fixture>) => void)[] = [
    ({ report }) => { report.items.pop(); },
    ({ report, tasks }) => {
      tasks.push({ ...tasks[0], id:'later', sessionId:'future', status:'stopped', files:[], runs:[] });
      report.unstarted = [{ taskId: 'later', sessionId:'future', matterId: 'matter', title:'后续', reason:'failed' }];
    },
    ({ check }) => { check.delivery!.role = 'build'; },
    ({ check, tasks }) => { check.matterId = tasks[1].matterId = 'another-matter'; },
    ({ check }) => { check.delivery!.version = 1; },
    ({ check }) => { check.delivery!.required = ['PDF', 'Excel']; },
    ({ check }) => { check.delivery!.priority = []; },
    ({ check }) => { check.delivery!.verified!.files = 3; },
    ({ check }) => { check.delivery!.verified!.footers = [2]; },
    ({ check }) => { check.delivery!.verified = undefined; },
    ({ tasks }) => { tasks[0].runs[0].delegationId = 'unrelated'; },
    ({ tasks }) => { tasks[0].files = tasks[0].files.filter((file) => file.version !== 'frozen-3'); },
    ({ tasks }) => { tasks[0].files = tasks[0].files.map((file) => ({ ...file, snapshotAvailable: false })); },
    ({ tasks, check }) => { check.status = tasks[1].runs[0].status = 'failed'; },
  ];
  for (const change of changes) {
    const data = fixture();
    change(data);
    const cards = reportCards([data.message], data.tasks).get(data.message.id);
    assert.ok(cards);
    assert.ok(cards.every((card) => card.presentation === undefined));
  }
});

test('an inaccessible receipt removes the entire stale report projection', () => {
  const { message, tasks } = fixture();
  assert.equal(reportCards([message], [tasks[0]]).has(message.id), false);
  tasks[1].projectParticipation = {
    ownerId: 'owner', token: 'old-grant', directory: { dev: 1, ino: 1 }, withdrawn: true,
  };
  assert.equal(reportCards([message], tasks).has(message.id), false);
});

test('Markdown direct answers stay complete and an explicitly requested source stays visible', () => {
  const { message, tasks, build, check } = fixture();
  build.delivery!.required = check.delivery!.required = ['report.mjs'];
  build.delivery!.priority = check.delivery!.priority = [];
  build.summary = '## 运行说明\n\n```sh\n# 限制：这是代码里的原文\nnode report.mjs\n```\n\n' + '原文'.repeat(300) + '最后一行。';
  const delivery = reportCards([message], tasks).get(message.id)?.[0].presentation;
  assert.ok(delivery);
  assert.equal(delivery.summary, build.summary);
  assert.equal(delivery.files[0].path, 'report.mjs');
  assert.equal(delivery.supportFiles.some((file) => file.path === 'report.mjs'), false);
});

test('a priority receipt needs an exact stage-to-final pin of the same published version', () => {
  const { message, tasks, build, check, report } = fixture();
  build.delivery!.required = check.delivery!.required = ['PDF', 'CSV'];
  const archive = 'delivery-' + 'b'.repeat(64);
  build.files[3].version = archive;
  tasks[0].files.find((file) => file.runId === build.runId && file.path === 'report.pdf')!.version = archive;
  const proof = {
    deliveryId: build.delivery!.id,
    version: build.delivery!.version,
    delegationId: report.delegationId,
    files: [{
      path: 'report.pdf', stagedVersion: 'delivery-' + 'a'.repeat(64), finalVersion: archive,
      sha256: 'c'.repeat(64), items: ['PDF'],
    }],
  };
  build.delivery!.priorityProof = proof;
  const markup = () => {
    const delivery = reportCards([message], tasks).get(message.id)?.[0].presentation;
    assert.ok(delivery);
    return renderToStaticMarkup(createElement(PersonalDeliveryReceipt, { delivery, onOpenUrl: () => {} }));
  };
  assert.match(markup(), /已优先交付<\/b> PDF/);
  build.delivery!.priorityProof = { ...proof, version: 1 };
  assert.match(markup(), /优先要求<\/b> PDF/);
  assert.doesNotMatch(markup(), /已优先交付/);
  build.delivery!.priorityProof = { ...proof, files: [{ ...proof.files[0], finalVersion: 'delivery-' + 'd'.repeat(64) }] };
  assert.doesNotMatch(markup(), /已优先交付/);
});

test('a saved stage in the Personal panel identifies preferred output, remaining work and pending review', () => {
  const delivery: DeliveryProgress = {
    id: 'delivery', version: 2, required: ['PDF', 'CSV'], priority: ['PDF'], excluded: ['Excel'],
    label: '等待开发提交', initialGoal: '导出报表',
    roles: [{ role: 'build', state: 'adopted' }, { role: 'check', state: 'adopted' }],
    issues: [], retained: ['previous.xlsx'], changes: [], outstanding: ['CSV'],
    partial: [{ path: 'report.pdf', sessionId: 'build', version: 'delivery-' + 'a'.repeat(64), items: ['PDF'] }],
    preserved: [{ path: 'previous.xlsx', sessionId: 'build', version: 'delivery-' + 'b'.repeat(64) }],
  };
  const markup = renderToStaticMarkup(createElement(DeliveryProgressView, { delivery, onOpenFile: () => {} }));
  assert.match(markup, /优先要求 PDF/);
  assert.match(markup, /尚缺 CSV/);
  assert.match(markup, /阶段成果 · 待验收/);
  assert.match(markup, /report\.pdf · PDF（优先项）/);
  assert.match(markup, /保留副本[\s\S]*previous\.xlsx/);
  assert.doesNotMatch(markup, /已优先交付|条独立核验记录|aria-live/);
});
