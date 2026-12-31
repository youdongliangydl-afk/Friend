import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersonalDecision } from '../src/pi/personal-board-contract';
import type { Session, Task } from '../src/pi/shared';
import { PersonalAccessSettings, personalAccessTargets } from '../src/pi/renderer/PersonalAccessSettings';
import { MatterRail } from '../src/pi/renderer/MatterRail';
import { PersonalStatusStrip } from '../src/pi/renderer/PersonalStatusStrip';
import { PersonalDecisionList } from '../src/pi/renderer/PersonalDecisionList';
import type { PersonalDecisionFeed } from '../src/pi/renderer/personal-decision-feed';
import type { MatterGroup, ReceiptCard, TaskFile } from '../src/pi/renderer/assistant-desk';
import {
  decisionPrompt, matterProgress, matterReports, personalMatches, personalMatterGroups,
} from '../src/pi/renderer/personal-matter-view';
import { matchMatterSupply, usePersonalSupply } from '../src/pi/renderer/useMatterSupply';

const refuse = (): never => assert.fail('只读展示不应触发动作');
const ownerId = 'person';
const file: TaskFile = { sessionId: 'run-session', version: 'v1', runId: 'run-1', at: 80, path: '核对/结果.txt' };
function task(change: Partial<Task> = {}): Task {
  return {
    id: 'private-id', title: '内部核查', topic: '餐会', goal: '内部目标', sessionId: 'run-session',
    workspace: '/private/folder', matterId: 'first', delegationId: 'delegation', status: 'done',
    summary: '执行日志与模型错误', created: 1, updated: 80, files: [file], runs: [], pending: [], takeover: false,
    ...change,
  };
}
function group(change: Partial<Task> = {}): MatterGroup {
  const t = task(change);
  return { key: 'matter:' + t.matterId, id: t.matterId, title: t.topic, tasks: [t], updated: t.updated };
}
const first = group();
const second = group({ id: 'sibling', matterId: 'other', title: '内部规划', created: 2, updated: 95 });
const missing: PersonalDecision = {
  id: 'question', token: 'private-token', matterId: first.id, state: 'pending',
  title: '内部标题', detail: '内部目录', kind: 'missing', chatReply: 'files', canCheck: false,
  paths: ['来稿/附件.csv'], choices: [{ id: 'ready', label: '已补齐，继续' }], allowReject: true,
  canRevealProject: true, inputProject: '/private/folder', rejectEffect: '停止分工',
  blockedSteps: [{ title: '内部任务', statusLabel: '等待' }],
  independentSteps: [{ title: '其他工作', statusLabel: '处理中' }],
};
const feed = (...decisions: PersonalDecision[]): PersonalDecisionFeed =>
  ({ status: 'ready', count: decisions.length, decisions, reload: refuse });
const card: ReceiptCard = { task: first.tasks[0], files: [file], deliveryVersion: 1, status: 'done' };
const reports = new Map([['report-1', [card]]]);
const reportTimes = new Map([['report-1', 90]]);
function rail(props: Partial<ComponentProps<typeof MatterRail>> = {}) {
  return renderToStaticMarkup(createElement(MatterRail, {
    tab: 'matters', groups: [first, second], setTab: refuse, onQuote: refuse, onBrowse: refuse, decisions: [],
    onClose: refuse, onExpand: refuse, onFile: refuse, onOpenReport: refuse, reports, reportTimes, expanded: false, ...props,
  }));
}
function strip(state: PersonalDecisionFeed) {
  return renderToStaticMarkup(createElement(PersonalStatusStrip, {
    ownerId, feed: state, progress: '普通进度', groups: [first, second], onPick: refuse, onQuote: refuse,
  }));
}

test('Personal omits internal work names from duplicate labels, without mutating source groups', () => {
  const groups = personalMatterGroups([{ ...second, hint: '内部规划' }, first]);
  assert.deepEqual(groups.map(g => g.hint), ['第 2 项', '第 1 项']);
  assert.equal(first.hint, undefined);
  const html = rail({ decisions: [missing] });
  assert.match(html, /餐会 · 第 1 项/);
  assert.match(html, /餐会 · 第 2 项/);
  assert.match(html, /等你补充 附件.csv/);
  assert.doesNotMatch(html, /内部|private|工作会话|任务详情|新建事项|编辑事项|执行记录|执行日志|受阻步骤/);
  assert.ok(personalMatches('餐 会', '餐会 · 第 1 项'));
  assert.ok(!personalMatches('内部核查', groups[0].title));
});

