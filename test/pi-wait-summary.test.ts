import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Message, Session } from '../src/pi/shared';
import type { WaitStatus } from '../src/pi/wait-view';
import type { WaitView } from '../src/pi/renderer/work-wait';
import { WaitResults } from '../src/pi/renderer/WaitResults';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { Conversation } = await import('../src/pi/renderer/Conversation').finally(() => styles.deregister());

const user: Message = { id: 'u', role: 'user', entryId: 'u-entry', text: '核对原件', at: 1 };
const spawn: Message = { id: 's', role: 'tool', tool: 'spawn_agent', entryId: 's-entry', at: 2, text: '{}' };
const cancelled: Message = {
  id: 'w',
  role: 'tool',
  tool: 'wait_agent',
  entryId: 'w-entry',
  callId: 'wait',
  at: 3,
  text: '操作已取消',
  error: true,
};
const reply: Message = {
  id: 'r',
  role: 'assistant',
  entryId: 'r-entry',
  at: 5,
  backgroundStart: 5,
  finalAnswer: true,
  error: false,
  text: '核对完成',
};
const recovered = { cancelledEntry: 'w-entry', replyEntry: 'r-entry' };
const wait: WaitStatus = {
  id: 'wait-key',
  policy: 'single',
  state: 'received',
  authorized: true,
  recovered,
  targets: [
    { child: 'original-child', request: 'original-request', title: '原件', state: 'received', readable: true },
  ],
};
const original = [user, spawn, cancelled, reply];
function render(messages = original, waits: WaitStatus[] = [wait], sessions: Session[] = []) {
  const view: WaitView = {
    session: {
      id: 'parent',
      kind: 'chat',
      title: '工作',
      workspace: '/synthetic',
      permission: 'ask',
      created: 1,
      updated: 5,
      status: 'idle',
      model: 'fixture',
      archived: false,
      pinned: false,
    },
    messages,
    waitStatus: waits,
    delta: '',
    tools: [],
    queue: [],
    pending: [],
  };
  const before = structuredClone(view);
  const markup = renderToStaticMarkup(
    createElement(Conversation, {
      view,
      sessions,
      onSelectSession: sessions.length ? () => {} : undefined,
      onQuote: () => {},
      onOpenFile: () => {},
      onOpenUrl: () => {},
      act: async () => ({}),
    }),
  );
  assert.deepEqual(view, before);
  const headers = [...markup.matchAll(/class="pi-tool-trace-collapse"[^>]*><summary>([\s\S]*?)<\/summary>/g)].map(
    (m) => m[1],
  );
  assert.ok(headers.length);
  return { headers, markup, body: markup.slice(markup.indexOf('<div class="pi-tool-trace-body">')) };
}
test('Work summary · show a recovered wait only on the exact original entry and a verified internal terminal answer', () => {
  const plain = render(original, []);
  const fixed = render();
  assert.match(plain.headers[0], /1 项失败/);
  assert.match(fixed.headers[0], /等待中断后已汇总/);
  assert.match(fixed.headers[0], /派发子任务 1 次/);
  assert.match(fixed.headers[0], /2 步/);
  assert.doesNotMatch(fixed.headers[0], /项失败|收集子任务结果失败|w-entry|r-entry|wait-key/);
  assert.equal(fixed.body, plain.body);
  assert.match(fixed.body, /收集子任务结果失败 1 次/);
  assert.match(fixed.body, /仅看失败 · 1/);
  // The tool body mounts only after its own disclosure is opened in the browser.
  assert.match(fixed.body, /class="pi-tool-state">失败/);
});
test('Work summary · no binding, receipt only, ambiguous ids, mismatched calls, ordinary or partial replies stay unchanged', () => {
  const originalTitle = render(original, []).headers[0];
  const variants: Partial<WaitStatus>[] = [
    { recovered: undefined },
    { summaryIncomplete: true },
    { authorized: false },
    { policy: 'spawn' },
    { state: 'ready' },
    { state: 'summarizing' },
    { state: 'cancelled' },
    { state: 'invalid' },
    { state: 'held' },
    { state: 'timeout' },
    { state: 'pending' },
    { recovered: { ...recovered, replyEntry: 'r' } },
    { recovered: { ...recovered, cancelledEntry: 'w' } },
  ];
  for (const patch of variants) assert.equal(render(original, [{ ...wait, ...patch }]).headers[0], originalTitle);
  assert.equal(render(original, [wait, { ...wait, id: 'another' }]).headers[0], originalTitle);
  for (const patch of [
    { error: true },
    { backgroundStart: undefined },
    { finalAnswer: undefined },
    { text: '  ' },
    { running: true },
    { emptyFailure: true },
    { lengthTruncated: true },
    { entryId: undefined },
    { priorWorkspace: true },
  ] satisfies Partial<Message>[])
    assert.equal(render([user, spawn, cancelled, { ...reply, ...patch }]).headers[0], originalTitle);
  for (const messages of [
    [user, spawn, cancelled],
    [user, reply, cancelled],
    [user, spawn, cancelled, { ...user, id: 'changed' }, reply],
    [user, spawn, cancelled, reply, { ...reply, id: 'duplicate' }],
    [user, spawn, cancelled, { ...cancelled, id: 'clone' }, reply],
    [user, spawn, { ...cancelled, tool: 'read' }, reply],
    [user, spawn, { ...cancelled, text: '读取失败' }, reply],
  ])
    assert.deepEqual(render(messages).headers, render(messages, []).headers);
});
test('Work summary · receipt without a final answer stays readable, never offers a new attempt', () => {
  const renderStatus = (patch: Partial<WaitStatus>) =>
    renderToStaticMarkup(
      createElement(WaitResults, {
        view: {
          session: {
            id: 'parent',
            kind: 'chat',
            title: '工作',
            workspace: '/synthetic',
            permission: 'ask',
            created: 1,
            updated: 5,
            status: 'idle',
            model: 'fixture',
            archived: false,
            pinned: false,
          },
          messages: [user, spawn, cancelled],
          delta: '',
          tools: [],
          queue: [],
          pending: [],
          waitStatus: [{ ...wait, recovered: undefined, summaryIncomplete: true, ...patch }],
        },
      }),
    );
  const unfinished = renderStatus({});
  assert.match(unfinished, /已收件，汇总未完成/);
  assert.match(unfinished, /aria-label="查看原结果"/);
  assert.doesNotMatch(unfinished, /role="alert"|重新执行|等待中断后已汇总|重开后只读汇总/);
  assert.doesNotMatch(renderStatus({ state: 'waiting' }), /已收件，汇总未完成/);
  assert.doesNotMatch(renderStatus({ summaryIncomplete: undefined }), /已收件，汇总未完成/);
  const inaccessible = renderStatus({ targets: [{ ...wait.targets[0], readable: false }] });
  assert.match(inaccessible, /已收件，汇总未完成/);
  assert.doesNotMatch(inaccessible, /查看原结果/);
});
test('Work summary · batch recovery preserves unrelated failures and an earlier wait with the same call id', () => {
  const other = { ...cancelled, id: 'other', entryId: 'other-entry' };
  const read = {
    ...cancelled,
    id: 'read',
    entryId: 'read-entry',
    tool: 'read',
    callId: 'read',
    text: '找不到文件',
  };
  const history = [
    user,
    other,
    { ...user, id: 'new', entryId: 'new-entry' },
    spawn,
    read,
    { ...cancelled, tool: 'list_agents' },
    reply,
  ];
  const plain = render(history, []);
  for (const policy of ['all', 'any'] as const) {
    const current = render(history, [{ ...wait, policy }]);
    assert.equal(current.headers[0], plain.headers[0]);
    assert.match(current.headers[1], /等待中断后已汇总/);
    assert.match(current.headers[1], /1 项失败/);
    assert.match(current.headers[1], /读取文件失败 1 次/);
    assert.doesNotMatch(current.headers[1], /查看子任务失败/);
    assert.match(current.body, /仅看失败 · 2/);
  }
});

