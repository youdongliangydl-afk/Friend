import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Action, Session, Settings, View } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

type AgentRow = { id: string; status: string; active: boolean; pending: number };
type Receipt = { id: string; status: string; active: boolean; summary?: string };
type WaitAllResult = {
  agents: AgentRow[];
  readyIds: string[];
  remainingIds: string[];
  reason: 'all' | 'attention' | 'timeout' | 'changed';
  receipts?: Receipt[];
  alreadyCollectedIds?: string[];
  reservedIds?: string[];
  needsInputIds?: string[];
  fetchIds?: string[];
};

function waitAll(value: unknown): WaitAllResult {
  assert.ok(value && typeof value === 'object');
  const result = value as Partial<WaitAllResult>;
  assert.ok(Array.isArray(result.agents));
  assert.ok(Array.isArray(result.readyIds));
  assert.ok(Array.isArray(result.remainingIds));
  assert.ok(result.reason);
  return result as WaitAllResult;
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-wait-all-')));
  const settings: Settings = {
    permission: 'allPermissions',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
    desktop: {},
    profiles: [{ id: 'fixture', model: 'model', baseUrl: '', active: true, locked: false }],
  };
  const host = new PiHost(
    root,
    '',
    {
      get: () => settings,
      model() {
        throw new Error('Unexpected model connection');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  const views = new Map<string, View>();
  const sends: Send[] = [];
  const service = new Collaboration(host);
  const parent = host.create();
  const signal = new AbortController().signal;
  host.view = (id) => {
    const session = host.catalog.get(id);
    if (!views.has(id))
      views.set(id, { session, queue: [], pending: [], messages: [], delta: '', tools: [] });
    return views.get(id)!;
  };
  host.send = (input) => {
    sends.push(input);
    const session = host.catalog.get(input.id);
    session.status = 'starting';
    host.catalog.save(session);
    const request = 'request-' + sends.length;
    host.catalog.admit(session, {
      id: request,
      mode: 'followUp',
      text: 'task',
      status: 'queued',
      attachments: [],
    });
    host.catalog.mark(request, session.id, 'consumed');
    return request;
  };
  function settle(s: Session, status: 'idle' | 'interrupted' | 'failed' = 'idle') {
    s.status = status;
    service.event(s, 'settled');
  }
  function finish(s: Session, text: string, status: 'idle' | 'failed' | 'interrupted' = 'idle') {
    if (status === 'idle')
      host.view(s.id).messages.push({ role: 'assistant', id: text, entryId: text, at: 0, text });
    settle(s, status);
  }
  t.after(async () => {
    service.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const spawn = async (title: string) => {
    const { id } = await service.call(parent, 'spawn_agent', { title, prompt: 'task ' + title }, signal);
    assert.ok(id);
    return host.catalog.get(id);
  };
  return { host, parent, service, sends, spawn, finish, settle, signal };
}

function waiters(service: Collaboration) {
  return (service as unknown as { waiters: Map<string, Set<unknown>> }).waiters;
}

test('waitForAll validates targets, is mutually exclusive with waitForAny and keeps plain list contract', async (t) => {
  const { host, parent, service, spawn, signal } = fixture(t);
  const [a] = await Promise.all([spawn('A')]);
  const plain = await service.call(parent, 'list_agents', {}, signal);
  assert.ok('agents' in plain && plain.agents);
  assert.deepEqual(Object.keys(plain), ['agents']);
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAll: [a.id], waitForAny: [a.id] }, signal),
    /互斥/,
  );
  await assert.rejects(service.call(parent, 'list_agents', { waitForAll: [] }, signal), /等待目标无效/);
  await assert.rejects(service.call(parent, 'list_agents', { waitForAll: 'x' }, signal), /等待目标无效/);
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAll: [a.id], timeoutMs: -1 }, signal),
    /等待时长无效/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { collectReady: true }, signal),
    /领取参数无效|waitForAll/,
  );
  const fork = host.create({ parentId: parent.id });
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAll: [a.id, fork.id] }, signal),
    /只能操作本会话派发的子任务/,
  );
  const other = host.create();
  await assert.rejects(
    service.call(other, 'list_agents', { waitForAll: [a.id] }, signal),
    /只能操作本会话派发的子任务/,
  );
  const poll = waitAll(
    await service.call(parent, 'list_agents', { waitForAll: [a.id], timeoutMs: 0 }, signal),
  );
  assert.equal(poll.reason, 'timeout');
  assert.deepEqual(poll.readyIds, []);
  assert.deepEqual(poll.remainingIds, [a.id]);
  assert.ok(!('receipts' in poll));
  assert.equal(waiters(service).size, 0);
});