test('history browsing is independent of the draft and never falls back to a namesake', () => {
  const html = rail({ browseKey: first.key, reference: second.key, decisions: [missing] });
  assert.match(html, /餐会 · 第 1 项/);
  assert.match(html, /在主对话引用/);
  assert.match(html, /在主对话附上文件/);
  assert.doesNotMatch(html, /主对话持续引用中|第 2 项|private|内部|项目授权|审批|已补齐，继续/);
  assert.match(rail({ browseKey: first.key, reference: first.key }), /主对话持续引用中/);
  const gone = rail({ browseKey: first.key, reference: second.key, groups: [second] });
  assert.match(gone, /暂时无法查看这件事/);
  assert.doesNotMatch(gone, /餐会|结果.txt|附件.csv|在主对话引用/);
});

test('the file list is based on a scoped report, never all files in a work session', () => {
  const unreported = { ...file, path: 'private-note.md', version: 'new' };
  const html = rail({ groups: [group({ files: [unreported, file] })], tab: 'files' });
  assert.match(html, /结果.txt/);
  assert.doesNotMatch(html, /private-note|核对\/结果|run-session/);
  for (const mismatch of [{ sessionId: 'different' }, { version: 'new' }, { at: 81 }, { runId: 'run-2' }]) {
    const changed = group({ files: [{ ...file, ...mismatch }] });
    assert.doesNotMatch(rail({ groups: [changed], tab: 'files' }), /结果.txt/);
  }
  assert.doesNotMatch(rail({ reports: undefined, tab: 'files' }), /结果.txt/);
  assert.match(rail({ tab: 'files', reports: new Map([['old', [{...card, files: [{...file, snapshotAvailable:false}]}]]]) }),
    /这版文件暂不可用/);
});

test('U62 binds each rendered revision to its own report, newest first', () => {
  const history = new Map([['report-2', [{...card, deliveryVersion: 2}]], ...reports]);
  const times = new Map([...reportTimes, ['report-2', 100] as const]);
  const index = matterReports([first], history, times);
  assert.deepEqual(index.get(first.key)?.map(item => [item.id, item.version]), [['report-2', 2], ['report-1', 1]]);
  const html = rail({ tab: 'history', reports: history, reportTimes: times, activeReport: 'report-1' });
  assert.match(html, /report-2.*第 2 版.*report-1.*aria-current="location".*第 1 版/);
  assert.doesNotMatch(html, /内部|执行|工作记录/);
});

test('waiting, paused and outstanding checks do not look like verified delivery', () => {
  assert.equal(matterProgress(first, [missing]).label, '待补件');
  assert.equal(matterProgress(group({ status: 'paused' }), []).label, '已暂停');
  assert.equal(matterProgress(group({ needsVerification: true }), []).label, '待核对');
  assert.equal(matterProgress(group({ status: 'running' }), []).label, '进行中');
  assert.equal(matterProgress(first, [], {id:'r', files:[], complete:false}).label, '需查看');
  assert.match(decisionPrompt({ ...missing, state:'uncertain' }), /核对/);
});

test('single and multiple pending actions stay compact and never mount hidden action forms', () => {
  assert.equal(strip(feed()), '');
  const one = strip(feed(missing));
  assert.match(one, /等你补充 附件.csv.*从对话补件/);
  assert.doesNotMatch(one, /内部|普通进度|private|已补齐，继续|停止等待/);
  const more = strip(feed(missing, { ...missing, id: 'two', matterId: 'other' }));
  assert.match(more, /待我处理 · 2/);
  assert.doesNotMatch(more, /从对话补件|已补齐，继续|private|普通进度/);
  const lost = strip({ status: 'unavailable', retainedDecisions: [missing], reload: refuse });
  assert.match(lost, /重试/);
  assert.doesNotMatch(lost, /附件|private|餐会|补件/);
});