function groupSummary(status: Session['status'], patch: Partial<WaitStatus> = {}, unrelated = false) {
  const children = ['winner', 'peer', ...(unrelated ? ['unrelated'] : [])];
  const sessions = children.map((id): Session => ({
    id, parentId: 'parent', kind: 'chat', title: id, workspace: '/synthetic', permission: 'ask',
    created: 1, updated: 5, status: id === 'winner' ? 'idle' : id === 'peer' ? status : 'waiting',
    model: 'fixture', archived: false, pinned: false,
  }));
  const spawns = children.map(id => ({
    ...spawn, id, entryId: 'spawn-' + id, text: JSON.stringify({ id, status: 'starting' }),
  }));
  return render([user, ...spawns, { ...cancelled, tool: 'list_agents' }, reply], [{
    ...wait, policy: 'any', targets: [
      { child: 'winner', request: 'one', title: 'winner', state: 'received', readable: true },
      { child: 'peer', request: 'two', title: 'peer', state: 'interrupted', readable: false },
    ], ...patch,
  }], sessions).markup;
}

test('C03 a verified ANY summary has no actionable prompt for the disconnected sibling', () => {
  const html = groupSummary('interrupted');
  assert.doesNotMatch(html, /需处理/);
  assert.match(html, /无需继续 1/);
  assert.match(html, /已中断/);
  assert.match(html, /已结束 1/);
  assert.match(html, /打开子任务 peer/);
  assert.match(html, /等待中断后已汇总/);
});

test('C03 keep other pending or failed work visible, including missing or incomplete summaries', () => {
  for (const status of ['failed', 'waiting'] as const)
    assert.match(groupSummary(status), /打开需处理的子任务：peer/);
  for (const patch of [
    { policy: 'all' as const }, { recovered: undefined }, { summaryIncomplete: true as const },
    { recovered: { ...recovered, replyEntry: 'other-turn' } }, { authorized: false },
    { state: 'ready' as const }, { targets: [] },
  ]) {
    const html = groupSummary('interrupted', patch);
    assert.match(html, /打开需处理的子任务：peer/);
    assert.doesNotMatch(html, /无需继续/);
  }
  const other = groupSummary('interrupted', {}, true);
  assert.match(other, /需处理 1/);
  assert.match(other, /无需继续 1/);
  assert.match(other, /打开需处理的子任务：unrelated/);
});
