import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, View } from '../src/pi/shared';
import type { WorkContentTab } from '../src/pi/renderer/WorkTools';
import { turnOutputs } from '../src/pi/renderer/work-turn-files';
import { workRoute } from '../src/pi/renderer/work-content';
import { workTab } from '../src/pi/renderer/workspace-tabs';

const style = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { WorkTools } = await import('../src/pi/renderer/WorkTools');
const { WorkFileList } = await import('../src/pi/renderer/WorkFileList');
const { changeExplanation } = await import('../src/pi/renderer/WorkbenchDiff');
const { compareSnapshot } = await import('../src/pi/renderer/workbench-diff-model');
style.deregister();

const noop = () => {};
const user = (id: string) => ({ role: 'user', id, text: id, at: 1 } as Message);
const write = (file: string, extra: Partial<Message> = {}) =>
  ({ role: 'tool', id: file, file, applied: true, text: 'ok', at: 2, ...extra } as Message);

test('outputs use the actual latest turn, exclude stale and unconfirmed writes and disambiguate paths', () => {
  const rows = [user('one'), write('past.md'), user('two'), write('previous.md', { priorWorkspace: true }),
    write('failure', { error: true }), write('pending', { running: true }), write('proposal', { applied: false }),
    write('one/a.md', {beforeHash: null}), write('two/a.md'), write('one/a.md', {id: 'later'})];
  assert.deepEqual([...turnOutputs(rows)], [['one/a.md', '已生成'], ['two/a.md','已修改']]);
  assert.deepEqual([...turnOutputs([...rows, user('no writes')])], []);
  assert.deepEqual([...turnOutputs([...rows, write('run1', {backgroundStart: 4}),
    write('run2', {backgroundStart: 5})]).keys()], ['run2']);
  const view = {session:{title:'项目会话', workspace:'/project'}, messages:rows} as View;
  const list = (project:boolean) => render(h(WorkFileList, {project, view, files:['other/'], dir:'', loading:false,
    onProject:noop, onDir:noop, onOpen:noop}));
  assert.match(list(false), /本轮产出 2.*one\/a.md.*two\/a.md/s);
  assert.doesNotMatch(list(false), /previous.md|past.md|other\//);
  assert.match(list(true), /项目文件.*other\//s);
  assert.doesNotMatch(list(true), /one\/a.md/);
});

test('tool labels stay in a fixed row, the second row only shows actual files and previews', () => {
  const tabs: WorkContentTab[] = (['side','browser','terminal','changes','files','files'] as const)
    .map((kind, i) => ({id: String(i), kind, title: i ? i + '.html' : 'side', selected:i === 5, onSelect:noop, onClose:noop}));
  const panel = (selected:'files'|'changes'|'terminal'|'side', items = tabs) => render(h(WorkTools, {
    active:true, children:null, items, controls:{selected,browse:noop,changes:noop,terminal:noop,side:noop,sidePending:false},
  }));
  for (const selected of ['files','changes','terminal','side'] as const)
    assert.deepEqual([...panel(selected, []).matchAll(/data-studio-tool="(\w+)"/g)].map(m=>m[1]), ['files','changes','terminal','side']);
  assert.match(panel('files'), /工作台工具.*已打开的文件.*1.html.*4.html.*5.html.*全部打开的文件/s);
  assert.doesNotMatch(panel('changes'), /已打开的文件|全部打开的文件/);
  const tab = workTab('owner', {tab:'changes'});
  assert.deepEqual(workRoute({tabs:[tab],history:[tab.id]}, 'owner', false), tab);
});

test('only a verified excerpt of a settled answer becomes editable text with the original source', async () => {
  const { sideDraft } = await import('../src/pi/renderer/SideExcerpt');
  const reply: Message = {id:'side-1', role:'assistant', at:1, text:'只带回**选中段落**。\n不得自动带回其他内容。'};
  const excerpt = { id:reply.id, text:'选中段落' };
  const draft = sideDraft([reply], '提问', excerpt);
  assert.match(draft!, /^来自侧边对话「提问」 .*\n选中段落$/);
  for (const message of [{...reply, running:true}, {...reply, error:true}, {...reply, priorWorkspace:true},
    {...reply, text:'changed'}, user('side-1')]) assert.equal(sideDraft([message], '提问', excerpt), undefined);
  assert.equal(sideDraft([], '提问', excerpt), undefined);
});

test('diff summaries use real source line numbers and never infer an effect from unrelated measurements', () => {
  assert.equal(changeExplanation(compareSnapshot({before:'a\nb\npadding: 2px;',after:'a\nb\npadding: 4px;'})),
    '第 3 行的 padding 从 2px 调整为 4px。');
  assert.equal(changeExplanation(compareSnapshot({before:'a\nb\nc\n',after:'a\n'})), '从修改前第 2 行起，移除 2 行。');
  assert.equal(changeExplanation(compareSnapshot({before:'same',after:'same'})), undefined);
  assert.equal(changeExplanation(compareSnapshot({after:'missing'})), undefined);
});

test('project command output only includes committed files, skips directories, stale workspaces, interrupted and retained candidates', () => {
  const run: Message = {id:'shell', role:'tool', tool:'run_shell', text:'ok', at:2, outcome:'ok',
    projectChange:{status:'integrated', beforeVersion:'old', integratedVersion:'new', totalChanges:3, changes:[
      {path:'report',before:null,after:'dir'},
      {path:'report/file.html',before:null,after:'abc',afterIdentity:'new-file'},
      {path:'../other.html',before:null,after:'def',afterIdentity:'other'},
    ]}};
  assert.deepEqual([...turnOutputs([user('q'),run])],[['report/file.html','已生成']]);
  for (const patch of [{priorWorkspace:true}, {running:true}, {outcome:'interrupted'},
    {projectChange:{...run.projectChange!,status:'retained' as const}}])
    assert.equal(turnOutputs([user('q'),{...run,...patch}]).size,0);
});
