import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompactionInfo, Message, Session, View } from '../src/pi/shared';

// The browser loads Conversation's styles. The markup tests only need its components.
const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const [{ Conversation, PendingRequests }, { ConversationReferenceReview }] = await Promise.all([
  import('../src/pi/renderer/Conversation'), import('../src/pi/renderer/ConversationReferences'),
]).finally(() => styles.deregister());

const at = 1_700_000_000_000;
const request: Message = { id: 'request', role: 'user', at, text: '核对订单并交付 CSV' };
const delivery: Message = { id: 'delivery', role: 'assistant', at: at + 2, text: '本次已交付 CSV。' };
const automatic: CompactionInfo = { at: at + 1, reason: 'threshold', summary: '内部协调摘要' };
const session: Session = {
  id: 'personal', kind: 'assistant', workspace: '/workspace', title: '个人助理',
  created: at, updated: at, model: 'model', permission: 'ask', pinned: false, archived: false, status: 'idle',
};
const view = (patch: Partial<View> = {}): View => ({
  session, messages: [request, delivery], compaction: automatic,
  delta: '', queue: [], pending: [], tools: [], ...patch,
});
const act = async () => ({});

function render(model: View, personalMainChat = true) {
  return renderToStaticMarkup(createElement(Conversation, {
    act, view: model, personalMainChat, onQuote: () => {}, onOpenFile: () => {}, onOpenUrl: () => {},
  }));
}

test('Personal remains quiet while working, upon delivery, and after the next direct answer', () => {
  const followup: Message = { id: 'followup', role: 'user', at: at + 3, text: '核对了几笔？' };
  const answer: Message = { id: 'answer', role: 'assistant', at: at + 4, text: '已核对四笔订单。' };
  const running = render(view({
    session: { ...session, status: 'running', error: '连接暂时失败，正在重试 1/2' },
    hidePersonalActivity: true, messages: [request],
  }));
  assert.doesNotMatch(running, /pi-compaction-card|内部协调摘要|pi-thinking|正在重试/);

  const delivered = render(view({ hidePersonalActivity: true }));
  assert.doesNotMatch(delivered, /pi-compaction-card|上下文已自动压缩|展开摘要|内部协调摘要/);
  assert.equal(delivered.match(/本次已交付 CSV。/g)?.length, 1);

  // A later user turn clears hidePersonalActivity while the old summary remains in the view.
  const reopened = render(view({ messages: [request, delivery, followup, answer] }));
  assert.doesNotMatch(reopened, /pi-compaction-card|内部协调摘要/);
  assert.match(reopened, /已核对四笔订单。/);
});

test('Personal keeps manually requested compaction visible and hides passive compactions', () => {
  for (const reason of [undefined, 'threshold', 'overflow'] as const) {
    assert.doesNotMatch(render(view({ compaction: { ...automatic, reason } })), /pi-compaction-card/);
  }

  const html = render(view({ compaction: { ...automatic, reason: 'manual' }, hidePersonalActivity: true }));
  assert.match(html, /data-compaction-reason="manual"/);
  assert.match(html, /手动压缩/);
  assert.match(html, /展开摘要/);
  assert.match(html, /内部协调摘要/);
});

test('Work keeps its compaction records and expandable summaries', () => {
  const work: Session = { ...session, id: 'work', kind: 'chat' };
  for (const reason of [undefined, 'manual', 'threshold', 'overflow'] as const) {
    const html = render(view({ session: work, compaction: { ...automatic, reason } }), false);
    assert.match(html, /class="pi-compaction-card"/);
    assert.match(html, /展开摘要/);
    assert.match(html, /内部协调摘要/);
  }
});

test('Work distinguishes a read-only location for an uncertain execution from a confirmed candidate', () => {
  const work: Session = { ...session, id:'work', kind:'task', taskId:'task' };
  const receipt: Message = {
    id:'receipt', role:'tool', tool:'run_shell', callId:'call', text:'', at:at+1, command:'example',
    outcome:'conflict', error:true, projectChange:{
      status:'conflict', recoveryRecord:'c'.repeat(64), beforeVersion:'b'.repeat(64), totalChanges:1,
      changes:[{ path:'proposal.txt', before:null, after:'a'.repeat(64), patch:'proposal diff' }],
    },
  };
  const content = (message: Message) => render(view({ session:work, messages:[request,message,delivery] }), false);
  const confirmed = content(receipt);
  assert.match(confirmed, /定位保留候选/);
  const uncertain = content({ ...receipt, outcome:'unknown' });
  assert.match(uncertain, /定位待核对记录 · proposal\.txt/);
  assert.doesNotMatch(uncertain, /定位保留候选/);
});

test('quiet rendering still gives access to quota recovery, terminal errors and pending decisions', () => {
  const quiet = view({ hidePersonalActivity: true, messages: [] });
  for (const [state, action] of [['waiting', '提前尝试'], ['confirm', '确认继续'], ['blocked', '立即继续']] as const) {
    const html = render({ ...quiet, session: {
      ...session, status: 'interrupted', quota: { state, resetAt: at, queuedAt: at, reason: '模型额度受限' },
    } });
    assert.match(html, /aria-label="模型额度状态"/);
    assert.ok(html.includes(action));
    assert.doesNotMatch(html, /pi-compaction-card/);
  }

  const failed = render({ ...quiet, session: { ...session, status: 'failed', error: '上下文超出上限，请精简后重试。' } });
  assert.match(failed, /pi-conversation-error/);
  assert.match(failed, /上下文超出上限，请精简后重试。/);

  const waiting: View = { ...quiet, pending: [{
    id: 'decision', kind: 'question', title: '确认项目范围', detail: '请确认本次交付范围。',
  }] };
  const prompt = renderToStaticMarkup(createElement(PendingRequests, { view: waiting, act }));
  assert.match(prompt, /aria-expanded="true".*确认项目范围.*请确认本次交付范围。.*>回复<\/button>/s);
});

test('Personal has no review dialog, Work keeps original review and navigation', () => {
  const source = { id: 'historical', version: 'v1', title: '四月订单', project: '业务资料', updated: at };
  const none = () => assert.fail('Viewing the review must not navigate, remove or submit');
  const options = {
    id: 'personal', rows: [{ tag: '@〔四月订单〕', start: 0, end: 7, selected: { source, origin: 'link' as const } }],
    valid: () => true, back: none, open: none, remove: none,
  };
  const personal = renderToStaticMarkup(createElement(ConversationReferenceReview, { ...options, personal: true }));
  assert.equal(personal, '');
  const revoked = renderToStaticMarkup(createElement(ConversationReferenceReview, {
    ...options, personal: true, valid: () => false,
  }));
  assert.equal(revoked, '');
  const work = renderToStaticMarkup(createElement(ConversationReferenceReview, { ...options, personal: false }));
  assert.match(work, /核对原文.*打开原会话/);
});
