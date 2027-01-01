import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { desktopPrefs } from '../src/pi/preferences';
import { displayMessage } from '../src/pi/engine-history';
import type { Message, Session, View } from '../src/pi/shared';
import type { WorkContentTab } from '../src/pi/renderer/WorkTools';
import { checkAfterEdit, checkedSnapshot, checkEvidence, pendingCheck, retest, workChecks } from '../src/pi/renderer/work-issue-model';
import { ordinaryWorkDisplay, workProject } from '../src/pi/renderer/work-preview-model';
import { emptyDeck, visitTab, workTab } from '../src/pi/renderer/workspace-tabs';

const style = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { WorkIssuePanel } = await import('../src/pi/renderer/WorkIssuePanel');
const { WorkActivity, activityPairs } = await import('../src/pi/renderer/WorkActivity');
const { ReviewPause } = await import('../src/pi/renderer/WorkCheckParts');
const { WorkTools, watchWorkTabs, revealWorkTab } = await import('../src/pi/renderer/WorkTools');
const { Workbench } = await import('../src/pi/renderer/Workbench');
const { WorkspaceTabs } = await import('../src/pi/renderer/WorkspaceTabs');
const { WorkMenu } = await import('../src/pi/renderer/WorkMenu');
const { TrajectoryPanel } = await import('../src/pi/renderer/TrajectoryPanel');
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
  assert.match(html, /项目测试未通过.*ui\/cards.html:17.*查看检查记录.*8 px.*28 px.*待核实.*已核实，解除暂停/s);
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
  assert.match(issue, /历史检查.*定位快照 · 第 17 行.*当时项目测试未通过.*<button class="wr-retest".*复验通过 · 实测 28 px.*<\/button>/s);
  assert.match(issue, /退出码 1.*FAIL ui\/cards.html:17\nExpected: 28px\nReceived: 8px.*视口.*320 × 740.*查看原文.*复制原文/s);
  assert.doesNotMatch(issue, /起草修复要求|开始定位|录音/);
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

test('ordinary forks keep file receipts without showing per-turn diffs, never extending voice eligibility', () => {
  const v = view(scenario.messages, {parentId:'source'});
  assert.ok(ordinaryWorkDisplay(v.session));
  assert.equal(workProject(v.session), false);
  assert.deepEqual(workChecks(v), []);
  assert.deepEqual(workChecks(v,true),[later, earlier]);
  for (const patch of [{isChild:true}, {taskId:'task'}, {privateAssignmentHistory:true}, {managed:true}, {detachedAssignment:true}] as const) {
    assert.ok(!ordinaryWorkDisplay({...v.session, ...patch}));
  }
  const html = render(h(Conversation,{view:v, act:async()=>({}), onQuote:noop, onOpenFile:noop, onOpenUrl:noop,
    workReview:{ checks:noop }}));
  assert.doesNotMatch(html, /data-work-change|pi-turn-file-summary|pi-trace-file-delta|work-snippet|查看完整变更|查看代码差异/);
  assert.equal((html.match(/class="pi-file-card[ "]/g) ?? []).length, 2);
  assert.match(html, /pi-tool-trace-collapse/);
});

test('local desk projections omit host-only quotes and model visual actions', () => {
  const id = 'desk-' + 'b'.repeat(64);
  const local = [
    { ...prompt, id: id + '-user', text: '本地问题' },
    { id, role: 'assistant' as const, at: 2, text: '本地回复的内容。'.repeat(80) },
  ];
  const real = { ...local[1], id: 'answer', text: '真实回复的内容。'.repeat(80) };
  const html = render(h(Conversation, { view: view([...local, { ...prompt, id: 'question' }, real]),
    act: async () => ({}), onQuote: noop, onOpenFile: noop, onOpenUrl: noop,
    answerVisualScope: { surface: 'work', conversationId: session.id } }));
  for (const row of local) {
    const article = html.match(new RegExp('<article[^>]*data-message-id="' + row.id + '"[^>]*>[\\s\\S]*?</article>'))?.[0];
    assert.ok(article, row.id);
    assert.doesNotMatch(article, /aria-label="引用"|引用消息或选中的文本|answer-visual/);
    assert.match(article, /aria-label="复制"/);
  }
  assert.match(html, /data-message-id="answer"[\s\S]*aria-label="引用"/);
});

