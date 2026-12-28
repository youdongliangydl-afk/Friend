import { goalActionKey, newGoal } from '../src/pi/goal-state';
import { goalFacts, GoalProgress } from '../src/pi/goal-progress';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Action, Message, Session, Settings, View } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-collaboration-')));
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
  host.continueGoal = (s, goal) => {
    s.goal = goal;
    return host.send({ type: 'send', id: s.id, text: goal.objective, mode: 'followUp' });
  };
  function settle(s: Session, status: Session['status'] = 'idle') {
    s.status = status;
    service.event(s, 'settled');
  }
  host.stop = (id) => settle(host.catalog.get(id), 'interrupted');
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
  return { host, parent, service, sends, spawn, settle, signal, settings };
}

test('only the owner collects isolated children, while approvals stay in the child and later messages stay private', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  assert.deepEqual(
    sends.map((cmd) => cmd.id),
    [a.id, b.id],
  );
  assert.notEqual(a.id, b.id);
  for (const child of [a, b]) {
    assert.equal(child.parentId, parent.id);
    assert.equal(child.profileId, parent.profileId);
    assert.equal(child.workspace, parent.workspace);
    assert.equal(child.permission, 'ask');
    assert.deepEqual(service.tools(child), []);
    await assert.rejects(service.call(child, 'spawn_agent', { title: 'nested', prompt: 'no' }, signal));
  }
  const fork = host.create({ parentId: parent.id });
  await assert.rejects(service.call(parent, 'wait_agent', { id: fork.id }, signal));
  await assert.rejects(service.call(host.create(), 'stop_agent', { id: a.id }, signal));
  const waitA = service.call(parent, 'wait_agent', { id: a.id }, signal);
  const waitB = service.call(parent, 'wait_agent', { id: b.id }, signal);
  const question = {
    id: 'private',
    kind: 'approval' as const,
    title: 'authorization',
    detail: 'private data',
  };
  host.view(a.id).pending.push(question);
  a.status = 'waiting';
  service.event(a, 'request', question);
  assert.doesNotMatch(JSON.stringify(await waitA), /private/);
  assert.equal(host.view(a.id).pending.length, 1);
  host
    .view(b.id)
    .messages.push({ role: 'assistant', id: 'entry', entryId: 'entry', at: 0, text: 'the original result' });
  settle(b);
  assert.match(JSON.stringify(await waitB), /the original result/);
  host
    .view(b.id)
    .messages.push({ role: 'assistant', id: 'more', entryId: 'more', at: 1, text: 'later private message' });
  settle(b);
  const reopened = new Collaboration(host);
  assert.doesNotMatch(
    JSON.stringify(await reopened.call(parent, 'wait_agent', { id: b.id }, signal)),
    /private/,
  );
  reopened.close();
});

test('wait supports polling, cancellation, parent stop and shutdown', async (t) => {
  const { parent, service, spawn, settle, signal } = fixture(t);
  const child = await spawn('poll');
  const poll = await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal);
  assert.equal(poll.status, 'starting');
  const ctrl = new AbortController();
  const pending = service.call(parent, 'wait_agent', { id: child.id }, ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, /abort/i);
  const interrupted = service.call(parent, 'wait_agent', { id: child.id }, signal);
  settle(parent, 'interrupted');
  assert.equal((await interrupted).status, 'interrupted');
  const second = await spawn('second');
  const closing = service.call(parent, 'wait_agent', { id: second.id }, signal);
  service.close();
  await assert.rejects(closing, /关闭/);
});

function goalMessage(json: string, change: Partial<Message> = {}): Message {
  return {
    role: 'tool',
    tool: 'finish_goal',
    outcome: 'ok',
    id: 'entry',
    entryId: 'entry',
    callId: 'call',
    text: json,
    at: 0,
    ...change,
  };
}

test('goal continuation requires a persisted finish_goal receipt and pauses after a no-progress streak', (t) => {
  const { service, parent, settle, sends } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('initial');
  const valid = JSON.stringify({ status: 'completed', summary: 'checked', evidence: 'verified' });
  for (const bogus of [
    goalMessage(valid, { role: 'assistant' }),
    goalMessage(valid, { error: true }),
    goalMessage('not json'),
  ]) {
    service.event(parent, 'started');
    service.event(parent, 'message', bogus);
    settle(parent);
  }
  assert.equal(sends.length, 2);
  assert.ok(sends.every((item) => item.id === parent.id && item.mode === 'followUp'));
  assert.equal(parent.goal.status, 'paused');
  assert.match(parent.goal.reason!, /连续 3 轮没有新增/);
  parent.goal = newGoal('second');
  service.event(parent, 'started');
  service.event(parent, 'message', goalMessage(valid));
  settle(parent);
  assert.equal(parent.goal.status, 'completed');
  assert.equal(parent.goal.evidence, 'verified');
  parent.goal = newGoal('third');
  assert.equal(sends.length, 2);
  service.event(parent, 'started');
  service.event(
    parent,
    'message',
    goalMessage(JSON.stringify({ status: 'blocked', summary: 'need original file' })),
  );
  settle(parent);
  assert.equal(parent.goal.status, 'blocked');
  assert.match(parent.goal.summary!, /need original file/);
  assert.equal(sends.length, 2);
});

