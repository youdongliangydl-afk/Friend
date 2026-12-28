import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { desktopPrefs } from '../src/pi/preferences';
import { displayMessage } from '../src/pi/engine-history';
import type { Message, Session, View } from '../src/pi/shared';
import { checkAfterEdit, checkedSnapshot, checkEvidence, pendingCheck, retest, workChecks } from '../src/pi/renderer/work-issue-model';
import { ordinaryWorkDisplay, workProject } from '../src/pi/renderer/work-preview-model';
import { emptyDeck, visitTab, workTab } from '../src/pi/renderer/workspace-tabs';
import { changeTurns, compareSnapshot, diffRows } from '../src/pi/renderer/workbench-diff-model';

const style = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { WorkIssuePanel } = await import('../src/pi/renderer/WorkIssuePanel');
const { WorkActivity, activityPairs } = await import('../src/pi/renderer/WorkActivity');
const { ReviewPause } = await import('../src/pi/renderer/WorkCheckParts');
const { WorkReview, WorkTools } = await import('../src/pi/renderer/WorkTools');
const { Workbench } = await import('../src/pi/renderer/Workbench');
const { WorkspaceTabs } = await import('../src/pi/renderer/WorkspaceTabs');
const { WorkbenchDiff } = await import('../src/pi/renderer/WorkbenchDiff');
const { WorkMenu } = await import('../src/pi/renderer/WorkMenu');
const { TrajectoryPanel } = await import('../src/pi/renderer/TrajectoryPanel');
const { SourceComparison, sourceHunk } = await import('../src/pi/renderer/SourceComparison');
const { Conversation } = await import('../src/pi/renderer/Conversation');
style.deregister();

const noop = () => {};
const session: Session = {
  id: 'work', kind: 'chat', workspace: '/sandbox', title: '界面调整', created: 1, updated: 2,
  model: 'test', permission: 'ask', pinned: false, archived: false, status: 'idle',
};
const view = (messages: Message[], patch: Partial<Session> = {}): View => ({
  session: { ...session, ...patch }, messages, delta: '', pending: [], queue: [], tools: [],
});
const page = 'ui/cards.html';
const lines = Array.from({length: 30}, (_, i) => 'row' + (i + 1));
const text = (px: number) => lines.map((s, i) => i === 16 ? 'button { margin: ' + px + 'px }' : s).join('\n');
const edit = (id: string, before: number, after: number): Message => ({
  id, role: 'tool', at: 10, tool: 'edit', text: 'done', outcome: 'ok', file: page,
  applied: true, beforeHash: 'v' + before, before: text(before), after: text(after),
  hash: 'v' + after, afterHash: 'v' + after,
});
const first = edit('edit1', 3, 8);
const second = edit('edit2', 8, 28);
const prompt: Message = { role: 'user', at: 0, text: '调整', id: 'one' };
const follow = { ...prompt, id: 'two', text: '修改' };
const geometry = { file: page, line: 17, viewport: {width: 320, height: 740},
  rect: {x: 40, y: 690, width: 100, height: 42}, expected: '28px', actual: '8px' };
const failure = JSON.stringify(geometry) + '\nFAIL ' + page + ':17\nExpected: 28px\nReceived: 8px';
const success = 'PASS ' + page + ':17 button margin 28px';
const manifestHash = 'f'.repeat(64);
function projected(output: string, passed: boolean, id = passed ? 'ok' : 'error', patch = {}) {
  const result = { status: passed ? 'passed' : 'failed', output, exitCode: passed ? 0 : 1, signal: null };
  return displayMessage({
    type: 'message', parentId: null, id, timestamp: new Date(1).toISOString(),
    message: { role: 'toolResult', toolName: 'run_tests', toolCallId: 'same', isError: !passed, timestamp: passed ? 30 : 15,
      details: { ...result, testStatus: result.status, status: id, manifestHash, operationId: (passed ? 'a' : 'b').repeat(64), ...patch },
      content: [{ type: 'text', text: JSON.stringify(result) }] },
  })!;
}
const earlier = projected(failure, false);
const later = projected(success, true);
const scenario = view([prompt, first, earlier, follow, second, later]);

