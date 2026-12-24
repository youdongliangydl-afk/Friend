import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Action, Session, Settings, View } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

type AgentRow = { id: string; title: string; status: string; active: boolean; pending: number };
type Receipt = { id: string; status: string; active: boolean; summary?: string; error?: string };
type WaitResult = {
  agents: AgentRow[];
  readyIds: string[];
  remainingIds?: string[];
  reason?: string;
  receipts?: Receipt[];
  fetchIds?: string[];
  nextWait?: {
    tool: string;
    waitForAll?: string[];
    waitForAny?: string[];
    collectReady?: boolean;
    timeoutMs: number;
  };
};

function resultOf(value: unknown): WaitResult {
  assert.ok(value && typeof value === 'object');
  return value as WaitResult;
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-085-efficiency-')));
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
    if (!views.has(id)) views.set(id, { session, queue: [], pending: [], messages: [], delta: '', tools: [] });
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
      host
        .view(s.id)
        .messages.push({ role: 'assistant', id: text || 'empty', entryId: text || 'empty', at: 0, text });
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
  return { host, parent, service, spawn, finish, settle, signal };
}

test('waitForAll default timeout is 120000ms instead of waitForAny 30000ms', async (t) => {
  const { parent, service, spawn, signal } = fixture(t);
  const timers = (
    t as unknown as {
      mock: {
        timers: {
          enable(options: { apis: string[] }): void;
          tick(ms: number): void;
          reset(): void;
        };
      };
    }
  ).mock.timers;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
    let settled = false;
    const waiting = service
      .call(parent, 'list_agents', { waitForAll: [a.id, b.id], collectReady: true }, signal)
      .then((value) => {
        settled = true;
        return value;
      });
    await flush();
    timers.tick(30000);
    await flush();
    assert.equal(settled, false, 'waitForAll must still be waiting after 30s');
    timers.tick(89999);
    await flush();
    assert.equal(settled, false, 'waitForAll must still be waiting just before 120s');
    timers.tick(1);
    const timed = resultOf(await waiting);
    assert.equal(timed.reason, 'timeout');
    assert.deepEqual(timed.remainingIds, [a.id, b.id]);
    assert.deepEqual(timed.nextWait?.waitForAll, [a.id, b.id]);
    assert.equal(timed.nextWait?.timeoutMs, 120000);
  } finally {
    timers.reset();
  }
});

test('short or immediate polls suggest nextWait with only remaining ids and keep agents shape', async (t) => {
  const { parent, service, spawn, finish, signal } = fixture(t);
  const [a, b, c] = await Promise.all([spawn('A'), spawn('B'), spawn('C')]);
  finish(a, 'done A');
  const poll = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [a.id, b.id, c.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(poll.reason, 'timeout');
  assert.deepEqual(poll.readyIds, [a.id]);
  assert.deepEqual(poll.remainingIds, [b.id, c.id]);
  assert.deepEqual(
    poll.receipts?.map((receipt) => receipt.id),
    [a.id],
  );
  assert.deepEqual(poll.nextWait, {
    tool: 'list_agents',
    waitForAll: [b.id, c.id],
    collectReady: true,
    timeoutMs: 120000,
  });
  const active = poll.agents.find((agent) => agent.id === b.id);
  assert.ok(active);
  assert.deepEqual(Object.keys(active).sort(), ['active', 'id', 'pending', 'status', 'title']);

  const short = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [b.id, c.id], collectReady: true, timeoutMs: 20 },
      signal,
    ),
  );
  assert.equal(short.reason, 'timeout');
  assert.deepEqual(short.nextWait?.waitForAll, [b.id, c.id]);

  finish(b, 'done B');
  const second = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [b.id, c.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.deepEqual(second.nextWait?.waitForAll, [c.id]);
  assert.deepEqual(
    second.receipts?.map((receipt) => receipt.summary),
    ['done B'],
  );

  finish(c, 'done C');
  const done = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [b.id, c.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(done.reason, 'all');
  assert.ok(!('nextWait' in done));

  const [d, e] = await Promise.all([spawn('D'), spawn('E')]);
  const any = resultOf(
    await service.call(parent, 'list_agents', { waitForAny: [d.id, e.id], timeoutMs: 0 }, signal),
  );
  assert.deepEqual(any.nextWait, {
    tool: 'list_agents',
    waitForAny: [d.id, e.id],
    timeoutMs: 30000,
  });
  const anyCollect = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAny: [d.id, e.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.deepEqual(anyCollect.nextWait, {
    tool: 'list_agents',
    waitForAny: [d.id, e.id],
    collectReady: true,
    timeoutMs: 30000,
  });
});

test('empty and failed receipts stay complete and collectible in one batch', async (t) => {
  const { host, parent, service, spawn, finish, settle, signal } = fixture(t);
  const empty = await spawn('empty');
  host.view(empty.id).messages.push({ role: 'assistant', id: 'empty', entryId: 'empty', at: 0, text: '' });
  settle(empty);
  const collected = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [empty.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.equal(collected.reason, 'all');
  assert.deepEqual(
    collected.receipts?.map((receipt) => [receipt.id, receipt.summary]),
    [[empty.id, '']],
  );
  assert.ok(!('fetchIds' in collected));

  const failed = await spawn('failed');
  failed.error = 'child exploded';
  host.catalog.save(failed);
  finish(failed, '', 'failed');
  const receipt = resultOf(
    await service.call(
      parent,
      'list_agents',
      { waitForAll: [failed.id], collectReady: true, timeoutMs: 0 },
      signal,
    ),
  );
  assert.deepEqual(
    receipt.receipts?.map((item) => [item.status, item.error]),
    [['failed', 'child exploded']],
  );
});

test('spawn_agent and list_agents hints explain the single waitForAll batch without changing schema keys', async (t) => {
  const { parent, service } = fixture(t);
  const declarations = service.tools(parent);
  const spawn = declarations.find((tool) => tool.name === 'spawn_agent');
  const list = declarations.find((tool) => tool.name === 'list_agents');
  assert.ok(spawn && list);
  assert.match(spawn.description, /waitForAll/);
  assert.match(spawn.description, /collectReady=true/);
  assert.match(spawn.description, /120000/);
  assert.deepEqual(Object.keys((spawn.schema as { properties: object }).properties), [
    'title',
    'prompt',
    'readFiles',
    'profileId',
    'agentId',
  ]);
  const listSchema = list.schema as {
    properties: { waitForAll: { description: string }; timeoutMs: { description: string } };
  };
  assert.deepEqual(Object.keys(listSchema.properties), [
    'waitForAny',
    'waitForAll',
    'collectReady',
    'timeoutMs',
  ]);
  assert.match(listSchema.properties.waitForAll.description, /120000/);
  assert.match(listSchema.properties.waitForAll.description, /nextWait/);
  assert.match(listSchema.properties.timeoutMs.description, /120000/);
});