test('goal continuation respects pending input, failed runs and interruption', (t) => {
  const { service, host, parent, settle, sends } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('initial');
  for (const status of ['failed', 'interrupted'] as const) {
    service.event(parent, 'started');
    settle(parent, status);
    assert.equal(parent.goal.status, 'paused');
    parent.goal = newGoal('next');
  }
  host.catalog.admit(parent, { id: 'x', text: 'recover', mode: 'steer', status: 'queued', attachments: [] });
  host.catalog.interrupted(parent.id);
  service.event(parent, 'started');
  settle(parent);
  assert.equal(sends.length, 0);
});

test('plan and assistant cannot initiate delegation, owner stop cannot affect a different child', async (t) => {
  const { parent, host, service, spawn, signal } = fixture(t);
  assert.deepEqual(service.tools(host.create({ kind: 'assistant' })), []);
  parent.workMode = 'plan';
  await assert.rejects(spawn('no'));
  parent.workMode = 'normal';
  const [a, b] = await Promise.all([spawn('a'), spawn('b')]);
  await service.call(parent, 'stop_agent', { id: a.id }, signal);
  assert.equal(a.status, 'interrupted');
  assert.equal(b.status, 'starting');
});

test('a newer user request invalidates an earlier goal receipt and pending children prevent auto-continuation', async (t) => {
  const { parent, service, sends, settle, spawn } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('initial');
  service.event(parent, 'started');
  service.event(parent, 'message', goalMessage('{"status":"completed","summary":"done","evidence":"proof"}'));
  service.event(parent, 'message', { role: 'user', text: 'another step', id: 'new', at: 1 });
  settle(parent);
  assert.equal(sends.length, 1);
  service.event(parent, 'started');
  await spawn('pending');
  settle(parent);
  assert.equal(sends.filter((item) => item.id === parent.id).length, 1);
});

