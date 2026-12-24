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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-collect-ready-')));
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

test('collectReady requires waitForAny and leaves plain list_agents unchanged', async (t) => {
  const { host, parent, service, spawn, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const plain = await service.call(parent, 'list_agents', {}, signal);
  assert.ok('agents' in plain && plain.agents);
  assert.deepEqual(Object.keys(plain), ['agents']);
  await assert.rejects(
    service.call(parent, 'list_agents', { collectReady: true }, signal),
    /领取参数无效|waitForAny/,
  );
  await assert.rejects(
    service.call(parent, 'list_agents', { waitForAny: [a.id], collectReady: 'yes' }, signal),
    /领取参数无效/,
  );
  const off = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], timeoutMs: 0, collectReady: false },
    signal,
  );
  assert.ok('readyIds' in off && off.readyIds);
  assert.ok(!('receipts' in off));
  const other = host.create();
  await assert.rejects(
    service.call(other, 'list_agents', { waitForAny: [a.id], collectReady: true }, signal),
    /本会话派发/,
  );
  assert.equal(waiters(service).size, 0);
});

test('collectReady claims only finished selected children and preserves pending and unselected receipts', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const [a, b, c, d, e, f] = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F'].map((title) => spawn(title)));
  finish(a, 'done A');
  finish(d, 'outside selected');
  finish(e, '', 'failed');
  finish(f, '');
  const question = { id: 'q', kind: 'approval' as const, title: 'permit', detail: 'secret' };
  host.view(c.id).pending.push(question);
  c.status = 'waiting';
  service.event(c, 'request', question);
  const result = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id, c.id, e.id, f.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('readyIds' in result && result.readyIds);
  assert.ok('receipts' in result && result.receipts);
  assert.deepEqual(result.readyIds, [a.id, c.id, e.id, f.id]);
  assert.deepEqual(
    result.receipts.map((receipt) => receipt.id),
    [a.id, e.id],
  );
  assert.partialDeepStrictEqual(result.receipts[0], {
    id: a.id,
    status: 'idle',
    active: false,
    summary: 'done A',
  });
  assert.partialDeepStrictEqual(result.receipts[1], {
    id: e.id,
    status: 'failed',
    active: false,
  });
  assert.equal(result.receipts[0].truncated, undefined);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal(host.view(c.id).pending.length, 1);

  const again = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id, c.id, e.id, f.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in again && again.receipts);
  assert.deepEqual(again.receipts, []);
  assert.equal(host.view(c.id).pending.length, 1);

  const outside = await service.call(
    parent,
    'list_agents',
    { waitForAny: [d.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in outside && outside.receipts);
  assert.deepEqual(
    outside.receipts.map((receipt) => receipt.id),
    [d.id],
  );

  host.view(c.id).pending.length = 0;
  finish(c, 'done C');
  const answered = await service.call(
    parent,
    'list_agents',
    { waitForAny: [c.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in answered && answered.receipts);
  assert.deepEqual(
    answered.receipts.map((receipt) => receipt.id),
    [c.id],
  );
  assert.match(answered.receipts[0].summary ?? '', /done C/);
});

test('collectReady leaves truncated and over-budget results unclaimed', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const [a, b, c] = await Promise.all([spawn('A'), spawn('B'), spawn('C')]);
  const long = 'x'.repeat(12001);
  finish(a, long);
  const truncated = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in truncated && truncated.receipts);
  assert.deepEqual(truncated.receipts, []);
  // The receipt was not swallowed: once the same entry fits, it can still be claimed.
  host.view(a.id).messages.find((message) => message.entryId === long)!.text = 'short';
  const retried = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in retried && retried.receipts);
  assert.equal(retried.receipts[0]?.summary, 'short');

  finish(b, 'b'.repeat(10000));
  finish(c, 'c'.repeat(10000));
  const batch = await service.call(
    parent,
    'list_agents',
    { waitForAny: [b.id, c.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in batch && batch.receipts);
  assert.deepEqual(
    batch.receipts.map((receipt) => receipt.id),
    [b.id],
  );
  assert.equal(batch.receipts[0].summary?.length, 10000);
  assert.equal(
    batch.receipts.reduce((total, receipt) => total + (receipt.summary?.length ?? 0), 0),
    10000,
  );
  const remaining = await service.call(
    parent,
    'list_agents',
    { waitForAny: [b.id, c.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in remaining && remaining.receipts);
  assert.deepEqual(
    remaining.receipts.map((receipt) => receipt.id),
    [c.id],
  );
});

test('collectReady ignores changed turns and does not duplicate a delivered report', async (t) => {
  const { host, parent, service, spawn, finish, signal } = fixture(t);
  const reports: string[] = [];
  host.reportChildren = (_id, context) => {
    reports.push(context);
  };
  parent.status = 'running';
  host.catalog.admit(parent, {
    id: 'turn',
    mode: 'followUp',
    text: 'task',
    status: 'queued',
    attachments: [],
  });
  host.catalog.mark('turn', parent.id, 'consumed');
  const child = await spawn('child');
  finish(child, 'answer');
  const collected = await service.call(
    parent,
    'list_agents',
    { waitForAny: [child.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in collected && collected.receipts);
  assert.deepEqual(
    collected.receipts.map((receipt) => receipt.id),
    [child.id],
  );
  assert.equal(service.reports.running(parent.id), false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reports, []);
  const repeated = await service.call(
    parent,
    'list_agents',
    { waitForAny: [child.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in repeated && repeated.receipts);
  assert.deepEqual(repeated.receipts, []);

  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  finish(a, 'old A');
  await service.call(parent, 'send_message', { id: a.id, text: 'again' }, signal);
  finish(a, 'new A');
  finish(b, 'frozen B');
  host.view(b.id).messages.push({ role: 'user', id: 'later', entryId: 'later', at: 1, text: 'new turn' });
  const changed = await service.call(
    parent,
    'list_agents',
    { waitForAny: [a.id, b.id], collectReady: true, timeoutMs: 0 },
    signal,
  );
  assert.ok('receipts' in changed && changed.receipts);
  assert.deepEqual(
    changed.receipts.map((receipt) => receipt.id),
    [a.id],
  );
  assert.equal(changed.receipts[0].summary, 'new A');
});

test('批量等待期间新委派的结果只能由新请求领取，被打断的等待不消费结果',async t=>{
  const {parent, service, spawn, finish, signal} = fixture(t);
  const child = await spawn('测试任务');
  const args = {waitForAny:[child.id],collectReady:true,timeoutMs:5000};
  const waiting = service.call(parent,'list_agents',args,signal);
  finish(child,'first answer');
  await service.call(parent,'send_message',{id:child.id,text:'again'},signal);
  finish(child,'second answer');
  const previous = await waiting;
  assert.ok('receipts' in previous);
  assert.deepEqual(previous.receipts,[]);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(service.call(parent,'list_agents',args,stop.signal));
  const fresh=await service.call(parent,'list_agents',args,signal);
  assert.ok('receipts' in fresh && fresh.receipts);
  assert.deepEqual(fresh.receipts.map(r=>r.summary),['second answer']);
});
