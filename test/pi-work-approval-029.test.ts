import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Pending, View } from '../src/pi/shared';

const css = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { PendingRequests, Conversation, SessionStatus } = await import('../src/pi/renderer/Conversation');
const { WorkExecution, WorkExecutionResult } = await import('../src/pi/renderer/WorkExecution');
const { WorkLookupCard } = await import('../src/pi/renderer/WorkLookupCard');
const { executionTurns } = await import('../src/pi/renderer/execution-model');
css.deregister();

function workView(change: Partial<Pending>): View {
  const pending: Pending = {
    id: 'one', kind: 'approval', title: '调用 MCP add_comment', risk: 'external', tool: 'mcp_call',
    target: 'github/add_comment', detail: '{}', ...change,
  };
  const view: View = {
    session: { id: 'work', kind: 'chat', workspace: '/project', title: '会话', created: 1, updated: 1,
      model: 'fixture', permission: 'ask', pinned: false, archived: false, status: 'waiting' },
    messages: [], pending: [pending], delta: '', queue: [], tools: [],
  };
  return view;
}

function card(change: Partial<Pending>) {
  return renderToStaticMarkup(createElement(PendingRequests, {
    view: workView(change), act: async () => assert.fail('reading an approval must not dispatch it'),
  }));
}

test('a Work comment shows the actual destination, full body and a single-use decision only', () => {
  const body = '测试未通过。\n  排查中 “owner” <示例>。';
  const html = card({ detail: JSON.stringify({ to: 'BookClub / #128', body }, null, 2) });
  assert.match(html, /向 github · BookClub \/ #128 发表评论.*测试未通过。\n  排查中 “owner” &lt;示例&gt;。.*拒绝.*允许这一次/s);
  assert.equal(html.split('BookClub').length, 2);
  assert.equal(html.split('测试未通过').length, 2);
  assert.equal(html.match(/<button /g)?.length, 2);
  assert.doesNotMatch(html, /add_comment|调用 MCP|权限|其他授权|始终允许|仅本次生效|提交后可能|本轮选用|&quot;body/);
});

test('unknown, nested, empty and additional fields survive without a second raw copy', () => {
  const values = { owner: 'acme', repo: 'dev', issue_number: 128, body: '原文', cc: 'C', bcc: 'B',
    fee: 12, audience: ['group', 'team'], custom: { transfer: true }, silent: false, empty: '', unset: null };
  const html = card({ detail: JSON.stringify(values) });
  for (const term of ['acme/dev #128', '原文', '抄送', '密送', 'fee', '>12<', 'audience', 'group', 'team',
    'custom', 'transfer', 'true', 'silent', 'false', '（空）', 'null']) assert.ok(html.includes(term), term);
  assert.equal(html.split('原文').length, 2);
  const custom = card({ title: '调用 MCP dispatch', target: 'internal/dispatch',
    detail: JSON.stringify({ body: '外发文本', text: '另一个字段', amount: 0, files: ['a.zip'] }) });
  assert.match(custom, /internal\/dispatch.*body.*外发文本.*text.*另一个字段.*amount.*>0<.*文件.*a.zip/s);
  assert.doesNotMatch(custom, /GitHub|发表评论|始终允许/);
  const raw = card({ detail: '{"to":"first","to":"last","value":9007199254740993}' });
  assert.match(raw, /first.*last.*9007199254740993/s);
  assert.match(card({ detail: '不完整的输入{' }), /github\/add_comment.*不完整的输入/s);
});

test('a shell command keeps its whitespace and working directory, deletion keeps its warning', () => {
  const command = card({ title: '执行终端命令', tool: 'run_shell', risk: 'execute',
    target: '/project', detail: 'command  "a  b"\nnext' });
  assert.match(command, /执行终端命令.*\/project.*command  &quot;a  b&quot;\nnext.*拒绝.*批准本次/s);
  const remove = card({ title: '删除文件', tool: 'delete', risk: 'delete',
    target: '/project/only.txt', detail: '/project/only.txt' });
  assert.match(remove, /删除后可能无法恢复.*only.txt.*拒绝.*允许这一次/s);
  assert.equal(remove.split('only.txt').length, 2);
  assert.doesNotMatch(remove + command, /始终允许|其他授权/);
});

test('approval cards retain access to history and pause without repeating tool names in the collapsed progress', () => {
  const noop = () => assert.fail('rendering must not dispatch an action');
  for (const view of [
    workView({ callId: 'comment', title: '调用 MCP add_issue_comment', target: 'github/add_issue_comment' }),
    workView({ callId: 'proposal', tool: 'confirm_plan', title: '确认任务计划', risk: 'plan', target: '/project #internal' }),
  ]) {
    const request = view.pending[0];
    view.messages = [
      { id: 'q', at: 1, role: 'user', text: '执行' },
      { id: 'run', at: 2, role: 'tool', text: '', running: true, tool: request.tool, callId: request.callId },
    ];
    const conversation = renderToStaticMarkup(createElement(Conversation, {
      view, act: async () => noop(), onOpenFile: noop, onOpenUrl: noop, onQuote: noop,
    }));
    const heading = conversation.match(/<details class="pi-tool-trace-collapse"[^>]*><summary>(.*?)<\/summary>/s)?.[1];
    assert.ok(heading);
    assert.match(heading, /等待批准/);
    assert.doesNotMatch(heading, /调用扩展工具|确认任务计划|确认方案|add_issue_comment|#internal|已用|步/);
    assert.match(conversation, /class="pi-tool-trace-body".*data-message-id="run"/s);
    const dock = renderToStaticMarkup(createElement(WorkExecution, { view, pause: noop }));
    assert.match(dock, /aria-haspopup="dialog".*查看执行记录.*暂停任务/s);
    assert.doesNotMatch(dock, /等待批准|调用 MCP|add_issue_comment|确认任务计划/);
    assert.equal(renderToStaticMarkup(createElement(SessionStatus, { view })), '');
  }
  const view = workView({ kind: 'question', tool: 'ask_user', risk: undefined, title: '选择范围' });
  assert.match(renderToStaticMarkup(createElement(WorkExecution, { view, pause: noop })), /等待回复 · 选择范围/);
  assert.match(renderToStaticMarkup(createElement(SessionStatus, { view })), /等待你的回复/);
});


test('completed Work turns have one execution record link and no standing write or test commentary', () => {
  const view = workView({});
  view.pending = [];
  view.messages = [
    { id: 'ask', at: 1, role: 'user', text: '更新 README' },
    { id: 'edit', at: 2, role: 'tool', tool: 'edit', text: '写入完成', file: 'README.md', applied: true },
  ];
  const html = renderToStaticMarkup(createElement(WorkExecutionResult, { view, turn: executionTurns(view.messages).current }));
  assert.match(html, /<button type="button" aria-haspopup="dialog">执行记录<\/button>/);
  assert.equal((html.match(/<button /g) ?? []).length, 1);
  assert.doesNotMatch(html, /已记录|写入|本轮|测试|README/);
});

test('single-use test authorization displays the scoped target and the two available actions', () => {
  const html = renderToStaticMarkup(createElement(WorkLookupCard, {
    row: {
      owner: 'fixture', request: 'fixture', at: 1, text: '', summary: '',
      card: {
        state: 'permit', token: 'fixture', file: 'signup.html', viewport: [390, 844],
        target: { project: '活动网站', worktree: '合成项目一', subject: '手机报名页' },
      },
    },
    act: async () => assert.fail('rendering must not authorize a test'),
  }));
  assert.match(html, /核对.*测试.*活动网站.*合成项目一.*手机报名页.*signup\.html · 390 × 844 px/);
  assert.match(html, /取消<\/button>.*仅允许这一次<\/button>/);
  assert.equal((html.match(/<button /g) ?? []).length, 2);
  assert.doesNotMatch(html, /核对这项测试|fixture/);
});