test('pausing and unpausing bind only to one actual failed operation, not its call or time', () => {
  const row = {id: 'b'.repeat(64), target: 'run_tests', at: 1};
  const v = view([first, earlier]);
  assert.equal(pendingCheck(v, row), earlier);
  assert.equal(pendingCheck(v, {...row, id: 'same'}), undefined);
  assert.equal(pendingCheck(v, {...row, target: 'run_shell'}), undefined);
  assert.equal(pendingCheck(view([earlier, earlier]), row), undefined);
  assert.equal(pendingCheck(view([later]), { ...row, id: later.testOperationId! }), undefined);
  assert.equal(projected(failure, false, 'error',{ operationId: 'not-a-digest', manifestHash: 'bad' }).testManifestHash, undefined);
  assert.equal(projected(failure, false, 'error',{ operationId: 'bad' }).testOperationId, undefined);
  const html = render(h(ReviewPause, { view: v, row: earlier, onOpen: noop, verify: async () => {} }));
  assert.match(html, /项目测试未通过.*ui\/cards.html:17.*查看检查记录.*8 px.*28 px.*待核实.*不会重跑.*已核实，解除暂停/s);
});

test('an exact later result is linked in history and grouped in progress without hiding rows after filtering', () => {
  const match = retest(scenario, earlier, later);
  assert.equal(match?.after.actual.value, 28);
  assert.equal(match?.before.actual.value, 8);
  assert.equal(match?.before.path, page);
  const {paired, consumed} = activityPairs(scenario, [first, earlier, second, later]);
  assert.equal(paired.size, 1);
  assert.ok(consumed.has(earlier));
  assert.equal(activityPairs(scenario, [earlier]).paired.size, 0);
  const html = render(h(WorkActivity, {view: scenario, pair: match!, locate: noop}));
  assert.match(html, /本次复验.*28 px.*通过.*上一轮.*8 px.*未通过/s);
  assert.equal((html.match(/定位会话/g) ?? []).length, 2);
  const issue = render(h(WorkIssuePanel, {view: scenario, request:{id: earlier.id}, onLocate: noop,
    onSnapshot: noop, onContinue: noop, onTrace: noop}));
  assert.match(issue, /历史检查.*定位快照 · 第 17 行.*当时项目测试未通过.*复验通过，实测 28 px.*查看复验/s);
  assert.match(issue, /退出码 1.*FAIL ui\/cards.html:17\nExpected: 28px\nReceived: 8px.*视口.*320 × 740.*完整原文.*复制原文/s);
  assert.doesNotMatch(issue, /继续修复|开始定位|录音/);
});

test('a pass without a matching target, expected value, manifest, unit or unambiguous receipt stays separate', () => {
  for (const alt of [
    'PASS', success.replace('28px', '28ms'), success.replace('28px', '29px'), success.replace(':17', ':3'),
    success.replace(page, 'elsewhere/cards.html'), success + '\n' + success, success.replace(page, '../cards.html'),
    JSON.stringify({...geometry, expected: '27px', actual:'28px'}),
  ]) {
    const last = projected(alt, true);
    assert.equal(retest(view([earlier, second, last]), earlier, last), undefined, alt);
  }
  for (const patch of [{testManifestHash:undefined}, {testManifestHash:'f'}, {priorWorkspace:true}, {truncated:true}, {outcome:'unknown'}]) {
    const last = {...later, ...patch};
    assert.equal(retest(view([earlier, second, last]), earlier, last), undefined);
  }
  const mixed = projected(failure + '\nExpected: 10px\nReceived: 3px', false);
  assert.equal(retest(view([mixed, later]), mixed, later), undefined);
  for (const gap of [{...second, file:'check.ts'}, {...second, tool:'run_shell'}, {...second, priorWorkspace:true}]) {
    assert.equal(retest(view([earlier, gap, later]), earlier, later), undefined);
  }
});

test('one click uses the original edit snapshot or its own trace, never a newer file', () => {
  assert.deepEqual(checkedSnapshot(scenario, earlier), { path:page, line:17, messageId:first.id });
  assert.deepEqual(checkedSnapshot(scenario, later), { path:page, line:17, messageId:second.id });
  for (const patch of [{truncated:true},{hash:'other'}, {priorWorkspace:true}, {after:'too short'}, {error:true}]) {
    assert.equal(checkedSnapshot(view([{...first,...patch}, earlier]), earlier), undefined);
  }
  assert.equal(checkedSnapshot(view([first, earlier, later]), later), undefined);
  assert.equal(checkedSnapshot(view([first, earlier], {managed:true}), earlier), undefined);
  const html = render(h(WorkIssuePanel,{view:view([earlier]), onLocate:noop, onContinue:noop, onTrace:noop}));
  assert.match(html, /定位检查记录/);
  assert.doesNotMatch(html, /定位快照/);
});