test('waitForAll waits for every child, returns reason all and claims only new receipts once', async (t) => {
  const { parent, service, spawn, finish, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  finish(a, 'done A');
  const waiting = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, b.id, a.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  // A is already finished but the call must still wait for B.
  assert.equal(waiters(service).get(a.id)?.size, 1);
  assert.equal(waiters(service).get(b.id)?.size, 1);
  finish(b, 'done B');
  const result = waitAll(await waiting);
  assert.equal(result.reason, 'all');
  assert.deepEqual(result.readyIds, [a.id, b.id]);
  assert.deepEqual(result.remainingIds, []);
  assert.deepEqual(
    result.receipts?.map((receipt) => receipt.id),
    [a.id, b.id],
  );
  assert.deepEqual(
    result.receipts?.map((receipt) => receipt.summary),
    ['done A', 'done B'],
  );
  assert.equal(waiters(service).size, 0);

  const repeated = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(repeated.reason, 'all');
  assert.deepEqual(repeated.readyIds, []);
  assert.deepEqual(repeated.remainingIds, []);
  assert.deepEqual(repeated.receipts, []);
});

test('waitForAll returns early on pending answers, failure and interruption with ready plus remaining', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((title) => spawn(title)));
  const question = { id: 'q', kind: 'approval' as const, title: 'permit', detail: 'secret' };
  host.view(b.id).pending.push(question);
  b.status = 'waiting';
  service.event(b, 'request', question);
  const attention = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id, c.id], collectReady: true, timeoutMs: 5000 },
      signal,
    ),
  );
  assert.equal(attention.reason, 'attention');
  assert.deepEqual(attention.readyIds, [b.id]);
  assert.deepEqual(attention.remainingIds, [a.id, c.id]);
  assert.deepEqual(attention.receipts, []);
  assert.equal(host.view(b.id).pending.length, 1);
  assert.equal(waiters(service).size, 0);

  const [d, e] = await Promise.all([spawn('D'), spawn('E')]);
  finish(d, '', 'failed');
  finish(e, '', 'interrupted');
  const failed = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, d.id], collectReady: true, timeoutMs: 5000 },
      signal,
    ),
  );
  assert.equal(failed.reason, 'attention');
  assert.deepEqual(failed.readyIds, [d.id]);
  assert.deepEqual(failed.remainingIds, [a.id]);
  assert.deepEqual(
    failed.receipts?.map((receipt) => [receipt.id, receipt.status]),
    [[d.id, 'failed']],
  );

  // The failed child was claimed; retrying must wait for the remaining child instead of spinning.
  const retry = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, d.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  assert.equal(waiters(service).get(a.id)?.size, 1);
  finish(a, 'done A');
  const rest = waitAll(await retry);
  assert.equal(rest.reason, 'all');
  assert.deepEqual(rest.readyIds, [a.id]);
  assert.deepEqual(rest.remainingIds, []);
  assert.deepEqual(
    rest.receipts?.map((receipt) => receipt.id),
    [a.id],
  );
  assert.equal(waiters(service).size, 0);

  const interrupted = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [e.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(interrupted.reason, 'attention');
  assert.deepEqual(interrupted.readyIds, [e.id]);
  assert.deepEqual(
    interrupted.receipts?.map((receipt) => receipt.status),
    ['interrupted'],
  );
});

