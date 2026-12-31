import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Task } from '../src/pi/shared';
import type { MatterGroup, ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { historyFiles, historyMatches, PersonalFileHistory } from '../src/pi/renderer/PersonalFileHistory';
import { matterTimeline, PersonalMatterStatus, statusAnchor } from '../src/pi/renderer/PersonalMatterStatus';
import { MatterRail } from '../src/pi/renderer/MatterRail';

const never = () => assert.fail('Rendering may not send, navigate, or authorize');
const now = new Date(2026, 11, 20, 17, 5);
const task: Task = {
  id: 't', matterId: 'm', title: '内部步骤', topic: '销售简报', summary: '工作摘要', goal: '内部目标',
  delegationId: 'd', sessionId: 's', workspace: 'test', status: 'done', takeover: false,
  created: 3, updated: 20, runs: [], pending: [],
  files: [1, 2, 3].map(n => ({
    path: 'work/图表.pdf', sessionId: 's', version: 'snapshot-' + n, runId: 'r' + n, at: 10 + n,
    snapshotAvailable: n !== 1,
  })),
};
const group: MatterGroup = { id: 'm', key: 'matter:m', title: task.topic, tasks: [task], updated: 20 };
const reports = new Map<string, ReceiptCard[]>(task.files.map((file, i) => [
  'msg-' + i, [{ task, status: 'done', files: [file], runId: file.runId }],
]));
const reportTimes = new Map(task.files.map((_, i) => [
  'msg-' + i, new Date(2026, 11, 18 + i, 12, 15).getTime(),
]));
const input = { groups: [group], reports, reportTimes };

test('history returns the exact report and snapshot for a filename, version and publication time', () => {
  const rows = historyFiles(input, now);
  assert.deepEqual(rows.map(row => row.label), ['v3', 'v2', 'v1']);
  const matches = rows.filter(row => historyMatches(row, '图表 V2 昨天 12:15'));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].report.id, 'msg-1');
  assert.equal(matches[0].file.version, 'snapshot-2');
  assert.equal(matches[0].available, true);
  assert.ok(historyMatches(matches[0], '图表 2026-12-19 第2版'));
  assert.ok(!historyMatches({ ...matches[0], label: 'v20' }, 'v2'));
  assert.equal(rows[2].available, false);
  const html = render(h(PersonalFileHistory, { ...input, onClose: never, onFile: never, onOpenReport: never }));
  assert.match(html, /预览 图表.pdf v2.*回到原消息 图表.pdf v2/s);
  assert.match(html, /这版文件暂不可用.*回到原消息 图表.pdf v1/s);
  assert.doesNotMatch(html, /预览 图表.pdf v1|内部步骤|工作摘要|snapshot-/);
  assert.equal(historyFiles({ ...input, unavailableMatterIds: ['m'] }).length, 0);
});

test('one live slot per matter updates in place, skips inaccessible rows and leaves completed reports alone', () => {
  const messages: Message[] = [{ id: 'question', role: 'user', text: '请制作简报', at: 2 }];
  const running = { ...task, status: 'running' as const };
  const active = { ...group, tasks: [running, { ...running, id: 'other' }] };
  const first = matterTimeline(messages, [active], new Map(), new Map(), []);
  const id = statusAnchor(group.key);
  assert.deepEqual(first.messages.map(item => item.id), ['question', id]);
  assert.equal(first.cards.get(id)?.status.label, '进行中');
  const second = matterTimeline(messages, [active], new Map(), new Map(), [{
    id: 'need', matterId: 'm', token: 'ticket', title: '请补充原表', detail: '', kind: 'missing',
    choices: [], state: 'pending', canCheck: false,
  }]);
  assert.equal(second.cards.size, 1);
  assert.deepEqual(second.messages, first.messages);
  const html = render(h(PersonalMatterStatus, { card: second.cards.get(id)!, onQuote: never, onOpen: never }));
  assert.match(html, /待补件.*现在补充.*查看事项/s);
  assert.doesNotMatch(html, /内部步骤|工作摘要|ticket|分工|已同步到/);
  assert.equal(matterTimeline(messages, [active], new Map(), new Map(), [], ['m']).cards.size, 0);
  assert.equal(matterTimeline(messages, [group], reports, reportTimes, []).cards.size, 0);
  assert.equal(messages.length, 1);
});

test('the matter list preserves the reply anchor and does not count a partial draft as a confirmation', () => {
  const html = render(h(MatterRail, {
    tab: 'matters', groups: [], reportTimes, standalone: true, expanded: false, decisions: [],
    onQuote: never, onLocate: never, onOpenReport: never, onClose: never, onExpand: never,
    onHistory: never, setTab: never, outgoing: [
      { id: 'r1', title: '函件草稿', status: '待补充', summary: '缺少地址', pending: false, at: 4 },
      { id: 'r2', title: '另一封信', status: '已接收', summary: '已接收', pending: false, at: 5 },
    ],
  }));
  assert.match(html, /待你处理.*函件草稿.*缺少地址.*待补充.*最近完成.*另一封信.*查找历史成果/s);
  assert.doesNotMatch(html, /待确认|还没有事项/);
});