test('check attribution retains the old turn test when another question arrives', () => {
  const v = view([...scenario.messages, {...prompt,id:'third'}]);
  assert.equal(checkAfterEdit(v,first),earlier);
  assert.equal(checkAfterEdit(v,second),later);
  assert.equal(checkAfterEdit(view([second,prompt,later]),second),undefined);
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
  assert.match(html,/ui\/cards.html.*定位会话<\/button><button[^>]+>查看文件 ↗/s);
  const snap = checkedSnapshot(scenario, earlier)!;
  const file = render(h(Workbench, {view:scenario, memory:{}, tree, prefs:desktopPrefs(),
    selection:{tab:'files',...snap}, navigate:noop}));
  assert.match(file, /data-n="17">button \{ margin: 8px \}/);
  assert.doesNotMatch(file, /margin: 28px/);
});

test('Work shows only supplied content in caller order, with no tools or manager menu', () => {
  const items = [
    {id:'fileA', kind:'files', title:'a/data.csv', selected:false, onSelect:noop, onClose:noop},
    {id:'web', kind:'browser', selected:false, onSelect:noop},
    {id:'tab2', kind:'terminal', selected:false, onSelect:noop, onClose:noop},
    {id:'git', kind:'repository', selected:false, onSelect:noop},
    {id:'thread', kind:'side', title:'独立讨论', selected:false, onSelect:noop, onClose:noop},
    {id:'fileB', kind:'files', title:'b/data.csv', selected:true, onSelect:noop, onClose:noop},
  ] satisfies WorkContentTab[];
  const draw = (active:boolean, tabs: typeof items) =>
    render(h(WorkTools, {active, items:tabs, children:h('span', null, '原标签区域')}));
  const html = draw(true,items);
  assert.deepEqual([...html.matchAll(/data-work-tab="([^"]+)"/g)].map(m=>m[1]),items.map(t=>t.id));
  assert.deepEqual([...html.matchAll(/data-work-tool="([^"]+)"/g)].map(m=>m[1]),items.map(t=>t.kind));
  assert.match(html,/文件 · a\/data.csv.*网页.*终端.*Git.*侧边对话 · 独立讨论.*文件 · b\/data.csv/s);
  assert.equal((html.match(/data-tab-close/g) ?? []).length,4);
  assert.equal((html.match(/aria-pressed="true"/g) ?? []).length,1);
  assert.doesNotMatch(html,/更多|管理标签|查看全部|最近的标签|预览|检查|进度|交付|原标签区域|关闭标签 网页/);
  assert.equal(draw(true,[]),'');
  assert.equal(draw(false,items),'<span>原标签区域</span>');
  assert.equal(draw(false,[]),'<span>原标签区域</span>');
  const one = draw(true,[items[2]]);
  assert.match(one,/终端/);
  assert.doesNotMatch(one,/网页|文件|变更|侧边对话/);
});

test('long or repeated titles retain distinct identities and safe full names', () => {
  const title = '资料'.repeat(100) + '<x>';
  const html = render(h(WorkTools, {active:true,children:null, items:['a','b'].map<WorkContentTab>(id=>({
    id, kind:'side', title, selected:id==='b', onSelect:noop, onClose:noop,
  }))}));
  assert.equal((html.match(/class="work-tab-title"/g) ?? []).length,2);
  assert.equal((html.match(/aria-label="关闭标签 侧边对话 · /g) ?? []).length,2);
  assert.match(html,/data-work-tab="a".*data-work-tab="b" data-current="true"/s);
  assert.ok(html.includes('title="侧边对话 · ' + '资料'.repeat(100) + '&lt;x&gt;"'));
  assert.doesNotMatch(html,/<x>/);
});

test('only vertical wheel motion is mapped, respecting zoom, native horizontal gestures and boundaries', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis,'ResizeObserver');
  const tab = {offsetLeft: 260,offsetWidth:100};
  const strip = Object.assign(new EventTarget(),{
    clientWidth:200,scrollWidth:500,scrollLeft:0,querySelector:()=>tab,
  });
  let resize = noop, disconnected = false;
  class Observer {
    constructor(notify: () => void) { resize = notify; }
    observe(target:unknown) { assert.equal(target,strip); }
    disconnect() { disconnected=true; }
  }
  Object.defineProperty(globalThis,'ResizeObserver',{configurable:true,value:Observer});
  const wheel=(deltaY:number,more={})=>{
    const e = Object.assign(new Event('wheel',{cancelable:true}), {deltaY,deltaX:0,deltaMode:0,...more});
    strip.dispatchEvent(e);
    return [e.defaultPrevented,strip.scrollLeft];
  };
  try {
    const cleanup = watchWorkTabs(strip as unknown as HTMLElement);
    assert.equal(strip.scrollLeft,164);
    assert.deepEqual(wheel(4),[true,168]);
    assert.deepEqual(wheel(-2,{deltaMode:1}),[true,136]);
    assert.deepEqual(wheel(15,{deltaX:2}),[false,136]);
    assert.deepEqual(wheel(0,{deltaX:18}),[false,136]);
    assert.deepEqual(wheel(18,{ctrlKey:true}),[false,136]);
    assert.deepEqual(wheel(18,{metaKey:true}),[false,136]);
    assert.deepEqual(wheel(1,{deltaMode:2}),[true,300]);
    assert.deepEqual(wheel(1),[false,300]);
    assert.deepEqual(wheel(-400),[true,0]);
    assert.deepEqual(wheel(-1),[false,0]);
    strip.clientWidth=150;
    resize();
    assert.equal(strip.scrollLeft,214);
    tab.offsetLeft=8;
    resize();
    assert.equal(strip.scrollLeft,4);
    strip.scrollWidth=strip.clientWidth;
    strip.scrollLeft=0;
    assert.deepEqual(wheel(27),[false,0]);
    cleanup();
    assert.ok(disconnected);
    strip.scrollWidth=500;
    assert.deepEqual(wheel(32),[false,0]);
  } finally {
    if(saved) Object.defineProperty(globalThis,'ResizeObserver',saved);
    else Reflect.deleteProperty(globalThis,'ResizeObserver');
  }
});

test('revealing a tab moves just this strip, leaving visible items and hidden strips alone',()=>{
  const one={clientWidth:200,scrollWidth:450,scrollLeft:100};
  const other={...one};
  const reveal=(left:number)=>revealWorkTab(one as HTMLElement, {offsetLeft:left,offsetWidth:100} as HTMLElement);
  reveal(120);
  assert.equal(one.scrollLeft,100);
  reveal(348);
  assert.equal(one.scrollLeft,250);
  reveal(0);
  assert.equal(one.scrollLeft,0);
  one.clientWidth=0;
  reveal(320);
  assert.equal(one.scrollLeft,0);
  assert.equal(other.scrollLeft,100);
});

test('the fallback tab strip retains switching, pinning, closing and manual order, including same-name files', () => {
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
  assert.match(stale,/找不到这次检查.*查看最新检查/);
  assert.doesNotMatch(stale,/测试通过|本版通过|定位快照/);
  const a = projected(JSON.stringify({...geometry,metric:'width'}), false);
  const b = projected(JSON.stringify({...geometry,metric:'height',actual:'28px'}), true);
  assert.equal(retest(view([a,b]),a,b),undefined);
  const changedScreen = projected(JSON.stringify({...geometry,actual:'28px',viewport:{width:720,height:740}}), true);
  assert.equal(retest(view([earlier,changedScreen]),earlier,changedScreen),undefined);
  assert.equal(retest(view([earlier,later]),earlier,later),undefined);
  const long = {...first,after:'line\n'.repeat(2100)};
  assert.equal(checkedSnapshot(view([long,earlier]),earlier),undefined);
});

test('same viewport repair compares only two measured readings, with raw receipts and the failed region retained', () => {
  const measured = projected(JSON.stringify({ file: page, line: 17, viewport: geometry.viewport,
    expected: '28px', actual: '28px' }), true);
  const current = view([prompt, first, earlier, follow, second, measured]);
  const panel = (id: string) => render(h(WorkIssuePanel, { view: current, request: { id },
    onLocate: noop, onContinue: noop, onTrace: noop }));
  const html = panel(measured.id);
  assert.match(html, /同宽实测对照.*320 × 740.*修改前.*8 px.*修改后.*28 px.*复验通过.*原始记录/s);
  const failed = panel(earlier.id);
  assert.match(failed, /视口 320 × 740.*距底边 8 px/s);
  assert.doesNotMatch(failed, /建议先.*复验/s);
  const absent = render(h(WorkIssuePanel, { view: scenario, request: { id: later.id },
    onLocate: noop, onContinue: noop, onTrace: noop }));
  assert.doesNotMatch(absent, /同宽实测对照/);
});