test('waitForAll reports changed when a child is replaced or leaves scope and never returns stale receipts', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const waiting = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  finish(a, 'old A');
  const sent = await service.call(parent, 'send_message', { id: a.id, text: 'again' }, signal);
  assert.ok('requestId' in sent);
  finish(a, 'new A');
  const changed = waitAll(await waiting);
  assert.equal(changed.reason, 'changed');
  assert.deepEqual(changed.readyIds, []);
  assert.deepEqual(changed.remainingIds, [a.id, b.id]);
  assert.deepEqual(changed.receipts, []);
  const current = changed.agents.find((agent) => agent.id === a.id);
  assert.ok(current);
  assert.equal(current.active, true);
  assert.equal(waiters(service).size, 0);

  finish(b, 'done B');
  const fresh = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(fresh.reason, 'all');
  assert.deepEqual(
    fresh.receipts?.map((receipt) => receipt.id),
    [a.id, b.id],
  );
  assert.deepEqual(
    fresh.receipts?.map((receipt) => receipt.summary),
    ['new A', 'done B'],
  );

  const [c, d] = await Promise.all([spawn('C'), spawn('D')]);
  const left = service.call(parent, 'list_agents', { waitForAll: [c.id, d.id], timeoutMs: 5000 }, signal);
  assert.equal(waiters(service).get(c.id)?.size, 1);
  // Leaving the parent workspace removes the child from list_agents.
  c.workspace = '/outside/workspace';
  host.catalog.save(c);
  finish(d, 'done D');
  const changedScope = waitAll(await left);
  assert.equal(changedScope.reason, 'changed');
  assert.deepEqual(changedScope.remainingIds, [c.id]);
  assert.deepEqual(changedScope.readyIds, [d.id]);
  assert.ok(changedScope.agents.every((agent) => agent.id !== c.id));
  assert.equal(waiters(service).size, 0);
});

test('waitForAll timeout claims completed children without duplicating them later', async (t) => {
  const { parent, service, spawn, finish, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  finish(a, 'done A');
  const timed = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 20 },
      signal,
    ),
  );
  assert.equal(timed.reason, 'timeout');
  assert.deepEqual(timed.readyIds, [a.id]);
  assert.deepEqual(timed.remainingIds, [b.id]);
  assert.deepEqual(
    timed.receipts?.map((receipt) => receipt.id),
    [a.id],
  );
  assert.equal(waiters(service).size, 0);

  const poll = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(poll.reason, 'timeout');
  assert.deepEqual(poll.readyIds, []);
  assert.deepEqual(poll.remainingIds, [b.id]);
  assert.deepEqual(poll.receipts, []);

  finish(b, 'done B');
  const done = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(done.reason, 'all');
  assert.deepEqual(done.readyIds, [b.id]);
  assert.deepEqual(
    done.receipts?.map((receipt) => receipt.summary),
    ['done B'],
  );

  // A receipt already collected by wait_agent is treated as satisfied and not returned again.
  const [c, d] = await Promise.all([spawn('C'), spawn('D')]);
  finish(c, 'done C');
  const claimed = await service.call(parent, 'wait_agent', { id: c.id, timeoutMs: 0 }, signal);
  assert.ok('summary' in claimed && /done C/.test(claimed.summary ?? ''));
  const waiting = service.call(
    parent,
    'list_agents',
    { waitForAll: [c.id, d.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  assert.equal(waiters(service).get(d.id)?.size, 1);
  finish(d, 'done D');
  const combined = waitAll(await waiting);
  assert.equal(combined.reason, 'all');
  assert.deepEqual(combined.readyIds, [d.id]);
  assert.deepEqual(
    combined.receipts?.map((receipt) => receipt.id),
    [d.id],
  );
});

test('waitForAll concurrent waiters share children without busy waiting or duplicate receipts', async (t) => {
  const { parent, service, spawn, finish, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const first = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  const second = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 5000 },
    signal,
  );
  assert.equal(waiters(service).get(a.id)?.size, 2);
  assert.equal(waiters(service).get(b.id)?.size, 2);
  finish(a, 'done A');
  finish(b, 'done B');
  const one = waitAll(await first);
  const two = waitAll(await second);
  assert.equal(one.reason, 'all');
  assert.equal(two.reason, 'all');
  const receipts = [...(one.receipts ?? []), ...(two.receipts ?? [])];
  assert.deepEqual(receipts.map((receipt) => receipt.id).sort(), [a.id, b.id].sort());
  assert.equal(receipts.length, 2);
  assert.equal(waiters(service).size, 0);
});

