import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Action, Session, Settings, View } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-wait-any-')));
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
    return 'request-' + sends.length;
  };
  function settle(s: Session, status: 'idle' | 'interrupted' = 'idle') {
    s.status = status;
    service.event(s, 'settled');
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
  return { host, parent, service, sends, spawn, settle, signal };
}

function waiters(service: Collaboration) {
  return (service as unknown as { waiters: Map<string, Set<unknown>> }).waiters;
}

test('list_agents without arguments is unchanged and waitForAny validates every target', async (t) => {
  const { host, parent, service, spawn, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const plain = await service.call(parent, 'list_agents', {}, signal);
  assert.ok('agents' in plain && plain.agents);
  assert.deepEqual(Object.keys(plain), ['agents']);
  assert.deepEqual(
    plain.agents!.map((agent: { id: string }) => agent.id).sort(),
    [a.id, b.id].sort(),
  );
  const fork = host.create({ parentId: parent.id });
  const other = host.create();
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: [a.id, fork.id] }, signal),
    /只能操作本会话派发的子任务/,
  );
  await assert.rejects(
    service.call(other, 'list_agents', { waitForAny: [a.id] }, signal),
    /只能操作本会话派发的子任务/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: [] }, signal),
    /等待目标无效/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: 'x' }, signal),
    /等待目标无效/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: [a.id], timeoutMs: -1 }, signal),
    /等待时长无效/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: [a.id], timeoutMs: 120001 }, signal),
    /等待时长无效/,
  );
  assert.equal(waiters(service).size, 0);
});

test('waitForAny returns on first completion or pending answer without consuming wait_agent receipts', async (t) => {
  const { host, parent, service, spawn, settle, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const waiting = service.call(parent, 'list_agents', { waitForAny: [a.id, b.id, a.id] }, signal);
  assert.equal(waiters(service).get(a.id)?.size, 1);
  assert.equal(waiters(service).get(b.id)?.size, 1);
  host
    .view(b.id)
    .messages.push({ role: 'assistant', id: 'entry', entryId: 'entry', at: 0, text: 'done B' });
  settle(b);
  const first = await waiting;
  assert.ok('readyIds' in first && first.readyIds && first.agents);
  assert.deepEqual(first.readyIds, [b.id]);
  assert.equal(first.agents!.find((agent: { id: string }) => agent.id === a.id)!.active, true);
  assert.equal(first.agents!.find((agent: { id: string }) => agent.id === b.id)!.status, 'idle');
  assert.equal(waiters(service).size, 0);
  // The frozen reply is still left for wait_agent to claim separately.
  const collected = await service.call(parent, 'wait_agent', { id: b.id, timeoutMs: 0 }, signal);
  assert.ok('summary' in collected);
  assert.match(collected.summary ?? "", /done B/);

  const second = service.call(parent, 'list_agents', { waitForAny: [a.id], timeoutMs: 5000 }, signal);
  const question = {
    id: 'q',
    kind: 'approval' as const,
    title: 'need approval',
    detail: 'secret detail',
  };
  host.view(a.id).pending.push(question);
  a.status = 'waiting';
  service.event(a, 'request', question);
  const pending = await second;
  assert.ok('readyIds' in pending && pending.readyIds && pending.agents);
  assert.deepEqual(pending.readyIds, [a.id]);
  const asked = pending.agents!.find((agent: { id: string }) => agent.id === a.id);
  assert.ok(asked);
  assert.equal(asked.pending, 1);
  assert.equal(asked.status, 'waiting');
  assert.doesNotMatch(JSON.stringify(pending), /secret detail/);
  assert.equal(host.view(a.id).pending.length, 1);
  assert.equal(waiters(service).size, 0);
});

test('waitForAny times out without faking progress and cleans listeners on timeout, abort and close', async (t) => {
  const { parent, service, spawn, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const poll = await service.call(parent, 'list_agents', { waitForAny: [a.id, b.id], timeoutMs: 0 }, signal);
  assert.ok('readyIds' in poll && poll.readyIds && poll.agents);
  assert.deepEqual(poll.readyIds, []);
  assert.ok(poll.agents!.every((agent: { active: boolean }) => agent.active));
  const timed = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], timeoutMs: 20 },
    signal,
  );
  assert.ok('readyIds' in timed && timed.readyIds && timed.agents);
  assert.deepEqual(timed.readyIds, []);
  assert.ok(timed.agents!.every((agent: { active: boolean }) => agent.active));
  assert.equal(waiters(service).size, 0);

  const ctrl = new AbortController();
  const aborted = service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], timeoutMs: 5000 },
    ctrl.signal,
  );
  assert.equal(waiters(service).size, 2);
  ctrl.abort();
  await assert.rejects(aborted, /abort/i);
  assert.equal(waiters(service).size, 0);

  const closing = service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], timeoutMs: 5000 },
    signal,
  );
  assert.equal(waiters(service).size, 2);
  service.close();
  await assert.rejects(closing, /关闭/);
  assert.equal(waiters(service).size, 0);
});

test('waitForAny tracks replacement requests and never reports a stale completion', async (t) => {
  const { host, parent, service, spawn, settle, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const waiting = service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], timeoutMs: 5000 },
    signal,
  );
  host
    .view(a.id)
    .messages.push({ role: 'assistant', id: 'old', entryId: 'old', at: 0, text: 'old reply' });
  // Old generation settles, then a replacement request is issued before the batch resumes.
  settle(a);
  const sent = await service.call(parent, 'send_message', { id: a.id, text: 'again' }, signal);
  assert.ok('requestId' in sent);
  assert.equal(sent.requestId, 'request-3');
  assert.equal(waiters(service).size, 2);
  host
    .view(b.id)
    .messages.push({ role: 'assistant', id: 'new', entryId: 'new', at: 0, text: 'B reply' });
  settle(b);
  const result = await waiting;
  assert.ok('readyIds' in result && result.readyIds && result.agents);
  assert.deepEqual(result.readyIds, [b.id]);
  const current = result.agents!.find((agent: { id: string }) => agent.id === a.id);
  assert.ok(current);
  assert.equal(current.active, true);
  assert.equal(current.status, 'starting');
  assert.equal(waiters(service).size, 0);
});