test('task owners can delegate, refresh available profiles and bind a selected model without exposing connection fields', async (t) => {
  const { host, service, signal, sends } = fixture(t);
  const settings = host.config.get();
  const alternate = {
    id: 'other',
    model: 'model-2',
    baseUrl: 'https://private.invalid/v1',
    apiKey: 'never-export',
    active: false,
    locked: false,
  };
  settings.profiles.push(alternate, { ...alternate, id: 'locked', model: 'secret-model', locked: true });
  host.config.get = () => settings;
  const task = host.create({ kind: 'task', taskId: 'managed' });
  const declarations = service.tools(task);
  assert.ok(declarations.some((tool) => tool.name === 'spawn_agent'));
  assert.ok(declarations.some((tool) => tool.name === 'list_agent_models'));
  const available = await service.call(task, 'list_agent_models', {}, signal);
  assert.deepEqual(available, {
    models: [
      { id: 'fixture', model: 'model' },
      { id: 'other', model: 'model-2' },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify([declarations, available]),
    /private\.invalid|secret-model|never-export/,
  );
  const select = (profileId?: string) =>
    service.call(task, 'spawn_agent', { title: 'subtask', prompt: 'go', profileId }, signal);
  const chosen = await select('other');
  assert.ok(chosen.id);
  const child = host.catalog.get(chosen.id);
  assert.equal(child.profileId, 'other');
  assert.equal(child.model, alternate.model);
  assert.equal(child.kind, 'chat');
  assert.equal(child.permission, 'ask');
  assert.equal(child.taskId, undefined);
  assert.deepEqual(service.tools(child), []);
  await assert.rejects(service.call(child, 'spawn_agent', { title: 'nested', prompt: 'go' }, signal));
  settings.profiles[0].active = false;
  alternate.active = true;
  const inherited = await select();
  assert.ok(inherited.id);
  assert.equal(host.catalog.get(inherited.id).profileId, task.profileId);
  Object.assign(alternate, { unlocking: true });
  await assert.rejects(select('other'), /所选子任务模型正在恢复，请稍后再试/);
  assert.deepEqual(await service.call(task, 'list_agent_models', {}, signal), {
    models: [{ id: 'fixture', model: 'model' }],
  });
  Object.assign(alternate, { unlocking: false });
  alternate.locked = true;
  for (const profile of ['missing', 'locked', 'other']) await assert.rejects(select(profile), /模型暂不可用.*模型设置/);
  assert.equal(sends.length, 2);
  assert.deepEqual(await service.call(task, 'list_agent_models', {}, signal), {
    models: [{ id: 'fixture', model: 'model' }],
  });
});

test('manager reset finalizes only still-delegated children, interrupts their queue and releases waiters', async (t) => {
  const { host, service, signal, spawn, settle } = fixture(t);
  const owner = host.create({ kind: 'task', taskId: 'managed' });
  const create = async (title: string) => {
    const { id } = await service.call(owner, 'spawn_agent', { title, prompt: title }, signal);
    assert.ok(id);
    return host.catalog.get(id);
  };
  const a = await create('A');
  const b = await create('B');
  const independent = await create('completed');
  settle(independent);
  independent.status = 'running'; // A later user-initiated conversation must not be stopped by reset.
  const outside = await spawn('unrelated');
  const branch = host.create({ parentId: owner.id });
  branch.status = 'running';
  b.status = 'waiting';
  host.catalog.admit(b, {
    id: 'unconsumed',
    mode: 'followUp',
    text: 'pending',
    status: 'queued',
    attachments: [],
  });
  const wait = service.call(owner, 'wait_agent', { id: a.id }, signal);
  const ids = service.activeChildren(owner.id);
  assert.deepEqual(ids.sort(), [a.id, b.id].sort());
  assert.equal(service.delegatedTask(b.id), owner);
  await Promise.all(ids.map((id) => host.release(id)));
  service.interruptChildren(owner.id);
  service.interruptChildren(owner.id);
  assert.equal((await wait).status, 'interrupted');
  assert.deepEqual(service.activeChildren(owner.id), []);
  assert.equal(service.delegatedTask(b.id), undefined);
  assert.equal(a.status, 'interrupted');
  assert.equal(b.status, 'interrupted');
  assert.equal(host.catalog.queue(b.id)[0].status, 'uncertain');
  assert.equal(outside.status, 'starting');
  assert.equal(branch.status, 'running');
  assert.equal(independent.status, 'running');
});

test('managed authority follows the current unsettled delegation only, never a fork or an ordinary chat', async (t) => {
  const { host, service, spawn, settle, signal } = fixture(t);
  const task = host.create({ kind: 'task', taskId: 'owned' });
  const other = host.create({ kind: 'task', taskId: 'unrelated' });
  const branch = host.create({ parentId: task.id });
  branch.status = 'running';
  assert.equal(service.delegatedTask(branch.id), undefined);
  assert.equal(service.delegatedTask('not-a-session'), undefined);
  const ordinary = await spawn('independent');
  assert.equal(service.delegatedTask(ordinary.id), undefined);
  assert.equal(ordinary.permission, 'ask');

  const { id } = await service.call(task, 'spawn_agent', { title: 'managed child', prompt: 'check' }, signal);
  assert.ok(id);
  const child = host.catalog.get(id);
  assert.equal(service.delegatedTask(id), task);
  assert.equal(child.taskId, undefined);
  assert.equal(child.permission, 'ask');
  child.parentId = other.id;
  assert.equal(service.delegatedTask(id), undefined);
  child.parentId = task.id;
  task.takeover = true;
  assert.equal(service.delegatedTask(id), undefined);
  task.takeover = false;
  assert.equal(service.delegatedTask(id), task);
  task.taskId = undefined;
  assert.equal(service.delegatedTask(id), undefined);
  task.taskId = 'owned';
  settle(child);
  child.status = 'running';
  assert.equal(service.delegatedTask(id), undefined);
  assert.equal(child.taskId, undefined);
  assert.equal(child.permission, 'ask');
});

test('role presets cannot be passed as profileId and remain recoverable, while agentId inherits and real same-name models still work', async (t) => {
  const { host, parent, service, sends, signal } = fixture(t);
  const settings = host.config.get();
  host.config.get = () => settings;
  const before = host.catalog.sessions.size;
  await assert.rejects(
    service.call(parent, 'spawn_agent', { title: 'role', prompt: 'go', profileId: 'verifier' }, signal),
    (error: Error) => {
      assert.match(error.message, /agentId/);
      assert.match(error.message, /profileId/);
      return true;
    },
  );
  await assert.rejects(
    service.call(
      parent,
      'spawn_agent',
      { title: 'verify', prompt: 'go', agentId: 'verifier', profileId: 'verifier' },
      signal,
    ),
    /agentId=verifier/,
  );
  assert.equal(host.catalog.sessions.size, before);
  assert.equal(sends.length, 0);
  assert.deepEqual(service.activeChildren(parent.id), []);

  const inherited = await service.call(
    parent,
    'spawn_agent',
    { title: 'verify', prompt: 'go', agentId: 'verifier' },
    signal,
  );
  assert.ok('agentId' in inherited && inherited.id);
  assert.equal(inherited.agentId, 'verifier');
  const child = host.catalog.get(inherited.id);
  assert.equal(child.profileId, parent.profileId);
  assert.equal(child.model, parent.model);
  assert.equal(sends.length, 1);

  settings.profiles.push({
    id: 'verifier',
    model: 'model-verifier',
    baseUrl: '',
    active: true,
    locked: false,
  });
  const selected = await service.call(
    parent,
    'spawn_agent',
    { title: 'model', prompt: 'go', profileId: 'verifier' },
    signal,
  );
  assert.ok(selected.id);
  const byModel = host.catalog.get(selected.id);
  assert.equal(byModel.profileId, 'verifier');
  assert.equal(byModel.model, 'model-verifier');
  assert.equal(sends.length, 2);
});

test('list_agents lists only direct delegations with stable ids, status and pending counts', async (t) => {
  const { host, parent, service, spawn, settle, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  const other = host.create();
  await service.call(other, 'spawn_agent', { title: 'foreign', prompt: 'x' }, signal);
  host.create({ parentId: parent.id });
  host
    .view(b.id)
    .messages.push({ role: 'assistant', id: 'entry-b', entryId: 'entry-b', at: 0, text: 'done b' });
  settle(b);
  const question = { id: 'q', kind: 'approval' as const, title: 'permit', detail: 'x' };
  host.view(a.id).pending.push(question);
  a.status = 'waiting';
  service.event(a, 'request', question);
  const listed = (await service.call(parent, 'list_agents', {}, signal)) as {
    agents: { id: string; title: string; status: string; active: boolean; pending: number }[];
  };
  assert.equal(listed.agents.length, 2);
  const byId = new Map(listed.agents.map((item) => [item.id, item] as const));
  assert.deepEqual(byId.get(a.id), {
    id: a.id,
    title: '子任务 · A',
    status: 'waiting',
    active: true,
    pending: 1,
  });
  assert.deepEqual(byId.get(b.id), {
    id: b.id,
    title: '子任务 · B',
    status: 'idle',
    active: false,
    pending: 0,
  });
  const otherListed = (await service.call(other, 'list_agents', {}, signal)) as {
    agents: { id: string; title: string; status: string; active: boolean; pending: number }[];
  };
  assert.deepEqual(
    otherListed.agents.map((item) => item.title),
    ['子任务 · foreign'],
  );
});

test('send_message keeps the same session for two rounds and wait_agent never returns the stale receipt', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends } = fixture(t);
  const child = await spawn('work');
  const count = host.catalog.sessions.size;
  const steer = await service.call(
    parent,
    'send_message',
    { id: child.id, text: 'correct', mode: 'steer' },
    signal,
  );
  assert.equal(steer.id, child.id);
  assert.equal(sends.at(-1)!.mode, 'steer');
  const queued = await service.call(parent, 'send_message', { id: child.id, text: 'later' }, signal);
  assert.equal(queued.id, child.id);
  assert.equal(sends.at(-1)!.mode, 'followUp');
  assert.equal(host.catalog.sessions.size, count);
  assert.equal(child.parentId, parent.id);
  assert.equal(child.permission, 'ask');
  assert.equal(child.profileId, parent.profileId);
  assert.equal(child.model, parent.model);
  assert.ok(service.childIds().has(child.id));

  host.view(child.id).messages.push({
    role: 'assistant',
    id: 'first',
    entryId: 'first',
    at: 0,
    text: 'first result',
  });
  settle(child);
  assert.match(
    JSON.stringify(await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal)),
    /first result/,
  );

  const before = sends.length;
  const sent = await service.call(parent, 'send_message', { id: child.id, text: 'second round' }, signal);
  assert.equal(sent.id, child.id);
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1)!.id, child.id);
  assert.equal(sends.at(-1)!.mode, 'followUp');
  const waitingNew = await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal);
  assert.ok('active' in waitingNew && 'summary' in waitingNew);
  assert.equal(waitingNew.active, true);
  assert.equal(waitingNew.summary, undefined);

  host.view(child.id).messages.push({
    role: 'assistant',
    id: 'second',
    entryId: 'second',
    at: 1,
    text: 'second result',
  });
  settle(child);
  const done = await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal);
  assert.ok('active' in done && 'summary' in done);
  assert.equal(done.active, false);
  assert.match(done.summary!, /second result/);
  assert.doesNotMatch(done.summary!, /first result/);
  assert.equal(host.catalog.sessions.size, count);
});

