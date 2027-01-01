import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Message, Pending, Settings, View } from '../src/pi/shared';
import { sessionMetrics } from '../src/pi/session-metrics';
import { compareSnapshot } from '../src/pi/renderer/workbench-diff-model';
import { stoppedChat, stoppedCount } from '../src/pi/renderer/stopped-chat';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { Composer } = await import('../src/pi/renderer/Composer');
const { PendingRequests, Conversation } = await import('../src/pi/renderer/Conversation');
const { repeatedReplies } = await import('../src/pi/renderer/goal-stall');
const { changedLines } = await import('../src/pi/renderer/WriteApproval');
const { WorkUsage, timeText } = await import('../src/pi/renderer/WorkUsage');
styles.deregister();

const noop = () => {};
const act = async () => ({});
const settings: Settings = {
  profiles: [{ id: 'one', model: 'basic', baseUrl: '', active: true, locked: false }],
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
};
function chat(): View {
  return {
    session: {
      id: 'one', kind: 'chat', title: '示例', workspace: '/example',
      created: 1, updated: 1, model: 'basic', profileId: 'one',
      pinned: false, archived: false, status: 'idle', permission: 'ask',
    },
    messages: [], delta: '', pending: [], queue: [], tools: [],
  };
}
function composer(view: View) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  try {
    return renderToStaticMarkup(h(Composer, {
      view, settings, draft: '', attachments: [], act, compactWork: true, focusVersion: 0,
      onNewProject: noop, setDraft: noop, setAttachments: noop, onSettings: noop, onQuoteChange: noop,
      onSend: async () => {}, onRestoreDraft: async () => {},
    }));
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}
function conversation(view: View) {
  return renderToStaticMarkup(h(Conversation, { act, view, onQuote: noop, onOpenFile: noop, onOpenUrl: noop }));
}
const write: Pending = {
  kind: 'approval', risk: 'write', tool: 'edit', title: '写入 note.txt', target: '/example/note.txt',
  id: 'review', detail: '核对内容',
  before: 'same-line\nold\nkept\nfinal\n', after: 'same-line\nnew\nextra\nkept\nlast\n',
};

test('approval starts on the actual hunks, retaining old and new offsets across edits', () => {
  const diff = compareSnapshot(write);
  assert.ok('parts' in diff);
  assert.deepEqual(changedLines(diff).map(row => [row.number, row.added, row.text]), [
    [2, false, 'old'], [2, true, 'new'], [3, true, 'extra'], [4, false, 'final'], [5, true, 'last'],
  ]);
  const view = chat();
  view.pending = [write];
  const html = renderToStaticMarkup(h(PendingRequests, { view, act }));
  assert.match(html, /\+3.*−2.*<button[^>]*aria-label="查看完整差异"[^>]*aria-expanded="false"[^>]*><svg.*old.*new.*extra.*final.*last.*拒绝.*批准本次写入/s);
  assert.doesNotMatch(html, /完整内容与写入位置|仅本次生效|媒体查询/);
  assert.doesNotMatch(html, /same-line|kept|始终允许此工具|write-session/);
  assert.doesNotMatch(html, /其他授权|write-other/);
  view.session.kind = 'assistant';
  const personal = renderToStaticMarkup(h(PendingRequests, { view, act }));
  assert.match(personal, /当前版本覆盖后可能无法撤销。.*核对覆盖原文件/s);
  assert.doesNotMatch(personal, />确认覆盖原文件</);
  assert.doesNotMatch(personal, /其他授权|始终允许/);
});

test('oversized diffs fall back to the full snapshot and expose no extra scope for a takeover', () => {
  const view = chat();
  view.session.takeover = true;
  view.pending = [{ ...write, before: 'original', after: 'x'.repeat(401000) }];
  const html = renderToStaticMarkup(h(PendingRequests, { view, act }));
  assert.match(html, /文件较大.*\/example\/note.txt.*修改前.*修改后.*original/s);
  assert.doesNotMatch(html, /其他授权|始终允许/);
});

test('a high-risk write shows the real target and consequence with no session authorization', () => {
  const view = chat();
  view.pending = [{
    ...write, tool: 'write', before: '', after: 'replacement', target: '/example/locked-images',
    critical: true, consequence: '覆盖 36 个文件，无法恢复',
  }];
  const html = renderToStaticMarkup(h(PendingRequests, { view, act }));
  assert.match(html, /\/example\/locked-images.*覆盖 36 个文件，无法恢复.*replacement.*拒绝.*批准本次写入/s);
  assert.doesNotMatch(html, /始终允许|其他授权|仅本次生效/);
});

test('the stop notice follows actual draft recovery, even with a stale notice in history', () => {
  const view = chat();
  view.session.status = 'interrupted';
  view.session.error = '已停止，本次未执行的消息可以取回。';
  assert.equal(stoppedChat(view), true);
  assert.doesNotMatch(conversation(view), /消息可以取回/);
  const empty = composer(view);
  assert.match(empty, /已停止.*没有待发消息.*恢复执行/s);
  assert.doesNotMatch(empty, /取回到草稿|消息可以取回|已中断/);
  view.queue.push({ id: 'queued', mode: 'steer', status: 'uncertain', text: '保留这句原文', unconsumed: true, attachments: [] });
  const queued = composer(view);
  assert.match(queued, /1 条消息未发出.*保留这句原文.*取回到草稿/s);
  assert.equal(queued.match(/data-restore-draft=/g)?.length, 1);
  assert.doesNotMatch(queued, /恢复执行/);
  view.queue.push({ id: 'unknown', mode: 'followUp', status: 'uncertain', text: '需要核对', attachments: [] });
  assert.equal(stoppedCount(view.queue), '1 条消息未发出 · 1 条消息待核对');
  view.session.error = '操作缺少回执，请先核实实际文件。';
  assert.equal(stoppedChat(view), false);
  assert.match(conversation(view), /操作缺少回执/);
});

