import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Message, Task } from '../src/pi/shared';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { PersonalDeliveryReceipt, PersonalDeliveryTaskLinks } from '../src/pi/renderer/PersonalDeliveryReceipt';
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
  assert.match(visible, /优先项<\/b> PDF/);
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