test('send_message restores a completed child receipt after delivery failure and allows retrying', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends } = fixture(t);
  const child = await spawn('recover');
  host.view(child.id).messages.push({
    role: 'assistant',
    id: 'one',
    entryId: 'one',
    at: 0,
    text: 'first result',
  });
  settle(child);
  const original = host.send;
  let fail = true;
  host.send = (input) => {
    if (fail) {
      fail = false;
      throw new Error('transport down');
    }
    return original(input);
  };
  await assert.rejects(
    service.call(parent, 'send_message', { id: child.id, text: 'again' }, signal),
    /transport down/,
  );
  const old = await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal);
  assert.ok('active' in old && 'summary' in old);
  assert.equal(old.active, false);
  assert.match(old.summary!, /first result/);
  await service.call(parent, 'send_message', { id: child.id, text: 'again' }, signal);
  assert.equal(sends.at(-1)!.text, 'again');
  host.view(child.id).messages.push({
    role: 'assistant',
    id: 'two',
    entryId: 'two',
    at: 1,
    text: 'second result',
  });
  settle(child);
  const done = await service.call(parent, 'wait_agent', { id: child.id, timeoutMs: 0 }, signal);
  assert.ok('active' in done && 'summary' in done);
  assert.match(done.summary!, /second result/);
});

test('send_message rejects archived, awaiting, expired, uncertain, cross-parent and non-child targets', async (t) => {
  const { host, parent, service, spawn, settle, signal } = fixture(t);
  const archived = await spawn('archived');
  archived.archived = true;
  host.catalog.save(archived);
  const waiting = await spawn('waiting');
  const question = { id: 'q', kind: 'approval' as const, title: 'permit', detail: 'x' };
  host.view(waiting.id).pending.push(question);
  waiting.status = 'waiting';
  host.catalog.save(waiting);
  service.event(waiting, 'request', question);
  const expired = await spawn('expired');
  settle(expired, 'interrupted');
  const failed = await spawn('failed');
  settle(failed, 'failed');
  const uncertain = await spawn('uncertain');
  settle(uncertain);
  host.catalog.admit(uncertain, {
    id: 'uncertain-input',
    text: 'unclear',
    mode: 'followUp',
    status: 'queued',
    attachments: [],
  });
  host.catalog.mark('uncertain-input', uncertain.id, 'uncertain');
  const sibling = await spawn('sibling');
  const other = host.create();
  const foreign = await service.call(other, 'spawn_agent', { title: 'foreign', prompt: 'x' }, signal);
  const fork = host.create({ parentId: parent.id });

  await assert.rejects(service.call(parent, 'send_message', { id: archived.id, text: 'x' }, signal), /归档/);
  await assert.rejects(service.call(parent, 'send_message', { id: waiting.id, text: 'x' }, signal), /等待/);
  await assert.rejects(service.call(parent, 'send_message', { id: expired.id, text: 'x' }, signal), /失效/);
  await assert.rejects(service.call(parent, 'send_message', { id: failed.id, text: 'x' }, signal), /失效/);
  await assert.rejects(service.call(parent, 'send_message', { id: uncertain.id, text: 'x' }, signal), /核实/);
  await assert.rejects(
    service.call(parent, 'send_message', { id: foreign.id, text: 'x' }, signal),
    /本会话派发/,
  );
  await assert.rejects(
    service.call(parent, 'send_message', { id: fork.id, text: 'x' }, signal),
    /本会话派发/,
  );
  await assert.rejects(service.call(sibling, 'send_message', { id: waiting.id, text: 'x' }, signal));
  await assert.rejects(
    service.call(parent, 'send_message', { id: waiting.id, text: 'x', mode: 'invalid' }, signal),
    /发送模式无效/,
  );
});

