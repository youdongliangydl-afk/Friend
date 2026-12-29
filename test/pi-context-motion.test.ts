import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { contextUsage, type ContextStamp } from '../src/pi/context-usage';
import { latestCompaction } from '../src/pi/engine-history';
import { contextReadings } from '../src/pi/renderer/ContextDetails';
import { CompressionTracker, contextMotion, type ContextMotionView } from '../src/pi/renderer/context-motion';
import type { Session, View } from '../src/pi/shared';

const session: Session = {
  id: 'one', kind: 'chat', title: 'test', workspace: '', created: 1, updated: 1, model: 'fixture',
  profileId: 'main', permission: 'ask', pinned: false, archived: false, status: 'idle',
};

test('only current main-model activity drives the comet, including buffered Personal replies', () => {
  for (const kind of ['assistant', 'chat'] as const) {
    const live: View = {
      session: { ...session, kind, status: 'running' }, modelActive: true,
      messages: [], pending: [], queue: [], tools: [], delta: '',
      ...(kind === 'assistant' && { hidePersonalActivity: true }),
    };
    assert.equal(contextMotion(live).working, true);
    live.delta = 'answer';
    assert.equal(contextMotion(live).working, true);
    for (const status of ['starting', 'waiting', 'interrupted', 'failed', 'idle'] as const)
      assert.equal(contextMotion({ ...live, session: { ...live.session, status } }).working, false);
    const pending: View['pending'] = [{ kind: 'approval', id: 'p', title: '', detail: '' }];
    assert.equal(contextMotion({ ...live, pending, modelActive: false }).working, false);
    assert.equal(contextMotion({ ...live, pending }).working, kind === 'assistant',
      'Personal also projects approvals owned by other runners while its own model is streaming');
    // Even stale text, tool events, an active advisor or a queued follow-up cannot start it.
    live.modelActive = undefined;
    live.queue.push({ id: 'q', text: 'more', mode: 'followUp', status: 'queued', attachments: [] });
    live.messages.push({ id: 't', role: 'tool', tool: 'read', text: '', running: true, at: 1 });
    live.reviews = { a: [{ status: 'running', text: '', model: 'advisor', mode: 'timer', at: 1 }] };
    assert.equal(contextMotion(live).working, false);
    assert.equal(contextMotion({ ...live, modelActive: false }).working, false);
  }
  assert.equal(contextMotion({ modelActive: true }).working, false);
});

function observe(tracker: CompressionTracker, view: ContextMotionView) {
  return tracker.update(contextMotion(view), contextReadings(view.contextUsage).fraction);
}