test('waitForAll cleans waiters on abort and close, and aborted calls do not consume results', async (t) => {
  const { parent, service, spawn, finish, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const ctrl = new AbortController();
  const aborted = service.call(
    parent,
    'list_agents',
    { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 5000 },
    ctrl.signal,
  );
  assert.equal(waiters(service).size, 2);
  ctrl.abort();
  await assert.rejects(aborted, /abort/i);
  assert.equal(waiters(service).size, 0);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 5000 },
      preAborted.signal,
    ),
    /abort/i,
  );
  finish(a, 'done A');
  const collected = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.deepEqual(
    collected.receipts?.map((receipt) => receipt.id),
    [a.id],
  );

  const closing = service.call(parent, 'list_agents', { waitForAll: [b.id], timeoutMs: 5000 }, signal);
  assert.equal(waiters(service).get(b.id)?.size, 1);
  service.close();
  await assert.rejects(closing, /关闭/);
  assert.equal(waiters(service).size, 0);
});

test('waitForAll distinguishes reserved results from confirmed collections, input and fetch hints', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const [a, b, c] = await Promise.all([spawn('A'), spawn('B'), spawn('C')]);
  finish(a, 'done A');
  const first = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.deepEqual(
    first.receipts?.map((receipt) => receipt.id),
    [a.id],
  );
  assert.ok(!('alreadyCollectedIds' in first));
  assert.ok(!('needsInputIds' in first));
  assert.ok(!('fetchIds' in first));

  // No Pi entry has been appended in this worker-free fixture. The copy is reserved only.
  const repeated = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(repeated.alreadyCollectedIds, undefined);
  assert.deepEqual(repeated.reservedIds, [a.id]);
  assert.deepEqual(repeated.receipts, []);
  assert.ok(!('fetchIds' in repeated));
  const [one, two] = await Promise.all([
    service.call(parent, 'list_agents', { waitForAll: [a.id], collectReady: true, timeoutMs: 0 }, signal),
    service.call(parent, 'list_agents', { waitForAll: [a.id], collectReady: true, timeoutMs: 0 }, signal),
  ]);
  for (const raw of [one, two]) {
    const result = waitAll(raw);
    assert.equal(result.alreadyCollectedIds, undefined);
    assert.deepEqual(result.reservedIds, [a.id]);
    assert.deepEqual(result.receipts, []);
    assert.deepEqual(result.readyIds, []);
  }

  const question = { id: 'q2', kind: 'question' as const, title: 'more', detail: 'detail' };
  host.view(b.id).pending.push(question);
  b.status = 'waiting';
  service.event(b, 'request', question);
  const attention = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(attention.reason, 'attention');
  assert.deepEqual(attention.needsInputIds, [b.id]);
  assert.equal(attention.alreadyCollectedIds, undefined);
  assert.deepEqual(attention.reservedIds, [a.id]);
  assert.deepEqual(attention.receipts, []);
  assert.ok(!('fetchIds' in attention));

  // A truncated result and a result skipped by the batch budget stay fetchable via wait_agent.
  finish(c, 'C'.repeat(13000));
  const [x, y, z] = await Promise.all(['X', 'Y', 'Z'].map((title) => spawn(title)));
  finish(x, 'X'.repeat(7000));
  finish(y, 'Y'.repeat(7000));
  finish(z, 'Z'.repeat(7000));
  const limited = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [c.id, x.id, y.id, z.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(limited.reason, 'all');
  assert.deepEqual(
    limited.receipts?.map((receipt) => receipt.id),
    [x.id, y.id],
  );
  assert.deepEqual(limited.fetchIds, [c.id, z.id]);
  assert.ok(!('alreadyCollectedIds' in limited));

  const fetched = await service.call(parent, 'wait_agent', { id: c.id, timeoutMs: 0 }, signal);
  assert.ok('truncated' in fetched && fetched.truncated);
  const afterFetch = waitAll(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [c.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(afterFetch.alreadyCollectedIds, undefined);
  assert.deepEqual(afterFetch.reservedIds, [c.id]);
  assert.deepEqual(afterFetch.receipts, []);
  assert.ok(!('fetchIds' in afterFetch));

  // A collected child that leaves scope is neither reported as collected nor offered for fetch.
  c.workspace = '/outside/workspace';
  host.catalog.save(c);
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAll: [c.id], collectReady: true, timeoutMs: 0 }, signal),
    /子任务已归档或工作区已变化/,
  );
});