test('list_agents reflects stopped children and stopped targets reject send_message', async (t) => {
  const { parent, service, spawn, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  await service.call(parent, 'stop_agent', { id: a.id }, signal);
  const listed = (await service.call(parent, 'list_agents', {}, signal)) as {
    agents: { id: string; title: string; status: string; active: boolean; pending: number }[];
  };
  const byId = new Map(listed.agents.map((item) => [item.id, item] as const));
  assert.equal(byId.get(a.id)!.status, 'interrupted');
  assert.equal(byId.get(a.id)!.active, false);
  assert.equal(byId.get(b.id)!.status, 'starting');
  assert.equal(byId.get(b.id)!.active, true);
  await assert.rejects(service.call(parent, 'send_message', { id: a.id, text: 'x' }, signal), /失效/);
});

test('send_message revalidates workspace, fresh child runs and plan mode before reactivating', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends } = fixture(t);
  const completed = async (title: string, entry: string) => {
    const child = await spawn(title);
    host
      .view(child.id)
      .messages.push({ role: 'assistant', id: entry, entryId: entry, at: 0, text: title + ' result' });
    settle(child);
    return child;
  };
  const linkStatus = (id: string) =>
    String(host.catalog.db.prepare('SELECT status FROM pi_delegations WHERE child=?').get(id)?.status);

  const moved = await completed('moved', 'moved-result');
  const original = parent.workspace;
  parent.workspace = '/another/workspace';
  host.catalog.save(parent);
  await assert.rejects(
    service.call(parent, 'send_message', { id: moved.id, text: 'again' }, signal),
    /工作区/,
  );
  assert.equal(moved.status, 'idle');
  assert.equal(linkStatus(moved.id), 'idle');
  parent.workspace = original;
  host.catalog.save(parent);

  const manual = await completed('manual', 'manual-first');
  manual.status = 'running';
  host.catalog.save(manual);
  await assert.rejects(
    service.call(parent, 'send_message', { id: manual.id, text: 'again' }, signal),
    /新的运行|状态/,
  );
  assert.equal(linkStatus(manual.id), 'idle');
  manual.status = 'idle';
  host.catalog.save(manual);
  host
    .view(manual.id)
    .messages.push(
      { role: 'user', id: 'new-user', entryId: 'new-user', at: 1, text: 'new work' },
      { role: 'assistant', id: 'new-answer', entryId: 'new-answer', at: 2, text: 'manual result' },
    );
  await assert.rejects(
    service.call(parent, 'send_message', { id: manual.id, text: 'again' }, signal),
    /新的运行|状态/,
  );
  assert.equal(sends.filter((item) => item.id === manual.id).length, 1);

  const planned = await completed('planned', 'planned-result');
  planned.workMode = 'plan';
  host.catalog.save(planned);
  await assert.rejects(
    service.call(parent, 'send_message', { id: planned.id, text: 'again' }, signal),
    /计划/,
  );
  assert.equal(planned.status, 'idle');
  assert.equal(linkStatus(planned.id), 'idle');

  parent.workMode = 'plan';
  await assert.rejects(
    service.call(parent, 'send_message', { id: moved.id, text: 'again' }, signal),
    /无法使用/,
  );
  parent.workMode = 'normal';
});

test('send_message revalidates delegation depth and root capacity while active followUp still works', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends, settings } = fixture(t);
  const linkStatus = (id: string) =>
    String(host.catalog.db.prepare('SELECT status FROM pi_delegations WHERE child=?').get(id)?.status);

  settings.desktop!.childDepth = 2;
  const intermediate = await spawn('level-1');
  const created = await service.call(intermediate, 'spawn_agent', { title: 'level-2', prompt: 'go' }, signal);
  const leaf = host.catalog.get(String(created.id));
  host
    .view(leaf.id)
    .messages.push({ role: 'assistant', id: 'leaf-entry', entryId: 'leaf-entry', at: 0, text: 'leaf done' });
  settle(leaf);
  settings.desktop!.childDepth = 1;
  await assert.rejects(
    service.call(intermediate, 'send_message', { id: leaf.id, text: 'again' }, signal),
    /层数/,
  );
  assert.equal(leaf.status, 'idle');
  assert.equal(linkStatus(leaf.id), 'idle');
  settings.desktop!.childDepth = 1;
  host.stop(intermediate.id);

  settings.desktop!.childLimit = 1;
  const done = await spawn('done');
  host
    .view(done.id)
    .messages.push({ role: 'assistant', id: 'done-entry', entryId: 'done-entry', at: 0, text: 'done' });
  settle(done);
  const active = await spawn('active');
  const before = sends.length;
  await assert.rejects(service.call(parent, 'send_message', { id: done.id, text: 'again' }, signal), /并发/);
  assert.equal(done.status, 'idle');
  assert.equal(linkStatus(done.id), 'idle');
  assert.equal(sends.length, before);
  await service.call(parent, 'send_message', { id: active.id, text: 'continue' }, signal);
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1)!.id, active.id);
  assert.equal(sends.at(-1)!.mode, 'followUp');
});