test('only the requested owner decision is available in chat, including stop and check without replay', () => {
  const render = (d: PersonalDecision) => renderToStaticMarkup(createElement(PersonalDecisionList, {
    ownerId, selectedId: missing.id, feed: feed(d, { ...missing, id: 'two', paths: ['另一份.txt'] }),
  }));
  const html = render(missing);
  assert.match(html, /来稿\/附件.csv.*在访达中显示文件夹.*已补齐，继续.*停止等待/);
  assert.doesNotMatch(html, /内部|分工|private|另一份|独立工作/);
  const uncertain = render({ ...missing, state: 'uncertain', canCheck: true, canStopChecking: true });
  assert.match(uncertain, /核对结果.*结束等待/);
  assert.doesNotMatch(uncertain, /已补齐，继续|停止等待/);
  const conflict = render({ ...missing, kind:'conflict', chatReply:undefined, detail:'检查文件内容',
    choices:[{id:'keep',label:'保留原件'},{id:'copy',label:'另存副本'}] });
  assert.match(conflict, /保留原件.*另存副本.*type="submit"[^>]*disabled/);
});

test('attachments never bind on a quote, a refresh, a stale target or an ambiguous filename', () => {
  const paths = ['/incoming/附件.csv'];
  assert.deepEqual(matchMatterSupply(feed(missing), paths, first.key, false, [first]), [missing]);
  assert.deepEqual(matchMatterSupply(feed(missing), paths, second.key, false), []);
  assert.deepEqual(matchMatterSupply(feed(missing), paths, first.key, true), []);
  assert.deepEqual(matchMatterSupply(feed(missing), paths, first.key, false, [second]), []);
  const duplicate = { ...missing, id: 'elsewhere', matterId: second.id };
  assert.deepEqual(matchMatterSupply(feed(missing, duplicate), paths, undefined, false, [first]), []);
  assert.deepEqual(matchMatterSupply(feed(missing, duplicate), paths, first.key, false, [first]), [missing]);
  assert.deepEqual(matchMatterSupply(feed(missing), [...paths, '/second/附件.csv'], undefined, false), []);
  const state = feed(missing);
  if (state.status === 'ready') {
    assert.deepEqual(matchMatterSupply({...state,refreshing:true},paths,first.key,false), []);
  }
  function Bound({ decisions }: { decisions: PersonalDecision[] }) {
    const supply = usePersonalSupply(ownerId, feed(...decisions), paths, undefined, true, false, [first, second]);
    return createElement('div', null, supply.hint, supply.pendingSupply() ? 'eligible' : 'plain');
  }
  assert.equal(renderToStaticMarkup(createElement(Bound,{decisions:[missing]})), '<div>eligible</div>');
  assert.equal(renderToStaticMarkup(createElement(Bound,{decisions:[missing, {...missing, id:'two', matterId:second.id}]})),
    '<div>plain</div>');
});

test('project observation requires active owner, exact directory and a normal user conversation', () => {
  const target = { sessionId:'user-chat', title:'周一', workspace:'/mine', temporary:false,
    excluded:false, projectAllowed:false };
  const owner = { id:ownerId, kind:'assistant' } as Session;
  const chat = { id:target.sessionId, kind:'chat', workspace:target.workspace } as Session;
  const scope = { assistantId:ownerId, sessions:[owner, chat], tasks:[] as Task[] };
  const allowed = personalAccessTargets(scope, ownerId, [target]);
  assert.deepEqual(allowed,[target]);
  assert.deepEqual(personalAccessTargets(scope,'other',[target]),[]);
  assert.deepEqual(personalAccessTargets(scope,ownerId,[{...target,workspace:'/different'}]),[]);
  assert.deepEqual(personalAccessTargets({...scope,tasks:[task({sessionId:chat.id})]},ownerId,[target]),[]);
  for (const field of ['managed','archived','isChild','taskId','temporary','privateAssignmentHistory',
    'takeover','projectDiagnosis','parentId','delegationRoot','detachedAssignment']) {
    assert.deepEqual(personalAccessTargets({...scope,sessions:[owner,{...chat,[field]:true}]},ownerId,[target]),[],field);
  }
  const html = renderToStaticMarkup(createElement(PersonalAccessSettings,{ownerId}));
  assert.match(html,/只读观察与排除/);
  assert.doesNotMatch(html,/user-chat|项目记录|执行|会话|Work|switch/);
});

test('browsing a revoked assignment reveals neither its name nor its previous result', () => {
  const withdrawn = group({projectParticipation:{ownerId, token:'secret', directory:{dev:1,ino:2},withdrawn:true}});
  const html = rail({groups:[withdrawn],browseKey:first.key,decisions:[missing]});
  assert.match(html,/暂时无法查看这件事/);
  assert.doesNotMatch(html,/secret|餐会|结果.txt|附件.csv/);
});
