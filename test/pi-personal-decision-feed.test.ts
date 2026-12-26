import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersonalDecision } from '../src/pi/personal-board-contract';
import { watchDecisionFeed, type DecisionFeedState } from '../src/pi/renderer/personal-decision-feed';
import { PersonalDecisionList } from '../src/pi/renderer/PersonalDecisionList';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { ProductModeSwitch } = await import('../src/pi/renderer/ProductModeSwitch').finally(() => styles.deregister());

type ReadOptions = Parameters<typeof watchDecisionFeed>[0];

function fixture(t: TestContext, request: ReadOptions['request'], read: ReadOptions['read']) {
  let signalChanged: (() => void) | undefined;
  const requests: ReadOptions['request'][] = [];
  const states: DecisionFeedState[] = [];
  const reader = watchDecisionFeed({
    request,
    read: (value) => {
      requests.push(value);
      return read(value);
    },
    subscribe: (listener) => {
      signalChanged = listener;
      return () => { signalChanged = undefined; };
    },
    publish: (state) => states.push(state),
  });
  t.after(reader.close);
  return { reader, requests, states, changed: () => signalChanged?.() };
}

async function settle() {
  await Promise.resolve();
}

async function tick(t: TestContext, milliseconds: number) {
  t.mock.timers.tick(milliseconds);
  await settle();
}

test('a temporary count failure is unavailable and recovers quietly for the same owner', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = { op: 'decisionCount', ownerId: 'owner' } as const;
  let attempts = 0;
  const { changed, requests, states } = fixture(t, request, async () => {
    attempts++;
    if (attempts === 2) throw Error('temporary bridge failure');
    return { count: attempts === 1 ? 2 : 1 };
  });
  await settle();
  assert.deepEqual(states.at(-1), { status: 'ready', count: 2 });
  changed();
  changed();
  await tick(t, 160);
  assert.deepEqual(states.at(-1), { status: 'unavailable' });
  await tick(t, 300);
  assert.deepEqual(states.at(-1), { status: 'ready', count: 1 });
  assert.deepEqual(requests, [request, request, request]);
});

test('persistent failure stops automatic retries and preserves a manual way to recover', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let available = false;
  const { reader, changed, requests, states } = fixture(t, { op: 'decisionCount', ownerId: 'owner' }, async () => {
    if (!available) throw Error('bridge offline');
    return { count: 0 };
  });
  await settle();
  await tick(t, 300);
  changed();
  await tick(t, 900);
  for (let index = 0; index < 4; index++) {
    changed();
    await tick(t, 10_000);
  }
  assert.equal(requests.length, 3);
  assert.deepEqual(states.at(-1), { status: 'unavailable' });
  assert.ok(states.every(({ status }) => status === 'unavailable'));

  available = true;
  reader.reload();
  await settle();
  assert.equal(requests.length, 4);
  assert.deepEqual(states.slice(-2), [{ status: 'loading' }, { status: 'ready', count: 0 }]);
});

test('a stopped owner read and an explicitly superseded read cannot publish late counts', async (t) => {
  function delayedCount() {
    let resolve!: (result: { count: number }) => void;
    const promise = new Promise<{ count: number }>((done) => { resolve = done; });
    return { promise, resolve };
  }
  const oldResult = delayedCount();
  const old = fixture(t, { op: 'decisionCount', ownerId: 'old-owner' }, () => oldResult.promise);
  old.reader.close();
  const pendingResult = delayedCount();
  let first = true;
  const current = fixture(t, { op: 'decisionCount', ownerId: 'new-owner' }, () => {
    if (!first) return Promise.resolve({ count: 1 });
    first = false;
    return pendingResult.promise;
  });
  current.reader.reload();
  oldResult.resolve({ count: 7 });
  pendingResult.resolve({ count: 4 });
  await settle();
  await settle();
  assert.deepEqual(old.states, []);
  assert.deepEqual(current.states, [{ status: 'loading' }, { status: 'ready', count: 1 }]);
  assert.ok(current.requests.every(({ ownerId }) => ownerId === 'new-owner'));
});