test('managed and nested parents keep normal followUp while list_agents stays direct and current', async (t) => {
  const { host, parent, service, spawn, settle, signal, sends, settings } = fixture(t);
  const task = host.create({ kind: 'task', taskId: 'managed' });
  const taskCreated = await service.call(
    task,
    'spawn_agent',
    { title: 'managed-child', prompt: 'go' },
    signal,
  );
  const taskChild = host.catalog.get(String(taskCreated.id));
  host
    .view(taskChild.id)
    .messages.push({ role: 'assistant', id: 'task-entry', entryId: 'task-entry', at: 0, text: 'done' });
  settle(taskChild);
  const rootChild = await spawn('root-child');

  const rootList = (await service.call(parent, 'list_agents', {}, signal)) as { agents: { id: string }[] };
  assert.ok(rootList.agents.some((item) => item.id === rootChild.id));
  assert.ok(!rootList.agents.some((item) => item.id === taskChild.id));
  const taskList = (await service.call(task, 'list_agents', {}, signal)) as { agents: { id: string }[] };
  assert.deepEqual(
    taskList.agents.map((item) => item.id),
    [taskChild.id],
  );

  const before = sends.length;
  await service.call(task, 'send_message', { id: taskChild.id, text: 'follow up' }, signal);
  assert.equal(sends.length, before + 1);
  assert.equal(sends.at(-1)!.id, taskChild.id);

  settings.desktop!.childDepth = 2;
  const nestedParent = await spawn('nested-parent');
  const nestedCreated = await service.call(
    nestedParent,
    'spawn_agent',
    { title: 'nested-child', prompt: 'go' },
    signal,
  );
  const nestedChild = host.catalog.get(String(nestedCreated.id));
  host
    .view(nestedChild.id)
    .messages.push({ role: 'assistant', id: 'nested-entry', entryId: 'nested-entry', at: 0, text: 'done' });
  settle(nestedChild);
  await service.call(nestedParent, 'send_message', { id: nestedChild.id, text: 'nested follow up' }, signal);
  assert.equal(sends.at(-1)!.id, nestedChild.id);
  const nestedList = (await service.call(nestedParent, 'list_agents', {}, signal)) as {
    agents: { id: string }[];
  };
  assert.deepEqual(
    nestedList.agents.map((item) => item.id),
    [nestedChild.id],
  );

  parent.workspace = '/different/workspace';
  host.catalog.save(parent);
  const movedList = (await service.call(parent, 'list_agents', {}, signal)) as {
    agents: { id: string }[];
  };
  assert.ok(!movedList.agents.some((item) => item.id === rootChild.id));
});

test('targeted stop keeps sibling state and unattached links cannot be messaged or listed', async (t) => {
  const { host, parent, service, spawn, signal } = fixture(t);
  const [a, b] = await Promise.all([spawn('A'), spawn('B')]);
  await service.call(parent, 'stop_agent', { id: a.id }, signal);
  assert.equal(a.status, 'interrupted');
  assert.equal(b.status, 'starting');
  const detached = await spawn('detached');
  host.catalog.db.prepare('DELETE FROM pi_delegations WHERE child=?').run(detached.id);
  await assert.rejects(
    service.call(parent, 'send_message', { id: detached.id, text: 'x' }, signal),
    /本会话派发/,
  );
  await assert.rejects(service.call(parent, 'stop_agent', { id: detached.id }, signal), /本会话派发|子任务/);
  const listed = (await service.call(parent, 'list_agents', {}, signal)) as {
    agents: { id: string; status: string; active: boolean }[];
  };
  assert.ok(!listed.agents.some((item) => item.id === detached.id));
  const stopped = listed.agents.find((item) => item.id === a.id)!;
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.active, false);
});

test('stale goal events, takeover and pending child authority never schedule another round', (t) => {
  const { service, parent, settle, sends } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('project');
  const stale = { ...parent };
  parent.goal = newGoal('next');
  service.event(parent, 'started');
  service.event(stale, 'message', goalMessage('{"status":"completed","summary":"old","evidence":"old"}'));
  service.event(stale, 'settled');
  assert.equal(sends.length, 0);
  parent.takeover = true;
  settle(parent);
  assert.equal(parent.goal.status, 'paused');
  assert.throws(() =>
    service.goals.control({
      type: 'sessionGoal',
      id: parent.id,
      version: parent.goal!.version,
      op: 'resume',
    }),
  );
  assert.equal(sends.length, 0);
});