const binding = { model: session.model, service: 'local-fixture', limit: 10000 };
function reply(tokens: number, id: string, parentId: string | null): SessionEntry {
  const message: AssistantMessage & { forestContext: ContextStamp } = {
    role: 'assistant', model: binding.model, provider: 'fixture', api: 'openai-completions',
    timestamp: 1, stopReason: 'stop', content: [],
    forestContext: { service: binding.service, limit: binding.limit, complete: true, cacheReported: true },
    usage: {
      input: tokens - 200, output: 100, cacheRead: 100, cacheWrite: 0, totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  return { id, parentId, type: 'message', timestamp: new Date(1).toISOString(), message };
}

test('branch projection 82% → unknown → 18% pulses once only for a new compaction, never a context edit', () => {
  for (const type of ['compaction', 'context_edit'] as const) {
    const tracker = new CompressionTracker();
    const branch: SessionEntry[] = [reply(8200, 'a', null)];
    const view = () => ({ session, contextUsage: contextUsage(branch, binding), compaction: latestCompaction(branch) });
    assert.equal(contextReadings(view().contextUsage).context, '82%');
    assert.equal(observe(tracker, view()), undefined);
    const entry = { id: 'b', parentId: 'a', timestamp: new Date(2).toISOString() };
    branch.push(type === 'compaction'
      ? { ...entry, type, tokensBefore: 8200, firstKeptEntryId: 'a', summary: 'summary' }
      : { ...entry, type, targetId: 'a', replacement: null });
    assert.equal(view().contextUsage?.window, undefined);
    assert.equal(contextReadings(view().contextUsage).context, '未知');
    assert.equal(contextReadings(view().contextUsage).fraction, undefined);
    assert.equal(view().contextUsage?.cache?.read, 100);
    assert.equal(observe(tracker, view()), undefined);
    if (type === 'compaction') branch.push({
      type: 'custom', id: 'c', parentId: 'b', timestamp: new Date(3).toISOString(),
      customType: 'forest-compaction', data: { compactionId: 'b', reason: 'threshold' },
    });
    assert.equal(observe(tracker, view()), undefined);
    branch.push(reply(1800, 'd', branch.at(-1)!.id));
    assert.equal(contextReadings(view().contextUsage).context, '18%');
    assert.equal(observe(tracker, view()), type === 'compaction' ? 0.82 : undefined);
    assert.equal(observe(tracker, view()), undefined);
    branch.push(reply(1200, 'e', 'd'));
    assert.equal(observe(tracker, view()), undefined);
    assert.equal(observe(new CompressionTracker(), view()), undefined, 'history on restart');
  }
});

function reading(tokens?: number, at?: number, change?: Partial<Session>, limit = binding.limit): ContextMotionView {
  return {
    session: { ...session, ...change },
    contextUsage: tokens === undefined ? undefined : { window: { tokens, limit } },
    compaction: at === undefined ? undefined : { at, summary: 'summary', reason: 'manual' },
  };
}

test('a newer summary and a smaller reading can arrive together, including a true zero', () => {
  const tracker = new CompressionTracker();
  assert.equal(observe(tracker, reading(10000, 1)), undefined);
  assert.equal(observe(tracker, reading(8200, 2)), 1);
  const fallback = reading(1800);
  fallback.context = { tokens: null, contextWindow: binding.limit, percent: null,
    compaction: { at: 3, reason: 'overflow', summary: 'auto' } };
  assert.equal(observe(tracker, fallback), 0.82);
  assert.equal(observe(tracker, reading(0, 4)), 0.18);
  assert.equal(observe(tracker, reading(0, 4)), undefined);
});

test('flat, growing, missing, same-time or older records cannot turn later ordinary decreases into compression', () => {
  for (const tokens of [8200, 9200]) {
    const tracker = new CompressionTracker();
    for (const snapshot of [
      reading(8200), reading(tokens, 10), reading(7000, 10), reading(undefined, 10), reading(6000, 10),
      reading(5500, 9), reading(5000, 10), reading(4500), reading(4000, 10),
      reading(3500, Number.NaN), reading(3000, 0), reading(2500, -1), reading(2000, Infinity),
    ]) assert.equal(observe(tracker, snapshot), undefined);
  }
});

test('changing a session, profile, model or thinking selection drops both prior and deferred readings', () => {
  for (const change of [{ id: 'two' }, { profileId: 'second' }, { model: 'other' }, { thinkingChoice: 'max' }]) {
    for (const deferred of [true, false]) {
      const tracker = new CompressionTracker();
      assert.equal(observe(tracker, reading(8200, 1)), undefined);
      if (deferred) assert.equal(observe(tracker, reading(undefined, 2)), undefined);
      assert.equal(observe(tracker, reading(2500, 2, change)), undefined);
      assert.equal(observe(tracker, reading(1800, 2)), undefined, 'returning to the old session');
    }
  }
});

test('failed, cancelled, invalid or unbound measurements never resume a pending pulse', () => {
  for (const reset of [
    reading(undefined, 2, { status: 'failed' }), reading(undefined, 2, { status: 'interrupted' }),
    reading(1000, 2, {}, 20000), reading(1000, 2, {}, 0), reading(-1, 2), reading(NaN, 2),
    reading(1000, 2, { model: '' }), reading(undefined), {},
  ]) {
    const tracker = new CompressionTracker();
    for (const snapshot of [reading(8200), reading(undefined, 2), reset, reading(1800, 2)])
      assert.equal(observe(tracker, snapshot), undefined);
  }
  const tracker = new CompressionTracker();
  for (const snapshot of [reading(8200), reading(8200, 1, { status: 'failed' }), reading(1800, 1)])
    assert.equal(observe(tracker, snapshot), undefined);
});