test('ordinary Work pending checks never claim the session is ready', () => {
  const view = chat();
  view.unresolved = [{ id: 'call', at: 14, target: 'edit' }];
  const html = composer(view);
  assert.match(html, /操作待核实/);
  assert.doesNotMatch(html, /就绪/);
});

test('stalled goals preserve distinct searchable reply identities and count continuations separately', () => {
  const view = chat();
  view.session.workMode = 'goal';
  view.session.goal = {
    objective: '比较方案', version: 'goal', status: 'paused', attempts: 2, unchanged: 3, updated: 2,
    checkpoint: { issues: [{ kind: 'obstacle', text: '无新增' }] },
  };
  const reply = (id: string): Message => ({ id, role: 'assistant', text: '暂无证据', finalAnswer: true, at: 2 });
  view.messages = [{ role: 'user', id: 'start', at: 1, text: '开始' }, reply('a'), reply('b'), reply('c')];
  assert.equal(repeatedReplies(view), 3);
  const html = conversation(view);
  assert.match(html, /data-message-id="a".*3 轮回复相同.*展开全部原文.*data-message-id="b".*data-message-id="c".*<\/details>/s);
  assert.match(composer(view), /自动暂停 · 无新增结果.*待处理 1 项.*更多.*清除目标.*执行 3 轮 · 续作 2 次.*确认继续.*编辑目标/s);
  view.messages[2].text = '不同的回复';
  assert.equal(repeatedReplies(view), 0);
  view.messages[2] = { ...reply('b'), role: 'tool' };
  assert.equal(repeatedReplies(view), 0);
  view.messages[2] = reply('b');
  view.session.goal.unchanged = 1;
  assert.equal(repeatedReplies(view), 0);
  assert.doesNotMatch(composer(view), /自动暂停 · 无新增结果/);
});

test('timing uses valid completed steps and top-level durations, and keeps token categories separate', () => {
  const sample = (message: object, i: number) => ({
    id: String(i), type: 'message', message,
    timestamp: new Date(100).toISOString(), parentId: null,
  } as SessionEntry);
  const usage = { input: 10, cacheRead: 20, cacheWrite: 3, output: 4 };
  const branch = [
    { role: 'user', timestamp: 10 },
    { role: 'assistant', usage, stopReason: 'toolUse', timestamp: 15, durationMs: 100, forestFirstOutputMs: 10 },
    { role: 'toolResult', durationMs: 50, nestedCalls: { calls: [{ durationMs: 10 }] } },
    { role: 'assistant', usage, stopReason: 'stop', timestamp: 177, durationMs: 300, forestFirstOutputMs: 20 },
    { role: 'user', timestamp: 500, forestTrace: { internal: true } },
    { role: 'assistant', stopReason: 'stop', durationMs: 75, forestFirstOutputMs: 30 },
  ].map(sample);
  const m = sessionMetrics(branch, branch);
  assert.equal(m.modelMs, 400);
  assert.equal(m.toolMs, 50);
  assert.equal(m.firstOutputAverageMs, 15);
  assert.equal(m.turnMs, 467);
  assert.deepEqual([m.uncachedTotal, m.cacheWriteTotal, m.cacheReadTotal, m.outputTotal, m.total], [20, 6, 40, 8, 74]);
  assert.equal(sessionMetrics(branch, [...branch, sample({ role: 'user', timestamp: 550 }, 7)]).turnMs, undefined);
  assert.equal(timeText(12_050), '12.1 秒');
  assert.equal(timeText(61_200), '1 分 1 秒');
  const v = { ...chat(), metrics: m };
  const html = renderToStaticMarkup(h(WorkUsage, { view: v }));
  assert.match(html, /本轮用时 467 毫秒.*1 轮 2 步.*tok\/s.*74 tok/s);
  assert.doesNotMatch(html, /缓存命中|上下文/);
  const zero = { ...v, contextUsage: { cache: { input: 33, read: 0, samples: 1, missing: 0 } } };
  // Cache is shown only by the context ring, not repeated in WorkUsage.
  assert.equal(renderToStaticMarkup(h(WorkUsage, { view: zero })), html);
  assert.equal(renderToStaticMarkup(h(WorkUsage, { view: chat() })), '');
});

test('Work progress stays in the input area, with a separate verified-write continuation after interruption', () => {
  const view = chat();
  view.session.status = 'running';
  view.messages.push(
    { role: 'user', id: 'user', at: 1, text: '改一处' },
    { role: 'tool', id: 'plan', at: 2, text: '', tool: 'update_plan', planSteps: [
      { id: 'a', status: 'completed', text: '读文件' },
      { id: 'b', status: 'in_progress', text: '调整间距' },
    ] },
    { role: 'tool', id: 'edit', at: 3, text: '', tool: 'edit', file: 'page.html', applied: true,
      hash: 'new', afterHash: 'new', outcome: 'ok' },
  );
  const running = composer(view);
  assert.match(running, /work-progress-dock.*调整间距.*2 \/ 2.*暂停任务.*消息输入框/s);
  view.session.status = 'interrupted';
  assert.match(composer(view), /恢复检查.*已记录写入.*page.html.*继续复核/s);
  view.unresolved = [{ id: 'effect', target: 'edit', at: 2 }];
  const uncertain = composer(view);
  assert.doesNotMatch(uncertain, /继续复核|恢复执行/);
  assert.match(uncertain, /操作待核实/);
});