test('goal stalls on synthetic progress, remembers old evidence and renews only for new facts', (t) => {
  const { service, parent, settle, sends } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('verify data');
  const step = (...tools: Partial<Message>[]) => {
    service.event(parent, 'started');
    for (const tool of tools) service.event(parent, 'message', goalMessage('ok', tool));
    settle(parent);
  };
  const write = { tool: 'edit', file: 'a', applied: true, beforeHash: '0', afterHash: '1' };
  step(write);
  step({ tool: 'plan', steps: ['done'] }, { tool: 'wait_agent' });
  step({ tool: 'run_shell', text: 'time 123', exitCode: 0 }, { tool: 'read', error: true });
  assert.equal(parent.goal.unchanged, 2);
  step({ ...write, afterHash: '2' });
  assert.equal(parent.goal.unchanged, 0);
  step({ ...write, entryId: 'duplicate-1', callId: 'different' });
  step({ ...write, file: 'b', applied: false }, { tool: 'web_search', resultStatus: 'empty' });
  step({ ...write, file: 'c', priorWorkspace: true }, { ...write, beforeHash: '1', afterHash: '1' });
  assert.equal(parent.goal.status, 'paused');
  assert.equal(sends.length, 6);
  assert.match(parent.goal.reason!, /没有新增/);
});

test('goal pauses on unknown or missing tool receipts, rejected calls and rate limits before accepting completion', (t) => {
  const { service, parent, settle, sends } = fixture(t);
  parent.workMode = 'goal';
  for (const [fields, reason] of [
    [{ outcome: 'unknown' }, /未核实/],
    [{ running: true, entryId: undefined }, /缺少/],
    [{ outcome: 'rejected' }, /拒绝/],
    [{ failureKind: 'rate_limited' }, /限流/],
  ] as const) {
    parent.goal = newGoal('verify data');
    service.event(parent, 'started');
    service.event(parent, 'message', goalMessage('pending', { tool: 'run_shell', ...fields }));
    service.event(
      parent,
      'message',
      goalMessage('{"status":"completed","summary":"done","evidence":"proof"}', { callId: 'other' }),
    );
    settle(parent);
    assert.equal(parent.goal.status, 'paused');
    assert.match(parent.goal.reason!, reason);
  }
  assert.equal(sends.length, 0);
});

test('goal detects varying empty tool loops and requires a new page for read progress', () => {
  const guard = new GoalProgress();
  for (let i = 0; i < 12; i++) {
    guard.observe(goalMessage('changing ' + i, { tool: 'plan', callId: 'call-' + i }));
    assert.equal(!!guard.reason, i === 11);
  }
  assert.match(guard.reason!, /连续 12 次/);
  guard.observe({ id: 'user', role: 'user', text: 'continue', at: 0 });
  assert.equal(guard.reason, undefined);
  const read = (offset: number, size: number) =>
    goalFacts(
      goalMessage(JSON.stringify({ offset, content: 'x'.repeat(size) }), {
        tool: 'read',
        file: 'proof',
        hash: 'version',
      }),
    );
  const full = read(0, 8192);
  assert.equal(full.length, 2);
  assert.ok(read(4100, 512).every((key) => full.includes(key)));
  assert.ok(!full.includes(read(8192, 512)[0]));
  assert.ok(guard.observe(goalMessage('lost', { tool: 'mcp_call', outcome: 'unknown' })));
  assert.match(guard.reason!, /未核实/);
});

test('goal approval identity survives call ID, foreground/background and MCP key order changes', (t) => {
  const { parent } = fixture(t);
  parent.workMode = 'goal';
  parent.goal = newGoal('verify');
  const request = {
    id: 'new',
    title: 'new',
    target: 'test',
    detail: 'append',
    kind: 'approval' as const,
    tool: 'run_shell',
  };
  const key = goalActionKey(parent, request);
  assert.ok(key);
  assert.equal(key, goalActionKey(parent, { ...request, id: 'two', tool: 'start_job', callId: 'other' }));
  assert.notEqual(key, goalActionKey(parent, { ...request, target: 'other' }));
  assert.equal(
    goalActionKey(parent, { ...request, tool: 'mcp_call', detail: '{"a":1,"b":2}' }),
    goalActionKey(parent, { ...request, tool: 'mcp_call', detail: '{"b":2,"a":1}' }),
  );
});

function reportingFixture(t: TestContext) {
  const f = fixture(t);
  const { host, parent, service, settle } = f;
  const reports: string[] = [];
  function consume(s: Session, id: string) {
    host.catalog.admit(s, { id, mode: 'followUp', text: 'task', status: 'queued', attachments: [] });
    host.catalog.mark(id, s.id, 'consumed');
  }
  const send = host.send;
  host.send = (input) => {
    const id = send(input);
    consume(host.catalog.get(input.id), id);
    return id;
  };
  host.extension.invalidateReports = (id) => service.reports.changed(id);
  host.reportChildren = (id, context) => {
    assert.equal(id, parent.id);
    assert.equal(parent.status, 'idle');
    assert.equal(service.reports.running(id), true);
    reports.push(context);
    parent.status = 'running';
  };
  parent.status = 'running';
  consume(parent, 'turn');
  function finish(s: Session, text: string) {
    host.view(s.id).messages.push({ id: text, entryId: text, at: 1, role: 'assistant', text });
    settle(s);
  }
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { ...f, reports, finish, flush, consume };
}