test('ordinary forks show one immutable card per turn, never extending voice eligibility', () => {
  const v = view(scenario.messages, {parentId:'source'});
  assert.ok(ordinaryWorkDisplay(v.session));
  assert.equal(workProject(v.session), false);
  assert.deepEqual(workChecks(v), []);
  assert.deepEqual(workChecks(v,true),[later, earlier]);
  for (const patch of [{isChild:true}, {taskId:'task'}, {privateAssignmentHistory:true}, {managed:true}, {detachedAssignment:true}] as const) {
    assert.ok(!ordinaryWorkDisplay({...v.session, ...patch}));
  }
  const html = render(h(Conversation,{view:v, act:async()=>({}), onQuote:noop, onOpenFile:noop, onOpenUrl:noop,
    workReview:{ checks:noop, preview:noop }}));
  assert.equal((html.match(/data-work-change=/g) ?? []).length, 2);
  // Execution history keeps its tool summary. Only the duplicate file cards go away.
  assert.doesNotMatch(html, /pi-turn-file-summary/);
  assert.equal((html.match(/class="pi-file-card[ "]/g) ?? []).length, 2);
  assert.match(html, /pi-tool-trace-collapse/);
});

test('daily work favors recorded effect over code and retains the old turn test when another question arrives', () => {
  const v = view([...scenario.messages, {...prompt,id:'third'}]);
  assert.equal(checkAfterEdit(v,first),earlier);
  assert.equal(checkAfterEdit(v,second),later);
  assert.equal(checkAfterEdit(view([second,prompt,later]),second),undefined);
  const output = (daily: boolean) => render(h(WorkReview, {
    view:v, turn: changeTurns(v.messages)[1], latest:false, lookup:compareSnapshot,
    grouped:{file:'file', openFile:noop}, actions:{daily, preview:noop, checks:noop},
  }));
  assert.match(output(true), /实测从 8 px 变为 28 px.*项目测试通过.*查看代码差异.*查看页面/s);
  assert.doesNotMatch(output(true), /work-snippet|button \{ margin/);
  assert.match(output(false), /work-snippet.*8px.*28px/s);
});

test('source comparison starts at the edit and expands real adjacent source lines', () => {
  const diff = compareSnapshot(second);
  assert.ok('parts' in diff);
  const rows = diffRows(diff);
  const hunk = sourceHunk(rows, second.before!, second.after!)!;
  assert.equal(hunk.above, 15);
  assert.equal(hunk.below, 12);
  assert.deepEqual(hunk.rows.map(r=>r.line.number), [16,17,17,18]);
  assert.equal(sourceHunk(rows, second.before!, second.after!,0,100,100)!.rows.length,31);
  const html = render(h(SourceComparison, {path:page, before:second.before!, after:second.after!, baseline:'编辑前', open:noop}));
  assert.match(html, /查看全文.*展开上方 15 行.*row16.*编辑前.*当前文件.*row18.*展开下方 12 行/s);
  assert.doesNotMatch(html, /row1<|row30/);
});

test('changes distinguish file count and edit count, folding older versions without losing them', () => {
  const html = render(h(WorkbenchDiff,{ messages:scenario.messages, scope:'all', onSessionChanges:noop,
    layout:'unified', treeOpen:false, onScope:noop, onLayout:noop, onTree:noop, folded:[], onFold:noop, onSelect:noop }));
  assert.match(html,/1 个文件 · 2 次修改/);
  assert.equal((html.match(/class="pwd-turn wr-file-group"/g) ?? []).length, 1);
  assert.match(html,/第 2 轮 · 第 2 次修改.*展开变更 ui\/cards.html.*第 1 轮 · 第 1 次修改/s);
});

test('preview options use a keyboard-accessible app selection list', () => {
  const html = render(h(WorkMenu,{name:'预览方式',label:'适应宽度',choice:true,children:'options'}));
  assert.match(html,/aria-haspopup="listbox".*role="listbox"/s);
});

test('trajectory search, status and failure controls precede the distinct timeline and timed receipts', () => {
  const html = render(h(TrajectoryPanel,{rows:[{id:'t',turn:1,kind:'tool',label:'run_tests',text:'退出码 1',at:10,error:true,durationMs:1300}]}));
  assert.match(html,/显示选项.*wr-trace-find.*搜索轨迹.*筛选执行状态.*失败定位|显示选项.*wr-trace-find.*搜索轨迹.*失败定位.*筛选执行状态/s);
  assert.match(html,/下一失败.*全局时间线.*运行项目测试.*退出码 1.*1\.30 s/s);
});

test('no assumed output or injected command text appears as a measurement', () => {
  const fake = projected('Nothing measured', true);
  assert.equal(checkEvidence(view([fake]), fake).comparison, undefined);
  assert.equal(checkEvidence(view([fake]), fake).output, 'Nothing measured');
});

test('the progress panel places both actual runs together and keeps explicit file actions', () => {
  const tree = {visible:false, folders:new Set<string>()};
  const html = render(h(Workbench, {view:scenario, memory:{}, tree, prefs:desktopPrefs(), onLocate:noop,
    selection:{tab:'activity'}, navigate:noop}));
  assert.equal((html.match(/aria-label="两次项目测试"/g) ?? []).length, 1);
  assert.equal((html.match(/class="wr-file-links"/g) ?? []).length, 2);
  assert.match(html,/ui\/cards.html · 第 17 行.*定位会话<\/button><button[^>]+>查看文件 ↗/s);
  const snap = checkedSnapshot(scenario, earlier)!;
  const file = render(h(Workbench, {view:scenario, memory:{}, tree, prefs:desktopPrefs(),
    selection:{tab:'files',...snap}, navigate:noop}));
  assert.match(file, /data-n="17">button \{ margin: 8px \}/);
  assert.doesNotMatch(file, /margin: 28px/);
});

test('the tools menu exposes only fixed actions and the collapsed manager regardless of visit history', () => {
  const tabs = [workTab('work',{tab:'files',path:'one.txt'}), workTab('work',{tab:'activity'}),
    workTab('work',{tab:'render'}), workTab('work',{tab:'checks'}), workTab('work',{tab:'changes'})];
  const deck = tabs.reduce((d,t) => visitTab(d,t), emptyDeck);
  const menu = (history: string[]) => render(h(WorkTools, {
    active:true, view:scenario, open:noop, terminal:false, toggleTerminal:noop, extra:noop,
    children:h(WorkspaceTabs,{compact:true, owner:session.id, deck:{...deck,history}, active:tabs[3].id,
      sessions:[session], views:{work:scenario}, visit:noop, close:noop, move:noop, pin:noop}),
  }));
  const html = menu(deck.history);
  assert.equal(menu([...deck.history].reverse()),html);
  assert.match(html,/会话终端.*网页.*进度.*交付.*aria-expanded="false"[^>]*>管理标签/s);
  assert.doesNotMatch(html,/最近的标签|最近打开的标签|查看全部|返回最近|切换到|关闭标签|one.txt/);
});

test('management retains switching, pinning, closing and manual order, including same-name files', () => {
  const tabs = [workTab('work',{tab:'files',path:'a/n.txt'}), workTab('work',{tab:'activity'}),
    workTab('work',{tab:'files',path:'b/n.txt'}), workTab('work',{tab:'checks'}), workTab('work',{tab:'render'})];
  const deck = tabs.reduce((d,t) => visitTab(d,t), emptyDeck);
  const pinned = {...deck, tabs:deck.tabs.map((t,i) => i === 0 ? {...t,pinned:true} : t)};
  const markup = (compact:boolean) => render(h(WorkspaceTabs, {compact, owner:session.id, deck:pinned, active:tabs[3].id,
    sessions:[session], views:{work:scenario}, visit:noop, close:noop, move:noop, pin:noop}));
  const html = markup(true);
  assert.equal((html.match(/aria-label="切换到/g) ?? []).length,tabs.length + 1);
  assert.equal((html.match(/aria-label="关闭标签 /g) ?? []).length,tabs.length);
  assert.match(html,/a\/n.txt.*取消固定 n.txt.*切换到进度.*b\/n.txt.*aria-label="固定 n.txt".*切换到检查.*切换到预览/s);
  assert.equal((html.match(/draggable="true"/g) ?? []).length,tabs.length);
  assert.doesNotMatch(html,/最近的标签|查看全部|返回最近/);
  assert.match(markup(false),/添加标签页/);
});

test('a stale pointer cannot select the newest run and ambiguous metrics never merge', () => {
  const stale = render(h(WorkIssuePanel,{view:scenario, request:{id:'missing'}, onLocate:noop, onTrace:noop, onContinue:noop}));
  assert.match(stale,/这次检查不在最近记录中/);
  assert.doesNotMatch(stale,/本次项目测试通过|定位快照/);
  const a = projected(JSON.stringify({...geometry,metric:'width'}), false);
  const b = projected(JSON.stringify({...geometry,metric:'height',actual:'28px'}), true);
  assert.equal(retest(view([a,b]),a,b),undefined);
  const changedScreen = projected(JSON.stringify({...geometry,actual:'28px',viewport:{width:720,height:740}}), true);
  assert.equal(retest(view([earlier,changedScreen]),earlier,changedScreen),undefined);
  assert.equal(retest(view([earlier,later]),earlier,later),undefined);
  const long = {...first,after:'line\n'.repeat(2100)};
  assert.equal(checkedSnapshot(view([long,earlier]),earlier),undefined);
});