test('the Personal list receipt supplies the count and rejects repeated decisions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending: PersonalDecision = {
    id: 'one', token: 'token-one', title: '同一个项目问题', detail: '两个分工等待确认', choices: [], state: 'pending', canCheck: false,
  };
  const uncertain: PersonalDecision = { ...pending, id: 'two', token: 'token-two', state: 'uncertain' };
  const decisions = [pending, uncertain];
  let duplicated = false;
  const request = { op: 'decisions', ownerId: 'owner' } as const;
  const { changed, states, requests } = fixture(t, request, async () => ({
    decisions: duplicated ? [...decisions, { ...pending }] : decisions,
  }));
  await settle();
  assert.deepEqual(states.at(-1), { status: 'ready', count: 1, decisions });
  duplicated = true;
  changed();
  await tick(t, 160);
  assert.deepEqual(states.at(-1), { status: 'unavailable', retainedDecisions: decisions });
  assert.deepEqual(requests, [request, request]);
});

const decision: PersonalDecision = {
  id: 'question', token: 'confirmed-version', title: '核对交接文件', detail: '请先恢复已验收版本。',
  choices: [{ id: 'check', label: '重新核对' }], allowSupplement: true, state: 'pending', canCheck: false,
};

test('refreshing a still-current decision never publishes a loading state that would clear the card', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = { op: 'decisions', ownerId: 'owner' } as const;
  let answer: PersonalDecision[] | undefined = [decision];
  const { reader, requests, states } = fixture(t, request, async () => {
    if (!answer) throw Error('decision refresh failed');
    return { decisions: answer };
  });
  await settle();
  answer = undefined;
  reader.reload();
  assert.deepEqual(states.at(-1), { status: 'ready', count: 1, decisions: [decision], refreshing: true });
  await settle();
  assert.deepEqual(states.at(-1), { status: 'unavailable', retainedDecisions: [decision] });

  answer = [{ ...decision }];
  await tick(t, 300);
  assert.deepEqual(states.at(-1), { status: 'ready', count: 1, decisions: answer });
  assert.deepEqual(requests, [request, request, request]);
  assert.ok(states.every(({ status }) => status !== 'loading'));

  answer = [{ ...decision, token: 'replacement-version', state: 'uncertain', canCheck: true }];
  reader.reload();
  await settle();
  assert.deepEqual(states.at(-1), { status: 'ready', count: 1, decisions: answer });
  answer = [];
  reader.reload();
  await settle();
  assert.deepEqual(states.at(-1), { status: 'ready', count: 0, decisions: [] });
});

test('the mounted decision has disabled controls while revalidating and offers only readback when uncertain', () => {
  const reload = () => assert.fail('render must not reload or make a decision');
  const render = (state: DecisionFeedState) => renderToStaticMarkup(createElement(PersonalDecisionList, {
    ownerId: 'owner', feed: { ...state, reload },
  }));
  const refreshing = render({ status: 'ready', count: 1, decisions: [decision], refreshing: true });
  assert.match(refreshing, /核对交接文件/u);
  assert.match(refreshing, /<fieldset disabled=""/u);
  assert.match(refreshing, /正在刷新…/u);
  const unavailable = render({ status: 'unavailable', retainedDecisions: [decision] });
  assert.match(unavailable, /重试/u);
  assert.doesNotMatch(unavailable, /核对交接文件|请先恢复已验收版本|重新核对|补充要求|提交决定/u);

  const uncertain = render({ status: 'ready', count: 1, decisions: [{ ...decision, state: 'uncertain', canCheck: true }] });
  assert.match(uncertain, /提交结果待核实|核对结果/u);
  assert.doesNotMatch(uncertain, /重新核对|补充要求|提交决定/u);
});

test('the Personal entry and board show a quiet unavailable state without a count or stale action', () => {
  const onChange = () => assert.fail('render must not change mode');
  const reload = () => assert.fail('render must not reload or make a decision');
  const entry = renderToStaticMarkup(createElement(ProductModeSwitch, {
    mode: 'work', pendingDecisions: 7, decisionsUnavailable: true, onChange,
  }));
  assert.match(entry, /Personal Agent · 待办暂不可用/u);
  assert.doesNotMatch(entry, /待我处理|role="(?:alert|dialog)"|aria-live/u);
  const panel = renderToStaticMarkup(createElement(PersonalDecisionList, {
    ownerId: 'owner', feed: { status: 'unavailable', reload },
  }));
  assert.match(panel, /待处理决定暂不可用/u);
  assert.match(panel, /重试/u);
  assert.doesNotMatch(panel, /待我处理|提交决定|role="(?:alert|dialog)"|aria-live/u);
});