test('an idle owner gets one report for overlapping uncollected children, even after a timed out wait', async (t) => {
  const { parent, service, signal, spawn, finish, settle, flush, reports } = reportingFixture(t);
  const a = await spawn('A');
  const b = await spawn('B');
  const c = await spawn('C');
  const waiting = service.call(parent, 'wait_agent', { id: c.id }, signal);
  finish(c, 'already-read');
  assert.partialDeepStrictEqual(await waiting, { summary: 'already-read' });
  assert.partialDeepStrictEqual(
    await service.call(parent, 'wait_agent', { id: a.id, timeoutMs: 1 }, signal),
    { active: true },
  );
  settle(parent);
  finish(a, 'first-result');
  await flush();
  assert.equal(reports.length, 0);
  finish(b, 'second-result');
  await flush();
  assert.equal(reports.length, 1);
  assert.deepEqual(
    JSON.parse(reports[0]).map((m: { summary: string }) => m.summary),
    ['first-result', 'second-result'],
  );
  finish(parent, 'summary');
  settle(b);
  await flush();
  assert.equal(reports.length, 1);
  assert.partialDeepStrictEqual(await service.call(parent, 'wait_agent', { id: a.id }, signal), {
    summary: 'first-result',
  });
});

test('a completed child can be re-opened while the parent works and only the new result is reported', async (t) => {
  const { parent, service, signal, spawn, finish, settle, flush, reports } = reportingFixture(t);
  const child = await spawn('child');
  finish(child, 'obsolete');
  await flush();
  assert.equal(reports.length, 0);
  await service.call(parent, 'send_message', { id: child.id, text: 'continue' }, signal);
  finish(child, 'replacement');
  await flush();
  assert.equal(reports.length, 0);
  settle(parent);
  await flush();
  assert.equal(reports.length, 1);
  assert.match(reports[0], /replacement/);
  assert.doesNotMatch(reports[0], /obsolete/);
});

test('a successful wait racing the idle callback consumes the only report', async (t) => {
  const { parent, service, signal, spawn, finish, settle, flush, reports } = reportingFixture(t);
  const child = await spawn('child');
  const waiting = service.call(parent, 'wait_agent', { id: child.id }, signal);
  finish(child, 'answer');
  settle(parent);
  assert.partialDeepStrictEqual(await waiting, { summary: 'answer' });
  await flush();
  assert.equal(reports.length, 0);
});

for (const reason of [
  'new user input',
  'independent child input',
  'stop',
  'closed',
  'archived',
  'permission changed back',
  'workspace',
  'managed',
  'takeover',
  'goal',
  'child stopped',
  'restarted',
]) {
  test('child report cancels on ' + reason, async (t) => {
    const { host, parent, service, spawn, finish, settle, flush, reports, consume } = reportingFixture(t);
    const child = await spawn('child');
    settle(parent);
    if (reason === 'child stopped') settle(child, 'interrupted');
    else finish(child, 'answer');
    switch (reason) {
      case 'new user input':
        consume(parent, 'another-turn');
        break;
      case 'independent child input':
        consume(child, 'private-turn');
        finish(child, 'private');
        break;
      case 'stop':
        service.stopChildren(parent.id);
        break;
      case 'closed':
        service.close();
        break;
      case 'archived':
        parent.archived = true;
        break;
      case 'permission changed back':
        host.update(parent.id, { permission: 'ask' });
        host.update(parent.id, { permission: 'allPermissions' });
        break;
      case 'workspace':
        parent.workspace = host.create().workspace;
        break;
      case 'managed':
        parent.taskId = 'managed';
        break;
      case 'takeover':
        parent.takeover = true;
        break;
      case 'goal':
        parent.workMode = 'goal';
        break;
      case 'restarted': {
        service.close();
        const reopened = new Collaboration(host);
        reopened.event(child, 'settled');
        reopened.event(parent, 'settled');
        await flush();
        reopened.close();
        break;
      }
    }
    await flush();
    assert.equal(reports.length, 0);
  });
}

test('stop_agent collecting an already settled result suppresses the pending automatic report', async (t) => {
  const { parent, service, signal, spawn, finish, settle, flush, reports } = reportingFixture(t);
  const child = await spawn('child');
  finish(child, 'answer');
  assert.partialDeepStrictEqual(await service.call(parent, 'stop_agent', { id: child.id }, signal), {
    summary: 'answer',
  });
  settle(parent);
  await flush();
  assert.equal(reports.length, 0);
});

test('readFiles delegation stays narrow and the order of model profiles never changes tool schemas', async (t) => {
  const { host, parent, service, signal, settings } = fixture(t);
  const first = JSON.stringify(service.tools(parent));
  settings.profiles.unshift({ id: 'extra', model: 'extra-model', baseUrl: '', locked: false, active: false });
  assert.equal(JSON.stringify(service.tools(parent)), first);
  const spawn = (readFiles: unknown) =>
    service.call(parent, 'spawn_agent', { title: 'inventory', prompt: 'check data', readFiles }, signal);
  for (const invalid of [null, [], 1, ['a', '../other'], ['.'], ['/abs'], ['.git/config'], ['a', '']]) {
    await assert.rejects(spawn(invalid), /只读子任务/);
  }
  const { id } = await spawn(['one.txt', 'two.txt', 'one.txt']);
  assert.ok(id);
  const child = host.catalog.get(id);
  assert.deepEqual(child.readFiles, ['one.txt', 'two.txt']);
  assert.deepEqual(service.tools(child), []);
  await assert.rejects(service.call(child, 'spawn_agent', {title: 'escape', prompt: 'no'}, signal));
  parent.disabledTools = ['read'];
  await assert.rejects(spawn(['a']), /只读子任务/);
});
