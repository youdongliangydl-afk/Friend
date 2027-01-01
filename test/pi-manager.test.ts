import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { active, publicSession } from '../src/pi/catalog';
import { Coordinator } from '../src/pi/coordinator';
import { taskRunLabel } from '../src/pi/renderer/assistant-desk';
import type { WatchSource } from '../src/pi/doro-mac-types';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import type { Action, Message, Pending, Session, Settings } from '../src/pi/shared';
import { createPiTools } from '../src/pi/tools';
import { defaultWorkPermission } from '../src/pi/work-permissions';

type Send = Extract<Action, { type: 'send' }>;
const interval = { kind: 'interval', everyMinutes: 5 } as const;
const period = 5 * 60_000;

/** Real catalog, manager and scheduler with controllable worker admissions and events. */
function fixture(t: TestContext, permission: Settings['permission'] = 'ask') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-manager-')));
  const settings: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: '', active: true, locked: false }],
    permission,
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  const sends: Send[] = [];
  const recoveryReviewSends = new Set<string>();
  const origins = new Map<string, Message['taskOrigin']>();
  const contexts = new Map<string, string>();
  let userRequestId: string | undefined;
  const stops: string[] = [];
  const onEvents: { id: string; type: 'settled' | 'request' }[] = [];
  const histories = new Map<string, Message[]>();
  const requests = new Map<string, Pending[]>();
  let now = Date.now();
  let host: PiHost;
  let coordinator: Coordinator;
  const signal = new AbortController().signal;
  const messages = (id: string) => {
    if (!histories.has(id)) histories.set(id, []);
    return histories.get(id)!;
  };
  const pending = (id: string) => {
    if (!requests.has(id)) requests.set(id, []);
    return requests.get(id)!;
  };
  function event(
    id: string,
    type: 'started' | 'settled' | 'request' | 'message' | 'answer',
    detail?: Message | Pending,
  ) {
    host.extension.event!(publicSession(host.catalog.get(id)), type, detail);
  }
  function message(id: string, role: Message['role'], text: string, detail: Partial<Message> = {}) {
    const m = { id: randomUUID(), role, at: now, text, ...detail };
    messages(id).push(m);
    event(id, 'message', m);
    return m;
  }
  function settle(id: string, status: Session['status'] = 'idle', reply?: string, consumed = true,
    error = status === 'failed' ? 'fixture execution failed' : undefined) {
    const s = host.catalog.get(id);
    if (reply !== undefined) message(id, 'assistant', reply);
    if (consumed) for (const item of host.catalog.queue(id)) host.catalog.mark(item.id, id, 'consumed');
    host.catalog.interrupted(id);
    pending(id).splice(0);
    s.status = status;
    s.error = error;
    host.catalog.save(s);
    event(id, 'settled');
  }
  function start() {
    host = new PiHost(
      root,
      '',
      {
        get: () => settings,
        model() {
          throw Error('Unexpected real model request');
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    const desktop = {
      tools: () => [],
      call: async () => {
        throw Error('Unexpected browser request');
      },
    } as unknown as DesktopActions;
    coordinator = new Coordinator(
      host,
      desktop,
      () => now,
      (s, type) => onEvents.push({ id: s.id, type }),
    );
    host.currentInput = () => '每 5 分钟执行一次';
    host.currentRequestId = () => userRequestId;
    host.pending = (id) => pending(id).slice();
    host.view = (id) => ({
      session: publicSession(host.catalog.get(id)),
      messages: messages(id).slice(),
      pending: pending(id).slice(),
      queue: host.catalog.queue(id),
      delta: '',
      tools: [],
    });
    host.send = (input, context, internal, _reference, _materials, origin, coordination, recoveryReview) => {
      const s = host.catalog.get(input.id);
      const id = input.requestId ?? randomUUID();
      if (host.catalog.has(id, s.id)) return id;
      sends.push({ ...input, requestId: id });
      if (recoveryReview) recoveryReviewSends.add(id);
      origins.set(id, origin);
      if (context) contexts.set(id, context);
      if (internal) userRequestId = undefined;
      if (!active(s)) s.status = 'starting';
      host.catalog.admit(
        s,
        {
          id,
          text: input.text,
          mode: input.mode ?? settings.defaultMode,
          status: 'queued',
          attachments: [],
        },
        internal,
        coordination,
      );
      return id;
    };
    host.answer = (id, requestId, value, actor = 'user') => {
      const s = host.catalog.get(id);
      const req = pending(id).find((item) => item.id === requestId);
      if (!req) throw Error('该请求已处理或已失效');
      host.catalog.record(id, req, actor, value);
      pending(id).splice(pending(id).indexOf(req), 1);
      s.status = pending(id).length ? 'waiting' : 'running';
      host.catalog.save(s);
      event(id, 'answer', req);
    };
    host.stop = (id) => {
      stops.push(id);
      settle(id, 'interrupted', undefined, false);
    };
    const release = host.release.bind(host);
    host.release = async (id) => {
      requests.delete(id);
      await release(id);
    };
  }
  function request(id: string, req: Pending) {
    const s = host.catalog.get(id);
    pending(id).push(req);
    s.status = 'waiting';
    host.catalog.save(s);
    const decision = coordinator.manager.authorize(s, req);
    if (decision !== undefined) host.answer(id, req.id, decision, 'policy');
    else event(id, 'request', req);
  }
  function task(id: string) {
    return coordinator.snapshot().tasks.find((item) => item.id === id)!;
  }
  function call(name: string, args: Record<string, unknown> = {}) {
    const owner = host.catalog.get(coordinator.manager.ensure());
    return coordinator.manager.call(owner, name, args, signal);
  }
  async function create(args: Record<string, unknown> = {}) {
    const created = (await call(args.schedule ? 'task_schedule_new' : 'task_create', {
      ...(args.schedule ? { scheduleQuote: '每 5 分钟' } : {}),
      title: 'Fixture task',
      goal: 'Produce checked fixture report',
      ...args,
    })) as { taskId: string; sessionId: string };
    return created;
  }
  async function review(id: string, verdict: 'done' | 'failed' = 'done') {
    const evidence = (await call('task_inspect', { taskId: id })) as { runId: string };
    const result = await call('task_review', {
      taskId: id,
      runId: evidence.runId,
      verdict,
      summary: 'inspected evidence',
    });
    assert.ok('delegationReady' in result);
    return result;
  }
  async function waitForSend(id: string, minimum = 1) {
    const deadline = Date.now() + 2000;
    while (sends.filter((x) => x.id === id).length < minimum && Date.now() < deadline) await delay(20);
    const sent = sends.filter((x) => x.id === id);
    assert.ok(sent.length >= minimum, 'manager should receive an automatic task-event turn');
    return sent.at(-1)!;
  }
  start();
  t.after(async () => {
    coordinator.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    get host() {
      return host;
    },
    get coordinator() {
      return coordinator;
    },
    get manager() {
      return coordinator.manager;
    },
    get schedule() {
      return coordinator.schedule;
    },
    get now() {
      return now;
    },
    settings,
    sends,
    recoveryReviewSends,
    origins,
    contexts,
    userTurn(id?: string) {
      userRequestId = id;
    },
    stops,
    onEvents,
    messages,
    message,
    event,
    settle,
    request,
    task,
    call,
    create,
    review,
    waitForSend,
    advance(ms: number) {
      now += ms;
    },
    assistantEnabled(enabled: boolean) {
      if (!enabled) coordinator.assertAssistantCanDisable();
      settings.desktop = { ...settings.desktop, assistantEnabled: enabled };
      coordinator.assistantPreferenceChanged();
    },
    async restart() {
      coordinator.close();
      await host.close();
      start();
    },
  };
}

function writeDelivery(f: ReturnType<typeof fixture>, taskId: string, file: string, after: string) {
  const task = f.task(taskId);
  const absolute = join(task.workspace, file);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, after);
  const hash = createHash('sha256').update(after).digest('hex');
  return f.message(task.sessionId, 'tool', '已保存', { tool: 'write', applied: true, file, after, afterHash: hash, hash });
}

test('direct Work input uses the original project task at all three execution points', async (t) => {
  const h = fixture(t);
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'friend-work-admission-')));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const owner = h.host.catalog.get(h.manager.ensure());
  owner.delegationRoot = project;
  h.host.catalog.save(owner);

  for (const timing of ['running', 'idle', 'review'] as const) {
    h.userTurn(randomUUID());
    const assignment = await h.create({ title: `work-${timing}` });
    if (timing !== 'running') h.settle(assignment.sessionId, 'idle', 'PDF 和 Excel 的旧版结果');
    if (timing === 'idle') await h.review(assignment.taskId);
    const initial = h.task(assignment.taskId);
    const initialSession = h.host.catalog.get(assignment.sessionId);
    const binding = initial.projectParticipation!;
    assert.equal(binding.ownerId, owner.id);
    assert.equal(h.manager.projectParticipationCurrent(initial.id), true);
    assert.equal(initial.status, timing === 'idle' ? 'done' : timing);
    const originalTaskCount = h.coordinator.snapshot().tasks.length;
    const requestId = randomUUID();
    const revise: Send = {
      type: 'send', id: assignment.sessionId, text: '这版只做 PDF', mode: 'steer', requestId,
      workExecution: { ownerId: owner.id, sessionId: initial.sessionId, taskId: initial.id, token: binding.token },
    };
    h.manager.input(revise);
    h.manager.input(revise);

    const revised = h.task(assignment.taskId);
    assert.equal(h.coordinator.snapshot().tasks.length, originalTaskCount);
    assert.strictEqual(h.host.catalog.get(assignment.sessionId), initialSession);
    assert.equal(revised.takeover, false);
    assert.equal(revised.matterId, initial.matterId);
    assert.equal(revised.projectParticipation?.token, binding.token);
    assert.equal(revised.status, 'running');
    if (timing === 'running') assert.equal(revised.currentRunId, initial.currentRunId);
    else assert.notEqual(revised.currentRunId, initial.currentRunId);
    assert.equal(h.sends.filter((sent) => sent.requestId === requestId).length, 1);
    assert.equal(h.sends.find((sent) => sent.requestId === requestId)?.mode, 'steer');
    assert.equal(h.origins.get(requestId), undefined);
  }
});

test('project execution takeover and revocation invalidate only their live authority and survive restart', async (t) => {
  const h = fixture(t);
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'friend-work-revoke-')));
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'friend-unrelated-project-')));
  for (const path of [project, other]) t.after(() => rmSync(path, { recursive: true, force: true }));
  const owner = h.host.catalog.get(h.manager.ensure());
  // Both projects are live simultaneously. Changing a single default would
  // revoke the first project's authority before the takeover under test.
  const matters = new Map([project, other].map(workspace => [workspace, h.manager.createMatter({
    type: 'createMatter', id: owner.id, requestId: randomUUID(), title: workspace === project ? '应用' : '登录',
    goal: '', projects: [workspace], files: [], dispatch: false,
  })]));
  const assign = async (workspace: string, title: string) => {
    h.userTurn(randomUUID());
    const result = await h.create({ title, matterId: matters.get(workspace), projectIndex: 1 });
    const task = h.task(result.taskId);
    assert.equal(task.workspace, workspace);
    return { ownerId: owner.id, sessionId: task.sessionId, taskId: task.id, token: task.projectParticipation!.token };
  };
  const development = await assign(project, '开发');
  const validation = await assign(project, '测试');
  const login = await assign(other, '登录页');
  const abandoned = await assign(other, '放弃的分工');
  const send = (link: typeof development) => h.manager.input({
    type: 'send', id: link.sessionId, text: '只做 PDF', requestId: randomUUID(), workExecution: link,
  });

  h.manager.control({ type: 'task', op: 'cancel', taskId: abandoned.taskId, workExecution: abandoned });
  assert.equal(h.host.catalog.get(abandoned.sessionId).taskId, undefined);
  assert.equal(h.task(abandoned.taskId).status, 'cancelled');
  assert.throws(() => send(abandoned), /入口已失效/);

  h.manager.control({ type: 'task', op: 'takeover', taskId: development.taskId, workExecution: development });
  assert.throws(() => send(development), /入口已失效/);
  assert.deepEqual(h.stops, [abandoned.sessionId]);
  h.manager.control({ type: 'task', op: 'return', taskId: development.taskId });
  assert.throws(() => send(development), /入口已失效/);
  h.manager.revokeProjectParticipation(owner.id, { sessionId: development.sessionId });
  assert.equal(h.task(development.taskId).projectParticipation?.withdrawn, true);
  assert.equal(h.task(development.taskId).status, 'stopped');
  assert.equal(h.manager.projectParticipationCurrent(validation.taskId), true);
  assert.equal(h.manager.projectParticipationCurrent(login.taskId), true);
  assert.deepEqual(h.stops, [abandoned.sessionId, development.sessionId]);

  h.manager.revokeProjectParticipation(owner.id, { workspace: project });
  h.manager.revokeProjectParticipation(owner.id, { workspace: project });
  assert.deepEqual(h.stops, [abandoned.sessionId, development.sessionId, validation.sessionId]);
  assert.equal(h.task(login.taskId).status, 'running');
  const listed = await h.call('task_list') as { tasks: { taskId: string }[] };
  assert.deepEqual(listed.tasks.map((task) => task.taskId), [abandoned.taskId, login.taskId]);

  await h.restart();
  assert.equal(h.manager.projectParticipationCurrent(development.taskId), false);
  assert.equal(h.manager.projectParticipationCurrent(validation.taskId), false);
  assert.equal(h.task(development.taskId).status, 'stopped');
  assert.throws(() => send(validation), /协作权限已撤回/);
  const successor = await h.manager.reset(owner.id);
  assert.notEqual(successor, owner.id);
  assert.equal(h.host.catalog.get(development.sessionId).privateAssignmentHistory, true);
  assert.equal(h.host.catalog.get(login.sessionId).privateAssignmentHistory, undefined);
  assert.throws(() => send(development), /协作权限已撤回/);
});

function command(id = randomUUID(), detail = 'npm test'): Pending {
  return {
    id,
    kind: 'approval',
    title: 'Run fixture test',
    detail,
    tool: 'run_shell',
    risk: 'execute',
    target: '/workspace',
  };
}

function question(id = randomUUID()): Pending {
  return { id, kind: 'question', title: 'Clarification', detail: 'Which report?', options: ['A', 'B'] };
}

// Use real source baselines, catalog, manager and scheduler. Only the OS permission
// probe, inference and the passage of time are substituted; no real Mac app is touched.
async function triggerFixture(t: TestContext) {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const dir = join(f.host.root, 'inbox');
  mkdirSync(dir);
  const summaries: unknown[] = [];
  const isolate = () => {
    Object.assign(f.manager.mac, { ax: async () => ({ accessibility: false }) });
    f.manager.briefs.start = (...args) => { summaries.push(args); };
  };
  isolate();
  await f.manager.mac.folder.connect(owner, dir);
  const state = async () => f.manager.mac.settings({ ownerId: owner, action: 'read' });
  const link = async (taskId: string, source: WatchSource = 'folder') => {
    const choice = (await state()).triggers?.[source]?.choices.find(c => c.taskId === taskId);
    assert.ok(choice, 'only a live recurring task can be linked');
    return f.manager.mac.settings({ ownerId: owner, action: 'linkTask', link: { source, taskId, stamp: choice.stamp } });
  };
  const tick = async (ms = 60_000) => {
    f.advance(ms);
    await f.manager.mac.tick(owner);
  };
  const add = async (name = 'private-name.txt') => {
    writeFileSync(join(dir, name), 'do not forward this content');
    await tick();
    await tick();
  };
  return { f, owner, dir, state, link, tick, add, summaries, isolate };
}

const slowRule = { kind: 'interval', everyMinutes: 240 } as const;
test('Doro trigger: default brief only; explicit folder binding dispatches once, reviews and preserves cadence', async t => {
  const { f, state, link, tick, dir, add, summaries } = await triggerFixture(t);
  const { taskId, sessionId } = await f.create({ schedule: slowRule });
  await f.create({ schedule: { kind: 'once', at: f.now + 3600_000 } });
  const next = f.schedule.next(taskId);
  await add('unlinked.txt');
  assert.equal(summaries.length, 1);
  assert.equal(f.sends.length, 0);
  assert.deepEqual((await state()).triggers?.folder?.choices.map(c => c.taskId), [taskId]);
  await link(taskId);
  writeFileSync(join(dir, 'private-name.txt'), 'do not forward this content');
  await tick();
  assert.equal(f.sends.length, 0);
  await tick();
  assert.equal(f.sends.length, 1);
  const sent = f.sends[0];
  assert.equal(sent.id, sessionId);
  assert.match(sent.text, /目录变化触发.*\nProduce checked fixture report/);
  assert.doesNotMatch(JSON.stringify([sent, f.contexts.get(sent.requestId!), summaries]), /private-name|do not forward/);
  assert.equal(f.task(taskId).terminalRestriction, 'run');
  assert.equal(f.manager.authorize(f.host.catalog.get(sessionId), command()), false);
  assert.equal(f.schedule.describe(taskId)?.activeRun?.kind, 'folder');
  assert.equal(f.schedule.next(taskId), next);
  assert.match(taskRunLabel(f.task(taskId), f.task(taskId).runs[0]), /目录变化/);
  f.settle(sessionId, 'idle', '已按要求核对本期交付。');
  await f.review(taskId);
  assert.equal(f.schedule.history(taskId)[0].status, 'success');
  assert.equal(f.task(taskId).status, 'done');
  await tick();
  assert.equal(f.sends.filter(s => s.id === sessionId).length, 1);
  assert.equal(f.schedule.next(taskId), next);
});

test('Doro trigger: changes during busy briefing and task coalesce across restart; cooldown and unlink hold', async t => {
  const { f, owner, state, link, tick, add, isolate } = await triggerFixture(t);
  const { taskId, sessionId } = await f.create({ schedule: slowRule });
  await link(taskId);
  Object.defineProperty(f.manager.briefs, 'running', { get: () => true });
  await add('first.txt');
  const first = f.now;
  assert.equal(f.sends.length, 1);
  await add('second.txt');
  const pending = f.now;
  await add('third.txt');
  assert.equal((await state()).triggers?.folder?.linked?.queuedAt, pending);
  f.settle(sessionId, 'idle', '本轮已完成');
  await f.review(taskId);
  await f.restart();
  isolate();
  await tick(first + 3599999 - f.now);
  assert.equal(f.sends.filter(s => s.id === sessionId).length, 1);
  assert.equal((await state()).triggers?.folder?.linked?.queuedAt, pending);
  await tick();
  assert.equal(f.sends.filter(s => s.id === sessionId).length, 2);
  assert.equal(f.schedule.history(taskId)[0].scheduledAt, pending);
  assert.equal((await state()).triggers?.folder?.linked?.queuedAt, undefined);
  await add('fourth.txt');
  await f.manager.mac.settings({ ownerId: owner, action: 'linkTask', link: { source: 'folder', taskId: null } });
  f.settle(sessionId, 'idle', '第二次核对完成');
  await f.review(taskId);
  await tick(3600_000);
  assert.equal(f.sends.filter(s => s.id === sessionId).length, 2);
});

test('Doro trigger: pause, takeover, changed source and stale previews cannot silently rebind a task', async t => {
  const { f, owner, dir, state, link, tick, add } = await triggerFixture(t);
  const { taskId } = await f.create({ schedule: slowRule });
  const stamp = (await state()).triggers!.folder!.choices[0].stamp;
  await link(taskId);
  f.manager.control({ type: 'task', taskId, op: 'pause' });
  assert.deepEqual((await state()).triggers!.folder!.choices, []);
  f.manager.control({ type: 'task', taskId, op: 'resume' });
  assert.equal((await state()).triggers!.folder!.linked, undefined);
  await link(taskId);
  f.manager.control({ type: 'task', taskId, op: 'takeover' });
  f.manager.control({ type: 'task', taskId, op: 'return' });
  await assert.rejects(f.manager.mac.settings({ ownerId: owner, action: 'linkTask', link: { source: 'folder', taskId, stamp } }), /重新确认/);
  await link(taskId);
  renameSync(dir, dir + '-old');
  mkdirSync(dir);
  await tick();
  await add();
  assert.equal((await state()).triggers!.folder!.linked, undefined);
  assert.equal(f.sends.length, 0);
  await f.manager.mac.settings({ ownerId: owner, action: 'halt' });
  await assert.rejects(link(taskId), /恢复/);
});

test('Doro trigger: a failed status probe or simultaneous halt cannot enable an unattended run', async t => {
  const { f, owner, state, link, isolate } = await triggerFixture(t);
  const { taskId } = await f.create({ schedule: slowRule });
  const { stamp } = (await state()).triggers!.folder!.choices[0];
  const enable = () => f.manager.mac.settings({ ownerId: owner, action: 'linkTask', link: { source: 'folder', taskId, stamp } });
  Object.assign(f.manager.mac, { ax: async () => { throw Error('unavailable'); } });
  await assert.rejects(enable(), /unavailable/);
  isolate();
  assert.equal((await state()).triggers!.folder!.linked, undefined);
  const pending = enable();
  const stopping = f.manager.mac.settings({ ownerId: owner, action: 'halt' });
  await assert.rejects(pending, /重新确认/);
  await stopping;
  assert.equal((await state()).triggers!.folder!.linked, undefined);
  await assert.rejects(link(taskId), /恢复/);
});

test('Doro trigger: an interrupted extra run neither consumes a missed period nor becomes another missed period', async t => {
  const { f, link, add } = await triggerFixture(t);
  const { taskId } = await f.create({ schedule: slowRule });
  f.advance(240 * 60_000);
  for (const miss of f.schedule.tick({ recovery: 'resume' }).missed) f.manager.miss(miss);
  const misses = f.schedule.describe(taskId)!.missed;
  assert.equal(misses.length, 1);
  await link(taskId);
  await add();
  assert.equal(f.schedule.describe(taskId)?.activeRun?.kind, 'folder');
  await f.restart();
  f.coordinator.tick('startup');
  assert.deepEqual(f.schedule.describe(taskId)?.missed, misses);
  assert.equal(f.schedule.history(taskId)[0].status, 'interrupted');
});

test('assistant collaboration can pause across restart without changing task ownership, manual pauses or ordinary schedules', async (t) => {
  const f = fixture(t);
  const recurring = await f.create({ schedule: interval });
  const paused = await f.create({ schedule: interval });
  const once = await f.create({ schedule: { kind: 'once', at: f.now + period } });
  f.manager.control({ type: 'task', taskId: paused.taskId, op: 'pause' });
  const ordinary = f.host.create();
  f.coordinator.chats.act({
    type: 'chatSchedule',
    id: ordinary.id,
    op: 'save',
    config: { rule: interval, prompt: 'ordinary report' },
  });
  const initial = f.task(recurring.taskId);
  const assistantId = f.manager.id;

  f.assistantEnabled(false);
  assert.equal(f.coordinator.assistantEnabled, false);
  assert.throws(() => f.manager.ensure(), /助理协作已关闭/);
  assert.throws(
    () => f.manager.input({ type: 'send', id: recurring.sessionId, text: 'rerun' }),
    /助理协作已关闭/,
  );
  assert.throws(
    () => f.manager.control({ type: 'task', taskId: recurring.taskId, op: 'retry' }),
    /助理协作已关闭/,
  );
  assert.throws(() => f.manager.adopt(ordinary.id, 'adopt'), /助理协作已关闭/);
  const managed = f.host.catalog.get(recurring.sessionId);
  assert.equal(f.manager.managed(managed), true);
  assert.equal(f.manager.authorize(managed, command()), false);
  assert.equal(f.schedule.manual(recurring.taskId), undefined);
  assert.deepEqual(f.task(recurring.taskId), initial);

  f.advance(period);
  f.coordinator.tick();
  assert.deepEqual(
    f.sends.map((s) => s.id),
    [ordinary.id],
  );
  f.settle(ordinary.id, 'idle', 'ordinary result');
  assert.deepEqual(f.onEvents, [{ id: ordinary.id, type: 'settled' }]);
  f.coordinator.chats.act({ type: 'chatSchedule', id: ordinary.id, op: 'pause' });
  assert.equal(f.schedule.hasUpcoming(), false);
  assert.equal(f.schedule.describe(paused.taskId)?.paused, true);

  f.advance(period * 2);
  await f.restart();
  f.coordinator.tick('startup');
  assert.equal(f.coordinator.assistantEnabled, false);
  assert.equal(f.manager.id, assistantId);
  assert.equal(f.manager.managed(f.host.catalog.get(recurring.sessionId)), true);
  assert.deepEqual(
    f.sends.map((s) => s.id),
    [ordinary.id],
  );
  assert.equal(f.schedule.missHistory(recurring.taskId).length, 0);
  assert.equal(f.schedule.history(once.taskId).length, 0);

  f.advance(period);
  f.assistantEnabled(true);
  assert.equal(f.schedule.next(recurring.taskId), f.now + period);
  assert.equal(f.schedule.next(once.taskId), undefined);
  assert.equal(f.schedule.describe(paused.taskId)?.paused, true);
  assert.equal(f.coordinator.chats.list()[0].paused, true);
  assert.deepEqual(f.task(recurring.taskId).runs, initial.runs);
  f.coordinator.tick();
  assert.deepEqual(
    f.sends.map((s) => s.id),
    [ordinary.id],
  );
  f.advance(period);
  f.coordinator.tick();
  assert.deepEqual(
    f.sends.map((s) => s.id),
    [ordinary.id, recurring.sessionId],
  );
});

test('disabling cooperation rejects active and unreviewed managed work but preserves a user-controlled task', async (t) => {
  const f = fixture(t);
  const { taskId, sessionId } = await f.create();
  assert.throws(() => f.assistantEnabled(false), /仍在执行/);
  f.settle(sessionId, 'idle', 'task result');
  assert.equal(f.task(taskId).status, 'review');
  assert.throws(() => f.assistantEnabled(false), /核验/);
  await f.review(taskId);
  f.manager.control({ type: 'task', taskId, op: 'takeover' });
  f.manager.input({ type: 'send', id: sessionId, text: 'manual work' });
  const approval = command();
  f.request(sessionId, approval);
  assert.equal(f.manager.managed(f.host.catalog.get(sessionId)), false);
  const ordinary = f.host.create();
  f.manager.input({ type: 'send', id: ordinary.id, text: 'ordinary work' });
  f.assistantEnabled(false);
  assert.equal(f.task(taskId).takeover, true);
  assert.throws(() => f.manager.control({ type: 'task', taskId, op: 'return' }), /助理协作已关闭/);
  f.manager.answer({ type: 'answer', id: sessionId, requestId: approval.id, value: true });
  f.settle(sessionId, 'idle', 'manual result');
  f.settle(ordinary.id, 'idle', 'ordinary result');
  assert.equal(f.task(taskId).status, 'done');
  assert.equal(f.task(taskId).takeover, true);
  assert.deepEqual(f.onEvents.at(-1), { id: ordinary.id, type: 'settled' });
  assert.deepEqual(
    f.onEvents.filter((item) => item.id === sessionId).map((item) => item.type),
    ['settled', 'request'],
  );
  f.assistantEnabled(true);
  assert.equal(f.task(taskId).takeover, true);
});

test('queued automatic attention is suppressed through disabled startup and is not replayed on enable', async (t) => {
  const f = fixture(t);
  const { taskId, sessionId } = await f.create();
  f.settle(sessionId, 'failed');
  assert.equal(f.task(taskId).status, 'failed');
  const initial = f.task(taskId);
  const owner = f.manager.id;
  f.assistantEnabled(false);
  await delay(220);
  assert.equal(f.sends.filter((s) => s.id === owner).length, 0);
  await f.restart();
  f.coordinator.tick('startup');
  await delay(220);
  assert.equal(f.sends.filter((s) => s.id === owner).length, 0);
  f.assistantEnabled(true);
  f.manager.kick();
  await delay(220);
  assert.equal(JSON.stringify(f.task(taskId)), JSON.stringify(initial));
  await f.restart();
  f.coordinator.tick('startup');
  await delay(220);
  assert.equal(f.sends.filter((s) => s.id === owner).length, 0);
});

test('adopting an ordinary session keeps its identity, history and model and submits the new user goal', async (t) => {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const ordinary = f.host.create({ title: '已有研究' });
  f.host.update(ordinary.id, { permission: 'auto' });
  const original = f.message(ordinary.id, 'user', '原始研究要求');
  const oldFile = f.message(ordinary.id, 'tool', '已写入', {
    applied: true,
    file: 'research.md',
    after: '原资料\n',
  });
  const previous = f.message(ordinary.id, 'assistant', '已完成部分研究');
  const count = f.host.catalog.sessions.size;
  const goal = '跟进已有研究，核实尚未完成的项目';
  const id = f.manager.adopt(ordinary.id, goal);
  const bound = f.host.catalog.get(ordinary.id);
  const assignment = f.task(id);
  assert.equal(f.host.catalog.sessions.size, count);
  assert.equal(bound, ordinary);
  assert.equal(bound.taskId, id);
  assert.equal(bound.kind, 'task');
  assert.equal(bound.permission, 'ask');
  assert.equal(bound.model, 'fixture');
  assert.equal(assignment.sessionId, ordinary.id);
  assert.equal(assignment.workspace, ordinary.workspace);
  assert.equal(assignment.goal, goal);
  assert.ok(assignment.matterId && assignment.delegationId);
  assert.equal(assignment.runs.length, 1);
  assert.equal(assignment.files[0]?.version, oldFile.id);
  assert.equal(assignment.files[0]?.runId, undefined);
  assert.deepEqual(
    f.host.view(ordinary.id).messages.map((row) => row.id),
    [original.id, oldFile.id, previous.id],
  );
  const sent = f.sends.at(-1)!;
  assert.equal(sent.id, ordinary.id);
  assert.equal(sent.text, goal);
  assert.match(f.contexts.get(sent.requestId!)!, /原会话历史仍保留/);
  assert.equal(f.manager.managed(bound), true);
  assert.deepEqual(f.manager.handoffPermissions(bound), []);
  assert.equal(f.manager.authorize(bound, command()), false);
  assert.throws(() => f.manager.adopt(ordinary.id, '重复托管'), /未托管的普通会话/);

  f.settle(ordinary.id, 'idle', '已核实当前进度');
  const inspected = await f.call('task_inspect', { taskId: id });
  assert.ok(
    'deliveryFiles' in inspected && inspected.deliveryFiles?.length === 0,
    'pre-adoption files are history, not current execution evidence',
  );
  await f.review(id);
  f.manager.control({ type: 'task', taskId: id, op: 'takeover' });
  assert.equal(f.manager.managed(bound), false);
  assert.equal(f.manager.authorize(bound, command()), undefined);
  f.manager.control({ type: 'task', taskId: id, op: 'return' });
  assert.equal(f.manager.managed(bound), true);
  await f.restart();
  assert.equal(f.task(id).sessionId, ordinary.id);
  assert.equal(f.manager.managed(f.host.catalog.get(ordinary.id)), true);
  await f.manager.reset(owner);
  const detached = f.host.catalog.get(ordinary.id);
  assert.equal(detached.kind, 'chat');
  assert.equal(detached.taskId, undefined);
  assert.equal(detached.permission, 'ask');
  assert.equal(f.manager.managed(detached), false);
  assert.equal(f.host.view(detached.id).messages[0]?.id, original.id);
  assert.deepEqual(f.manager.list(), []);
});

test('adoption refuses independent schedules, uncertain input, unresolved external results and existing active or child work', async (t) => {
  const f = fixture(t);
  const scheduled = f.host.create();
  f.coordinator.chats.act({
    type: 'chatSchedule',
    id: scheduled.id,
    op: 'save',
    config: { prompt: '独立日程', rule: interval as { kind: 'interval'; everyMinutes: number } },
  });
  f.coordinator.chats.act({ type: 'chatSchedule', id: scheduled.id, op: 'pause' });
  assert.throws(() => f.manager.adopt(scheduled.id, '跟进'), /独立日程/);
  assert.equal(f.coordinator.chats.list()[0]?.paused, true);

  const uncertain = f.host.create();
  const unknownId = randomUUID();
  f.host.catalog.admit(uncertain, {
    id: unknownId,
    text: '未确认消息',
    mode: 'steer',
    status: 'queued',
    attachments: [],
  });
  f.host.catalog.mark(unknownId, uncertain.id, 'uncertain');
  assert.throws(() => f.manager.adopt(uncertain.id, '跟进'), /未确认消息/);
  const external = f.host.create();
  f.host.catalog.record(
    external.id,
    { ...command(), tool: 'mcp_call', risk: 'external', callId: randomUUID() },
    'user',
    true,
  );
  assert.throws(() => f.manager.adopt(external.id, '跟进'), /外部操作/);
  const active = f.host.create();
  f.manager.input({ type: 'send', id: active.id, text: '运行中的工作' });
  assert.throws(() => f.manager.adopt(active.id, '跟进'), /等待原会话/);
  const parent = f.host.create();
  const child = f.host.create({ parentId: parent.id });
  child.status = 'running';
  f.host.catalog.save(child);
  f.host.catalog.db.prepare('INSERT INTO pi_delegations(child,owner) VALUES(?,?)').run(child.id, parent.id);
  assert.throws(() => f.manager.adopt(child.id, '跟进'), /普通会话/);
  assert.throws(() => f.manager.adopt(parent.id, '跟进'), /子任务结束/);
  const archived = f.host.create();
  f.host.update(archived.id, { archived: true });
  assert.throws(() => f.manager.adopt(archived.id, '跟进'), /恢复归档/);
  const goalMode = f.host.create();
  f.host.update(goalMode.id, { workMode: 'goal' });
  assert.throws(() => f.manager.adopt(goalMode.id, '跟进'), /普通工作模式/);
  assert.throws(() => f.manager.adopt(uncertain.id, '  '), /文字参数/);
  assert.deepEqual(f.manager.list(), []);
  assert.equal(f.host.catalog.get(scheduled.id).kind, 'chat');
  assert.equal(f.host.catalog.get(parent.id).taskId, undefined);
});

test('failed adoption before or after admission restores ordinary authority without discarding uncertain messages', async (t) => {
  const f = fixture(t);
  const first = f.host.create(),
    second = f.host.create();
  f.host.update(first.id, { permission: 'auto' });
  f.host.update(second.id, { permission: 'auto' });
  const send = f.host.send.bind(f.host);
  f.host.send = () => {
    throw Error('启动失败');
  };
  assert.throws(() => f.manager.adopt(first.id, '跟进'), /启动失败/);
  assert.equal(first.kind, 'chat');
  assert.equal(first.status, 'idle');
  assert.equal(first.taskId, undefined);
  assert.equal(first.permission, 'auto');
  assert.equal(f.manager.managed(first), false);
  f.host.send = (...args) => {
    send(...args);
    throw Error('提交回执中断');
  };
  assert.throws(() => f.manager.adopt(second.id, '核实待办'), /提交回执中断/);
  assert.equal(second.kind, 'chat');
  assert.equal(second.taskId, undefined);
  assert.equal(second.permission, 'auto');
  assert.equal(f.manager.managed(second), false);
  assert.deepEqual(
    f.host.catalog.queue(second.id).map(({ text, status }) => ({ text, status })),
    [{ text: '核实待办', status: 'uncertain' }],
  );
  assert.deepEqual(f.manager.list(), []);
  await f.restart();
  assert.equal(f.host.catalog.get(first.id).kind, 'chat');
  assert.equal(f.host.catalog.get(second.id).taskId, undefined);
  assert.equal(f.host.catalog.queue(second.id)[0]?.status, 'uncertain');
});

test('restart rolls back an adoption whose final binding was never committed', async (t) => {
  const f = fixture(t);
  const ordinary = f.host.create();
  f.host.update(ordinary.id, { permission: 'auto' });
  const taskId = f.manager.adopt(ordinary.id, '跟进');
  const saved = f.host.catalog.db.prepare('SELECT data FROM assignments WHERE id=?').get(taskId)!;
  const partial = JSON.parse(String(saved.data));
  partial.adoptionPending = { permission: 'auto' };
  f.host.catalog.db.prepare('UPDATE assignments SET data=? WHERE id=?').run(JSON.stringify(partial), taskId);
  await f.restart();
  const restored = f.host.catalog.get(ordinary.id);
  assert.equal(restored.kind, 'chat');
  assert.equal(restored.taskId, undefined);
  assert.equal(restored.permission, 'auto');
  assert.equal(f.manager.managed(restored), false);
  assert.equal(f.host.catalog.queue(ordinary.id)[0]?.status, 'uncertain');
  assert.deepEqual(f.manager.list(), []);
});

for (const [policy, configured, expected] of [
  ['explicit per-action approval', 'ask', 'ask'],
  ['default automatic execution', defaultWorkPermission, 'allPermissions'],
] as const) {
  test(`assistant and managed assignments preserve ${policy} across restart`, async (t) => {
    const f = fixture(t, configured);
    const owner = f.manager.ensure();
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'pi-manager-project-')));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const assistant = f.host.catalog.get(owner);
    assistant.delegationRoot = project;
    f.host.catalog.save(assistant);
    const requestId = randomUUID();
    const original = f.message(owner, 'user', '核对本轮报告');
    f.host.catalog.admit(assistant, {
      id: requestId, text: original.text, mode: 'steer', status: 'queued', attachments: [],
    });
    assert.equal(f.host.catalog.mark(requestId, owner, 'consumed', original.id), true);
    f.userTurn(requestId);
    const { taskId, sessionId } = await f.create();
    f.userTurn();
    const runId = f.task(taskId).currentRunId;
    assert.ok(runId);
    const ordinary = f.host.create();
    const session = (id: string) => {
      const visible = f.coordinator.snapshot().sessions.find((s) => s.id === id);
      assert.ok(visible);
      return visible;
    };
    const verifyBinding = () => {
      assert.equal(f.manager.id, owner);
      assert.equal(f.task(taskId).sessionId, sessionId);
      assert.equal(f.task(taskId).currentRunId, runId);
      assert.equal(session(sessionId).taskId, taskId);
      assert.equal(session(owner).managed, true);
      assert.equal(session(owner).permission, expected);
      assert.equal(session(sessionId).managed, true);
      assert.equal(session(sessionId).permission, 'ask');
    };
    verifyBinding();
    assert.notEqual(session(ordinary.id).managed, true);
    assert.equal(ordinary.permission, expected);
    for (const id of [owner, sessionId]) {
      assert.throws(() => f.host.update(id, { permission: 'auto' }), /托管会话/);
    }

    // The manager issues a grant for this run. The view stays at its fallback until a real worker uses it.
    const work = f.sends.find((s) => s.id === sessionId);
    assert.ok(work?.requestId);
    assert.deepEqual(f.manager.reviewUsageBinding(f.host.catalog.get(sessionId), work.requestId), {
      owner, taskId, runId, delegationId: requestId, role: 'work',
    });
    assert.deepEqual(f.manager.toolAuthority(f.host.catalog.get(sessionId)), {
      taskId, runId, delegationId: requestId, authority: 0,
    });
    if (expected === 'ask') {
      // PiHost owns tool approval. Present a request it has withheld from automatic execution.
      const ownerApproval = command();
      const pending = f.host.pending;
      f.host.pending = (id) => id === sessionId ? [ownerApproval] : pending(id);
      try {
        await assert.rejects(f.call('task_answer', { taskId, requestId: ownerApproval.id, answer: '批准' }), /只能代答当前业务问题/);
        assert.equal(f.host.catalog.db.prepare('SELECT id FROM decisions WHERE id=?').get(ownerApproval.id), undefined);
      } finally {
        f.host.pending = pending;
      }
    }

    f.manager.control({ type: 'task', taskId, op: 'takeover' });
    assert.equal(f.task(taskId).takeover, true);
    assert.notEqual(session(sessionId).managed, true);
    assert.equal(session(sessionId).permission, 'ask');
    assert.equal(f.manager.toolAuthority(f.host.catalog.get(sessionId)), undefined);
    const approval = command();
    f.request(sessionId, approval);
    assert.equal(f.host.pending(sessionId)[0]?.id, approval.id);
    f.manager.answer({ type: 'answer', id: sessionId, requestId: approval.id, value: false });
    const decision = f.host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(approval.id);
    assert.deepEqual({ ...decision }, { actor: 'user', approved: 0 });
    f.manager.control({ type: 'task', taskId, op: 'return' });
    verifyBinding();

    f.settings.permission = configured === 'ask' ? 'allPermissions' : 'ask';
    const other = f.host.create();
    assert.equal(other.permission, f.settings.permission);
    assert.notEqual(session(other.id).managed, true);
    f.host.update(other.id, { permission: 'auto' });
    f.settle(sessionId, 'idle', 'fixture');
    await f.review(taskId);
    await f.restart();
    verifyBinding();
    assert.equal(f.host.catalog.get(ordinary.id).permission, expected);
    assert.equal(f.host.catalog.get(other.id).permission, 'auto');
  });
}

test('managed approval automatically passes every supported risk including a plan, while takeover requires a manual decision', async (t) => {
  const f = fixture(t),
    a = await f.create(),
    owner = f.manager.ensure();
  const s = f.host.catalog.get(a.sessionId),
    standalone = f.host.create();
  const approvalKinds = [
    { risk: 'execute', tool: 'run_shell' },
    { risk: 'write', tool: 'edit' },
    { risk: 'external', tool: 'mcp_call' },
    { risk: 'delete', tool: 'delete' },
    { risk: 'plan', tool: 'confirm_plan' },
  ] as const;
  for (const sessionId of [owner, s.id]) {
    for (const kind of approvalKinds) {
      const req = { ...command(), ...kind, callId: randomUUID() };
      assert.equal(f.manager.authorize(f.host.catalog.get(sessionId), req), true);
      assert.equal(f.manager.authorize(standalone, req), undefined);
      f.request(sessionId, req);
      assert.equal(f.host.view(sessionId).pending.length, 0);
      assert.equal(
        f.host.catalog.db.prepare('SELECT approved FROM decisions WHERE id=?').get(req.id)?.approved,
        1,
      );
      if (req.tool === 'mcp_call') {
        f.host.catalog.receipt(sessionId, {
          id: randomUUID(),
          callId: req.callId,
          role: 'tool',
          tool: req.tool,
          at: f.now,
          text: 'fixture confirmed external effect',
          outcome: 'ok',
        });
      }
    }
    assert.equal(f.manager.authorize(f.host.catalog.get(sessionId), question()), undefined);
  }
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'takeover' });
  assert.equal(f.manager.managed(s), false);
  for (const kind of approvalKinds) {
    const req = { ...command(), ...kind };
    assert.equal(f.manager.authorize(s, req), undefined);
    f.request(s.id, req);
    assert.ok(f.task(a.taskId).pending.some((p) => p.id === req.id));
    f.manager.answer({ type: 'answer', id: s.id, requestId: req.id, value: false });
    const decision = f.host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(req.id);
    assert.deepEqual({ ...decision }, { actor: 'user', approved: 0 });
  }
  const pendingApproval = command();
  f.request(s.id, pendingApproval);
  assert.ok(f.task(a.taskId).pending.some((p) => p.id === pendingApproval.id));
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'return' });
  assert.equal(f.manager.managed(s), true);
  assert.deepEqual(f.task(a.taskId).pending, []);
  assert.equal(
    f.host.catalog.db.prepare('SELECT approved FROM decisions WHERE id=?').get(pendingApproval.id)?.approved,
    1,
  );
  assert.throws(
    () => f.manager.answer({ type: 'answer', id: s.id, requestId: pendingApproval.id, value: false }),
    /失效/,
  );
  // A previously exposed snapshot cannot restore managed authority after cancellation.
  const staleSession = publicSession(s);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'cancel' });
  assert.equal(f.manager.managed(f.host.catalog.get(s.id)), false);
  assert.equal(f.manager.authorize(staleSession, command()), undefined);
  assert.equal(f.host.catalog.get(s.id).kind, 'chat');
});

test('user input keeps the same managed task and takeover/return does not stop or duplicate work', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const id = a.sessionId,
    run = f.task(a.taskId).runs[0];
  const input: Send = { type: 'send', id, requestId: 'fixture-user-request', text: '补充验收条件' };
  f.manager.input(input);
  f.manager.input(input);
  assert.equal(f.sends.filter((x) => x.id === id).length, 2);
  assert.equal(f.task(a.taskId).runs[0].id, run.id);
  assert.equal(f.task(a.taskId).takeover, false);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'takeover' });
  assert.equal(f.task(a.taskId).takeover, true);
  assert.equal(f.host.catalog.get(id).takeover, true);
  await assert.rejects(f.call('task_continue', { taskId: a.taskId, text: 'stale manager work' }), /接管/);
  f.manager.input({ type: 'send', id, text: 'direct user work' });
  assert.equal(f.task(a.taskId).runs[0].id, run.id);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'return' });
  assert.equal(f.task(a.taskId).takeover, false);
  assert.equal(f.host.catalog.get(id).takeover, false);
  assert.deepEqual(f.stops, []);
  assert.equal(f.sends.filter((x) => x.id === id).length, 3);
  f.settle(id, 'idle', 'Latest user-adjusted deliverable');
  assert.equal(f.task(a.taskId).status, 'review');
  await f.review(a.taskId);
  assert.equal(f.task(a.taskId).status, 'done');
});

test('same pending business question can be answered once by either user or assistant', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const id = a.sessionId,
    req = question();
  f.request(id, req);
  f.manager.answer({ type: 'answer', id, requestId: req.id, value: 'A' });
  await assert.rejects(f.call('task_answer', { taskId: a.taskId, requestId: req.id, answer: 'B' }), /失效/);
  assert.throws(() => f.manager.answer({ type: 'answer', id, requestId: req.id, value: 'B' }), /失效/);
  const second = question();
  f.request(id, second);
  await f.call('task_inspect', { taskId: a.taskId });
  await f.call('task_answer', { taskId: a.taskId, requestId: second.id, answer: 'B' });
  assert.throws(() => f.manager.answer({ type: 'answer', id, requestId: second.id, value: 'A' }), /失效/);
  const rows = f.host.catalog.db.prepare('SELECT id,actor,approved FROM decisions ORDER BY rowid').all();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { id: req.id, actor: 'user', approved: 1 },
      { id: second.id, actor: 'assistant', approved: 1 },
    ],
  );
  assert.equal(f.task(a.taskId).pending.length, 0);
});

test('a business question stays silent until the manager finds that only the user can decide', async (t) => {
  const f = fixture(t),
    task = await f.create();
  const owner = f.manager.id!;
  const decisions = new PersonalDecisionService((id) => id === f.manager.id);
  f.manager.setDecisionService(decisions);
  f.host.answerQuestionFromPanel = async (id, requestId, value) => {
    f.host.answer(id, requestId, value, 'user');
    return 'resolved';
  };
  const answerable = { ...question(), tool: 'ask_user' };
  f.request(task.sessionId, answerable);
  assert.equal(decisions.count(owner), 0);
  await f.call('task_answer', { taskId: task.taskId, requestId: answerable.id, answer: 'A' });
  assert.equal(decisions.count(owner), 0);
  const req = { ...question(), tool: 'ask_user' };
  f.request(task.sessionId, req);
  const call = { taskId: task.taskId, requestId: req.id, reason: 'missingUserFact', detail: '需要本人提供报告口径。' };
  await f.call('task_request', call);
  await f.call('task_request', call);
  const [card] = decisions.pending(owner);
  assert.equal(decisions.count(owner), 1);
  assert.equal(card.title, req.title);
  await assert.rejects(f.call('task_answer', { taskId: task.taskId, requestId: req.id, answer: 'A' }), /本人/);
  f.manager.input({ type: 'send', id: task.sessionId, mode: 'followUp', text: '下一轮再核对附件。' });
  assert.equal(decisions.pending(owner)[0].token, card.token);
  const sends = f.sends.length;
  await decisions.resolve(owner, card.id, card.token, { kind: 'supplement', text: '用发布版口径' });
  assert.equal(f.sends.length, sends, 'answering the existing request resumes the suspended tool');
  assert.equal(f.task(task.taskId).status, 'running');
  assert.equal(decisions.count(owner), 0);
  const receipt = f.host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(req.id);
  assert.deepEqual({ ...receipt }, { actor: 'user', approved: 1 });
});

test('work response, version change, or exclusion invalidates the old panel request', async (t) => {
  const f = fixture(t), task = await f.create();
  const owner = f.manager.id!;
  const decisions = new PersonalDecisionService((id) => id === f.manager.id);
  let excluded = false;
  f.manager.setDecisionService(decisions, () => excluded);
  const offer = async () => {
    const req = { ...question(), tool: 'ask_user' };
    f.request(task.sessionId, req);
    await f.call('task_request', { taskId: task.taskId, requestId: req.id, reason: 'scopeConflict', detail: '选择范围。' });
    return { req, card: decisions.pending(owner).at(-1)! };
  };
  const first = await offer();
  f.manager.answer({ type: 'answer', id: task.sessionId, requestId: first.req.id, value: 'A' });
  await assert.rejects(decisions.resolve(owner, first.card.id, first.card.token, { kind: 'reject' }), /失效/);
  const second = await offer();
  f.manager.input({ type: 'send', id: task.sessionId, mode: 'steer', text: '用新要求作答。' });
  await assert.rejects(decisions.resolve(owner, second.card.id, second.card.token, { kind: 'reject' }), /失效/);
  await assert.rejects(f.call('task_request', {
    taskId: task.taskId, requestId: second.req.id, reason: 'scopeConflict', detail: '过期。',
  }), /变化|失效/);
  const third = await offer();
  excluded = true;
  await assert.rejects(decisions.resolve(owner, third.card.id, third.card.token, { kind: 'reject' }), /失效/);
  assert.equal(decisions.count(owner), 0);
  excluded = false;
  assert.equal(decisions.count(owner), 0);
  assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS count FROM decisions').get()?.count, 1);
});

test('an unacknowledged panel response survives restart for readback of that exact worker request only', async (t) => {
  const f = fixture(t), task = await f.create();
  const owner = f.manager.id!;
  const decisions = new PersonalDecisionService((id) => id === f.manager.id);
  f.manager.setDecisionService(decisions);
  f.host.answerQuestionFromPanel = async (id, requestId, value) => {
    f.host.answer(id, requestId, value, 'user');
    return 'uncertain';
  };
  const req = { ...question(), tool: 'ask_user', callId: 'fixture-answer-delivery' };
  f.request(task.sessionId, req);
  await f.call('task_request', { taskId: task.taskId, requestId: req.id, reason: 'missingUserFact', detail: '选择口径。' });
  const [original] = decisions.pending(owner);
  assert.deepEqual(await decisions.resolve(owner, original.id, original.token, { kind: 'supplement', text: '发布版' }), {
    status: 'uncertain',
  });
  await f.restart();
  const restored = new PersonalDecisionService((id) => id === f.manager.id);
  f.manager.setDecisionService(restored);
  const [card] = restored.pending(owner);
  assert.ok(card, 'a recorded but unacknowledged response needs a visible readback after restart');
  assert.equal(card.state, 'uncertain');
  assert.notEqual(card.token, original.token);
  await assert.rejects(restored.resolve(owner, card.id, card.token, { kind: 'reject' }), /核对/);
  assert.deepEqual(await restored.check(owner, card.id, card.token), { status: 'uncertain' });
  f.message(task.sessionId, 'tool', '发布版', { tool: 'ask_user', callId: 'unrelated' });
  assert.deepEqual(await restored.check(owner, card.id, card.token), { status: 'uncertain' });
  f.message(task.sessionId, 'tool', '发布版', { tool: 'ask_user', callId: req.callId });
  assert.deepEqual(await restored.check(owner, card.id, card.token), { status: 'resolved' });
  assert.equal(restored.count(owner), 0);
  assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS count FROM decisions').get()?.count, 1);
});

test('returning a task invalidates the prior manager authority to answer a still-pending business question', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const id = a.sessionId,
    req = question();
  f.request(id, req);
  await f.call('task_inspect', { taskId: a.taskId });
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'takeover' });
  assert.equal(f.manager.managed(f.host.catalog.get(id)), false);
  await assert.rejects(f.call('task_answer', { taskId: a.taskId, requestId: req.id, answer: 'A' }), /接管/);
  // A read made while the user still owns the task does not reauthorize the manager.
  await f.call('task_inspect', { taskId: a.taskId });
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'return' });
  assert.equal(f.manager.managed(f.host.catalog.get(id)), true);
  await assert.rejects(
    f.call('task_answer', { taskId: a.taskId, requestId: req.id, answer: 'A' }),
    /task_inspect/,
  );
  assert.equal(f.task(a.taskId).pending[0].id, req.id);
  assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS count FROM decisions').get()?.count, 0);
  await f.call('task_inspect', { taskId: a.taskId });
  await f.call('task_answer', { taskId: a.taskId, requestId: req.id, answer: 'A' });
  const recorded = f.host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=?').get(req.id);
  assert.deepEqual({ ...recorded }, { actor: 'assistant', approved: 1 });
  assert.deepEqual(f.task(a.taskId).pending, []);
});

test('missed schedule survives restart, explicit retry waits for review and retains the next regular occurrence', async (t) => {
  const f = fixture(t),
    a = await f.create({ schedule: interval });
  const next = f.task(a.taskId).next!;
  assert.equal(f.sends.length, 0);
  assert.equal(f.task(a.taskId).status, 'scheduled');
  f.advance(period);
  await f.restart();
  f.coordinator.tick('startup');
  assert.equal(f.task(a.taskId).status, 'missed');
  assert.equal(f.task(a.taskId).next, next + period);
  assert.equal(f.schedule.describe(a.taskId)?.missed.length, 1);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'retry' });
  assert.equal(f.sends.at(-1)?.id, a.sessionId);
  assert.throws(() => f.manager.control({ type: 'task', taskId: a.taskId, op: 'retry' }), /重复启动/);
  f.settle(a.sessionId, 'idle', 'catch-up report');
  assert.equal(f.task(a.taskId).status, 'review');
  assert.equal(f.schedule.describe(a.taskId)?.missed.length, 1);
  await f.review(a.taskId);
  assert.equal(f.schedule.describe(a.taskId)?.missed.length, 0);
  assert.equal(f.schedule.history(a.taskId)[0].status, 'success');
  assert.equal(f.task(a.taskId).next, next + period);
});

test('duplicate callbacks must not release a scheduled claim or resubmit an old occurrence', async (t) => {
  const f = fixture(t),
    a = await f.create({ schedule: interval });
  f.advance(period);
  f.coordinator.tick();
  const run = f.schedule.describe(a.taskId)!.activeRun!;
  assert.ok(run);
  f.manager.due(run);
  assert.equal(f.sends.filter((x) => x.id === a.sessionId).length, 1);
  assert.equal(f.schedule.describe(a.taskId)?.activeRun?.id, run.id);
  f.settle(a.sessionId, 'idle', 'report');
  await f.review(a.taskId);
  f.manager.due(run);
  assert.equal(f.sends.filter((x) => x.id === a.sessionId).length, 1);
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.schedule.history(a.taskId)[0].status, 'success');
});

test('an interrupted scheduled admission remains uncertain across restart and cannot silently launch another occurrence', async (t) => {
  const f = fixture(t),
    a = await f.create({ schedule: interval });
  f.advance(period);
  f.coordinator.tick();
  const run = f.schedule.describe(a.taskId)!.activeRun!;
  const first = f.sends.at(-1)!;
  assert.equal(first.requestId, run.id);
  // No worker acknowledgment survived. The external effect may already have happened.
  f.settle(a.sessionId, 'interrupted', undefined, false);
  await f.restart();
  f.coordinator.tick('startup');
  f.manager.due(run);
  f.manager.input(first);
  assert.equal(f.sends.filter((send) => send.id === a.sessionId).length, 1);
  assert.equal(f.host.catalog.queue(a.sessionId)[0].status, 'uncertain');
  assert.equal(f.schedule.history(a.taskId)[0].status, 'interrupted');
  await assert.rejects(
    f.call('task_continue', { taskId: a.taskId, text: 'repeat earlier work' }),
    /核实|处理|待|未确认/,
  );
  f.advance(period);
  f.coordinator.tick();
  assert.equal(
    f.sends.filter((send) => send.id === a.sessionId).length,
    1,
    'next regular tick must not dispatch over an unconfirmed prior message',
  );
  assert.equal(f.schedule.describe(a.taskId)?.missed.length, 2);
  assert.throws(() => f.manager.control({ type: 'task', taskId: a.taskId, op: 'retry' }), /核实|处理|待/);
  f.host.dequeue(a.sessionId, first.requestId!);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'retry' });
  assert.equal(f.sends.filter((send) => send.id === a.sessionId).length, 2);
  assert.notEqual(f.sends.at(-1)?.requestId, first.requestId);
});

test('scheduled review correction continues the original claim, which is finalized by subsequent independent acceptance', async (t) => {
  const f = fixture(t),
    a = await f.create({ schedule: interval });
  f.advance(period);
  f.coordinator.tick();
  const run = f.schedule.describe(a.taskId)!.activeRun!;
  const next = f.task(a.taskId).next;
  f.settle(a.sessionId, 'idle', 'initial report missing a source');
  f.userTurn(undefined);
  await f.call('task_inspect', { taskId: a.taskId });
  await f.call('task_continue', { taskId: a.taskId, text: 'Verify the original source' });
  assert.equal(f.task(a.taskId).runs[0].revisionOf, run.id);
  assert.equal(f.task(a.taskId).runs[1].status, 'revised');
  const context = f.contexts.get(f.sends.filter((x) => x.id === a.sessionId).at(-1)!.requestId!)!;
  assert.match(context, /核验修订/);
  assert.match(context, /"startedRuns":1/);
  assert.match(context, /"next":/);
  assert.equal(f.schedule.describe(a.taskId)?.activeRun?.id, run.id);
  f.settle(a.sessionId, 'idle', 'corrected report with source');
  await f.review(a.taskId);
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.schedule.describe(a.taskId)?.activeRun, undefined);
  assert.equal(f.schedule.history(a.taskId)[0].status, 'success');
  assert.equal(f.task(a.taskId).next, next);
  f.advance(period);
  f.coordinator.tick();
  assert.equal(
    f.sends.filter((x) => x.id === a.sessionId).length,
    3,
    'next regular occurrence can still launch',
  );
});

test('a rejection and two corrections in automatic review keep one occurrence and its original restrictions', async (t) => {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const a = await f.create({ schedule: interval });
  f.userTurn('one-weekly-request');
  await f.call('task_run_once', { taskId: a.taskId, noTerminal: true });
  const initial = f.task(a.taskId).runs[0];
  const next = f.task(a.taskId).next;
  for (let n = 1; n <= 2; n++) {
    f.settle(a.sessionId, 'idle', 'draft ' + n);
    await f.waitForSend(owner, n);
    const previous = f.task(a.taskId).runs[0];
    if (n === 1) await f.review(a.taskId, 'failed');
    else await f.call('task_inspect', { taskId: a.taskId });
    await f.call('task_continue', { taskId: a.taskId, text: 'correct line ' + n });
    f.settle(owner, 'idle', 'correction in progress');
    const task = f.task(a.taskId);
    assert.equal(task.runs[0].revisionOf, previous.id);
    assert.equal(task.runs[1].status, 'revised');
    assert.equal(task.terminalRestriction, 'run');
    assert.equal(task.next, next);
    assert.equal(f.schedule.describe(a.taskId)?.activeRun?.id, initial.id);
    assert.equal(task.runs.filter((r) => !r.revisionOf).length, 1);
    assert.ok(task.runs.every((r) => r.delegationId === initial.delegationId && r.sessionId === a.sessionId));
  }
  f.settle(a.sessionId, 'idle', 'corrected');
  await f.waitForSend(owner, 3);
  await assert.rejects(f.call('task_continue', { taskId: a.taskId, text: 'again' }), /多次补做/);
  await f.review(a.taskId);
  f.settle(owner, 'idle', 'verified');
  assert.deepEqual(
    f.schedule.history(a.taskId).map((r) => r.status),
    ['success'],
  );
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.task(a.taskId).next, next);
});

test('an uncorrected rejection settles once and only a new user turn may reopen the task', async (t) => {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const a = await f.create({ schedule: interval });
  await f.call('task_run_once', { taskId: a.taskId, noTerminal: true });
  f.settle(a.sessionId, 'idle', 'missing sources');
  await f.waitForSend(owner);
  const decision = await f.review(a.taskId, 'failed');
  assert.equal(decision.delegationReady, true);
  f.settle(owner, 'idle', 'unresolved');
  assert.equal(f.task(a.taskId).status, 'failed');
  assert.deepEqual(
    f.schedule.history(a.taskId).map((r) => r.status),
    ['failed'],
  );
  const follow = { taskId: a.taskId, text: 'new material' };
  await assert.rejects(f.call('task_continue', follow), /用户/);
  await assert.rejects(f.call('task_run_once', { taskId: a.taskId }), /用户/);
  f.userTurn('new-user-request');
  await f.call('task_continue', follow);
  assert.equal(f.task(a.taskId).runs[0].revisionOf, undefined);
  assert.equal(f.task(a.taskId).runs[0].delegationId, 'new-user-request');
  assert.equal(f.task(a.taskId).terminalRestriction, undefined);
});

test('an interrupted automatic rejection is recovered without repeating a scheduled occurrence', async (t) => {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const a = await f.create({ schedule: interval });
  await f.call('task_run_once', { taskId: a.taskId });
  f.settle(a.sessionId, 'idle', 'rejected');
  await f.waitForSend(owner);
  await f.review(a.taskId, 'failed');
  await f.restart();
  f.coordinator.tick('startup');
  assert.equal(f.task(a.taskId).status, 'failed');
  assert.equal(f.task(a.taskId).runs.length, 1);
  assert.deepEqual(
    f.schedule.history(a.taskId).map((r) => r.status),
    ['failed'],
  );
  assert.equal(f.sends.filter((x) => x.id === a.sessionId).length, 1);
  const recovered = await f.waitForSend(owner, 2);
  const attention = JSON.parse(recovered.text.slice(recovered.text.indexOf('[', 1)))[0];
  assert.equal(attention.eventKind, 'attention');
  assert.equal(attention.lastFailure.runId, f.task(a.taskId).runs[0].id);
  assert.equal(attention.status, 'failed');
});

test('review is current-run bound; actual execution failure wakes the manager without allowing false acceptance', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const owner = f.manager.ensure();
  f.settle(a.sessionId, 'idle', 'old checked output');
  const old = f.task(a.taskId).runs[0].id;
  await assert.rejects(
    f.call('task_review', { taskId: a.taskId, runId: old, verdict: 'done', summary: 'uninspected' }),
    /task_inspect/,
  );
  await f.call('task_inspect', { taskId: a.taskId });
  f.manager.input({ type: 'send', id: a.sessionId, text: 'new requirements' });
  f.settle(a.sessionId, 'failed');
  assert.equal(f.task(a.taskId).status, 'failed');
  assert.match(f.task(a.taskId).summary, /fixture execution failed/);
  await assert.rejects(
    f.call('task_review', { taskId: a.taskId, runId: old, verdict: 'done', summary: 'stale decision' }),
    /task_inspect/,
  );
  const wake = await f.waitForSend(owner);
  assert.match(wake.text, /工作执行失败/);
  assert.match(wake.text, new RegExp(f.task(a.taskId).runs[0].id));
  assert.doesNotMatch(wake.text, /需独立核对结果并验收/);
});

test('review rejects substituted disk bytes and keeps earlier reviewed files as historical evidence', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '交付 reports/report.md';
  const { taskId, sessionId } = await f.create({ outputPaths: ['reports/report.md'] });
  const workspace = f.task(taskId).workspace;
  const path = 'reports/report.md';
  const absolute = join(workspace, path);
  mkdirSync(join(workspace, 'reports'), { recursive: true });
  const write = (after: string) => {
    writeFileSync(absolute, after);
    const hash = createHash('sha256').update(after).digest('hex');
    return f.message(sessionId, 'tool', '已保存', {
      tool: 'write', applied: true, file: path, after, afterHash: hash, hash,
    });
  };
  const prior = write('footer: draft');
  f.settle(sessionId, 'idle', '原始输出');
  const first = await f.call('task_inspect', { taskId }) as { runId: string };
  const decision = { taskId, runId: first.runId, verdict: 'done', summary: '已核对当前交付' };
  // Same size and line count, different bytes. The session's tool receipt has not changed.
  writeFileSync(absolute, 'footer: wrong');
  await assert.rejects(f.call('task_review', decision), /交付证据已变化/);
  await assert.rejects(f.review(taskId), /实际交付/);
  assert.equal(f.task(taskId).status, 'review');

  await f.call('task_continue', { taskId, text: '修复原交付' });
  const initial = write('footer: fixed');
  f.settle(sessionId, 'idle', '已修复');
  const current = await f.call('task_inspect', { taskId }) as { runId: string };
  await f.restart();
  await f.call('task_review', { ...decision, runId: current.runId });

  f.userTurn('fix-footer');
  await f.call('task_continue', { taskId, text: '重新修复第二页页脚' });
  const revised = write('footer: latest');
  f.settle(sessionId, 'idle', '已修订');
  const inspection = await f.call('task_inspect', { taskId }) as { runId: string };
  const outside = join(workspace, 'outside.md');
  writeFileSync(outside, 'footer: latest');
  rmSync(absolute);
  symlinkSync('../outside.md', absolute);
  await assert.rejects(f.call('task_review', { ...decision, runId: inspection.runId }), /交付证据已变化/);
  await assert.rejects(f.review(taskId), /实际交付/);
  assert.equal(f.task(taskId).status, 'review');
  rmSync(absolute);
  await assert.rejects(f.review(taskId), /实际交付/);
  const historical = await f.call('task_inspect', { taskId, version: initial.id }) as { file?: string };
  assert.equal(historical.file, 'footer: fixed');
  assert.equal(f.task(taskId).runs.find((run) => run.id === current.runId)?.status, 'done');
  assert.equal(f.task(taskId).files.find((file) => file.version === revised.id)?.runId, inspection.runId);
  assert.ok(f.task(taskId).files.some((file) => file.version === prior.id));
});

test('a successful run wakes the manager for evidence-backed acceptance exactly once', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const owner = f.manager.ensure();
  f.message(a.sessionId, 'user', 'current requirements');
  const result = f.message(a.sessionId, 'assistant', 'current report and evidence');
  f.settle(a.sessionId, 'idle');
  assert.equal(f.task(a.taskId).status, 'review');
  const wake = await f.waitForSend(owner);
  assert.match(wake.text, /需独立核对结果并验收/);
  assert.match(wake.text, new RegExp(f.task(a.taskId).runs[0].id));
  const inspected = (await f.call('task_inspect', { taskId: a.taskId })) as unknown as {
    runId: string;
    messages: { version: string }[];
  };
  assert.ok(inspected.messages.some((message) => message.version === result.id));
  const decision = {
    taskId: a.taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: 'verified current report',
  };
  await f.call('task_review', decision);
  await assert.rejects(f.call('task_review', decision), /task_inspect/);
  f.settle(owner, 'idle', 'Review completed');
  await delay(220);
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.sends.filter((send) => send.id === owner).length, 1);
});

async function personalReviewFixture(t: TestContext) {
  const f = fixture(t);
  const owner = f.manager.ensure();
  const requestId = randomUUID();
  f.host.catalog.admit(f.host.catalog.get(owner), {
    id:requestId, text:'核对本轮报告', mode:'steer', status:'queued', attachments:[],
  });
  const original = f.message(owner, 'user', '核对本轮报告');
  f.host.catalog.mark(requestId, owner, 'consumed', original.id);
  f.host.currentUserEntryId = id => id === owner && f.host.currentRequestId(owner) === requestId ? original.id : undefined;
  f.host.currentInput = id => id === owner && f.host.currentRequestId(owner) === requestId ? original.text : undefined;
  f.userTurn(requestId);
  const task = await f.create();
  f.userTurn();
  const work = f.sends.find(send => send.id === task.sessionId)!;
  const entry = f.message(task.sessionId,'user',work.text,{taskOrigin:'assistant'});
  f.host.catalog.mark(work.requestId!,task.sessionId,'consumed',entry.id);
  const decisions = new PersonalDecisionService(id => id === f.manager.id);
  f.manager.setDecisionService(decisions);
  const reports = () => f.manager.personalFeedback(publicSession(f.host.catalog.get(owner)))!.reports;
  return {f,owner,task,decisions,reports};
}

test('two proven review transport failures create one durable panel decision and resume only the same inspection', async (t) => {
  const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
  f.host.readOnlyReview = (id,request) => f.host.catalog.internal(request,id);
  f.settle(task.sessionId,'idle','本轮真实结果');
  await f.waitForSend(owner);
  f.settle(owner,'failed',undefined,true,'Connection error.');
  assert.equal(decisions.count(owner),0);
  const second = await f.waitForSend(owner,2);
  assert.ok(f.recoveryReviewSends.has(second.requestId!));
  f.settle(owner,'failed',undefined,true,'fetch failed');
  const [old] = decisions.pending(owner);
  assert.ok(old);
  assert.equal(decisions.count(owner),1);
  assert.equal(f.host.catalog.get(owner).error, undefined);
  assert.equal(f.task(task.taskId).status,'review');
  assert.deepEqual(reports(),[]);
  const run = f.task(task.taskId).runs[0].id;

  await f.restart();
  const restored = new PersonalDecisionService(id => id === f.manager.id);
  f.manager.setDecisionService(restored);
  const [card] = restored.pending(owner);
  assert.ok(card);
  assert.notEqual(card.token,old.token);
  await assert.rejects(restored.resolve(owner,old.id,old.token,{kind:'choice',choiceId:'inspect'}),/失效/);
  await restored.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'inspect'});
  await assert.rejects(restored.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'inspect'}),/失效/);
  const resumed = await f.waitForSend(owner,3);
  assert.ok(f.recoveryReviewSends.has(resumed.requestId!));
  await assert.rejects(f.call('task_continue',{taskId:task.taskId,text:'重做'}),/仅限核验/);
  await assert.rejects(f.call('task_create',{title:'另派',goal:'重做'}),/仅限核验/);
  await assert.rejects(f.call('task_review',{taskId:task.taskId,runId:run,verdict:'done',summary:'未核对'}),/task_inspect/);
  await f.review(task.taskId);
  f.settle(owner,'idle');
  assert.equal(f.sends.filter(send => send.id === task.sessionId).length,1);
  assert.equal(f.task(task.taskId).runs[0].id,run);
  assert.equal(f.task(task.taskId).status,'done');
  assert.equal(restored.count(owner),0);
  assert.equal(reports().length,1);
  assert.equal(reports()[0].items[0].runId,run);
});

test('transport during the final check offers preserve-and-finish without treating provisional review as a terminal result', async (t) => {
  const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
  f.host.readOnlyReview = (_owner,_request,includeVerdict) => includeVerdict === true;
  writeDelivery(f,task.taskId,'report.md','已生成的草案');
  f.settle(task.sessionId,'idle','草案待核对');
  await f.waitForSend(owner);
  await f.review(task.taskId,'failed');
  f.settle(owner,'failed',undefined,true,'502 Bad Gateway');
  const [card] = decisions.pending(owner);
  assert.ok(card);
  assert.equal(f.task(task.taskId).status,'review');
  assert.deepEqual(reports(),[]);
  await decisions.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'finish'});
  await delay(220);
  assert.equal(f.task(task.taskId).status,'failed');
  assert.equal(decisions.count(owner),0);
  assert.equal(reports().length,1);
  assert.match(reports()[0].items[0].summary,/尚未通过验收/);
  assert.deepEqual(reports()[0].items[0].effects,[{path:'report.md',kind:'write'}]);
  assert.deepEqual(reports()[0].items[0].files,[]);
  assert.equal(f.sends.length,2);
  f.manager.kick();
  await delay(220);
  assert.equal(reports().length,1);
});

test('an unaccepted review admission creates a durable blocker and an earlier Work outcome remains available', async (t) => {
  const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
  const send = f.host.send.bind(f.host);
  f.host.send = (...args: Parameters<PiHost['send']>) => {
    if (args[0].id === owner) throw Error('请先解锁模型');
    return send(...args);
  };
  f.settle(task.sessionId,'idle','待核对交付');
  await delay(220);
  const [card] = decisions.pending(owner);
  assert.ok(card);
  assert.match(card.detail,/模型.*设置/);
  assert.doesNotMatch(card.detail, /解锁/);
  assert.equal(f.sends.length,1);
  assert.deepEqual(reports(),[]);
  f.host.send = send;
  await decisions.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'inspect'});
  const dispatched = await f.waitForSend(owner);
  f.settle(owner,'interrupted',undefined,true,'助理会话未接收本次核验请求。');
  // A late negative receipt from this already settled command cannot create another card.
  f.host.extension.coordinationRejected?.(publicSession(f.host.catalog.get(owner)),dispatched.requestId!);
  assert.equal(decisions.count(owner),1);
  assert.equal(f.task(task.taskId).status,'review');
  assert.equal(f.sends.filter(s => s.id === task.sessionId).length,1);
});

test('the worker’s negative receipt is bound to the dispatched review and a Work correction invalidates its card', async (t) => {
  const {f,owner,task,decisions} = await personalReviewFixture(t);
  f.settle(task.sessionId,'idle','旧版本交付');
  const dispatch = await f.waitForSend(owner);
  const session = f.host.catalog.get(owner);
  session.status = 'interrupted';
  session.error = '助理会话未接收本次核验请求。';
  f.host.catalog.save(session);
  f.host.extension.coordinationRejected?.(publicSession(session),randomUUID());
  assert.equal(decisions.count(owner),0);
  f.host.extension.coordinationRejected?.(publicSession(session),dispatch.requestId!);
  const [card] = decisions.pending(owner);
  assert.ok(card);
  assert.match(card.detail,/接收核验|会话连接/);
  f.manager.input({ type:'send', id:task.sessionId, text:'请按新的口径检查' });
  await assert.rejects(decisions.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'finish'}),/失效/);
  assert.equal(decisions.count(owner),0);
  assert.equal(f.task(task.taskId).status,'running');
});

test('a newly uncertain Work result prevents queued read-only verification and an excluded task invalidates its card', async (t) => {
  const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
  let excluded = false;
  f.manager.setDecisionService(decisions,(_owner,session) => excluded && session === task.sessionId);
  f.settle(task.sessionId,'idle','等待核验的交付');
  const first = await f.waitForSend(owner);
  f.host.extension.coordinationRejected?.(publicSession(f.host.catalog.get(owner)),first.requestId!);
  // The real host settles a rejected coordination that never started.
  f.settle(owner,'idle');
  const [card] = decisions.pending(owner);
  assert.ok(card);
  await decisions.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'inspect'});
  f.message(task.sessionId,'tool','写入回执不明',{tool:'edit',outcome:'unknown'});
  await delay(220);
  const [restored] = decisions.pending(owner);
  assert.ok(restored);
  assert.notEqual(restored.token,card.token);
  await assert.rejects(decisions.resolve(owner,restored.id,restored.token,{kind:'choice',choiceId:'finish'}),/待核实/);
  assert.deepEqual(reports(),[]);
  assert.equal(f.sends.filter(s => s.id === owner).length,1);
  excluded = true;
  assert.equal(decisions.count(owner),0);
  await assert.rejects(decisions.resolve(owner,restored.id,restored.token,{kind:'choice',choiceId:'inspect'}),/失效/);
  assert.equal(f.task(task.taskId).status,'review');
});

test('real Work failure keeps its terminal receipt after a separate Personal connection failure', async (t) => {
  const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
  f.host.readOnlyReview = () => true;
  f.settle(task.sessionId,'failed');
  await f.waitForSend(owner);
  f.settle(owner,'failed',undefined,true,'Connection error.');
  assert.equal(decisions.count(owner),0);
  assert.equal(reports().length,1);
  assert.match(reports()[0].items[0].summary,/fixture execution failed/);
  assert.equal(reports()[0].items[0].status,'failed');
});

test('no automatic repeat or infrastructure decision for model omissions, manual stop, or unknown Work effects', async (t) => {
  for (const kind of ['omission','user-stop','unknown'] as const) {
    const {f,owner,task,decisions,reports} = await personalReviewFixture(t);
    f.host.readOnlyReview = () => true;
    if (kind === 'unknown') f.message(task.sessionId,'tool','尚不可核实',{tool:'run_shell',outcome:'unknown'});
    f.settle(task.sessionId,'idle','候选等待核验');
    await f.waitForSend(owner);
    if (kind === 'omission') f.settle(owner,'idle','没有提交核验');
    else if (kind === 'user-stop') f.settle(owner,'interrupted',undefined,true,'已停止');
    else f.settle(owner,'failed',undefined,true,'ECONNRESET');
    await delay(220);
    assert.equal(decisions.count(owner),0,kind);
    assert.deepEqual(reports(),[],kind);
    assert.equal(f.sends.filter(s => s.id === owner).length,1,kind);
    assert.equal(f.sends.filter(s => s.id === task.sessionId).length,1,kind);
    if (kind === 'unknown') assert.throws(
      () => f.manager.control({ type:'task', taskId:task.taskId, op:'reviewAgain' }), /待确认/,
    );
  }
});

test('an unfinished background wake cannot answer questions after a newer wake replaces it in the same run', async (t) => {
  const f = fixture(t);
  f.userTurn('dispatch-turn');
  const a = await f.create();
  const owner = f.manager.ensure();
  const id = a.sessionId;
  const first = question();
  f.request(id, first);
  const wake1 = await f.waitForSend(owner);
  assert.match(wake1.text, /需要澄清/);
  // A second business question arrives in the same run and replaces the pending wake.
  const second = question();
  f.request(id, second);
  assert.deepEqual(
    f.task(a.taskId).pending.map((p) => p.id),
    [first.id, second.id],
  );
  await f.call('task_inspect', { taskId: a.taskId });
  for (const req of [first, second]) {
    await assert.rejects(
      f.call('task_answer', { taskId: a.taskId, requestId: req.id, answer: 'A' }),
      /过期|task_inspect/,
    );
  }
  assert.deepEqual(
    f.task(a.taskId).pending.map((p) => p.id),
    [first.id, second.id],
  );
  assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS count FROM decisions').get()?.count, 0);
  assert.equal(f.sends.filter((send) => send.id === owner).length, 1);

  // Once the old wake settles, the replacement wake can answer both questions consecutively.
  f.settle(owner, 'idle', '旧唤醒处理结束');
  const wake2 = await f.waitForSend(owner, 2);
  assert.match(wake2.text, /需要澄清/);
  await f.call('task_inspect', { taskId: a.taskId });
  await f.call('task_answer', { taskId: a.taskId, requestId: first.id, answer: 'A' });
  await f.call('task_answer', { taskId: a.taskId, requestId: second.id, answer: 'B' });
  assert.deepEqual(f.task(a.taskId).pending, []);
  assert.equal(f.task(a.taskId).status, 'running');
  const decisions = f.host.catalog.db
    .prepare('SELECT id, actor, approved FROM decisions ORDER BY rowid')
    .all();
  assert.deepEqual(
    decisions.map((row) => ({ ...row })),
    [
      { id: first.id, actor: 'assistant', approved: 1 },
      { id: second.id, actor: 'assistant', approved: 1 },
    ],
  );
  assert.equal(f.sends.filter((send) => send.id === owner).length, 2);
});

test('ordinary and managed weekly report evidence contains exactly this week’s three items and their original line numbers', async (t) => {
  const f = fixture(t);
  const source =
    [
      '工作记录',
      '上周 | 完成 | 历史事项',
      '本周 | 完成 | 核对数据',
      '备注：保留原始记录',
      '本周 | 待办 | 整理附录',
      '本周 | 完成 | 验证结果',
      '下周 | 待办 | 未来计划',
    ].join('\n') + '\n';
  const ordinary = f.host.create();
  const task = await f.create({ title: '本周周报', goal: '从 weekly.txt 核对本周完成和待办事项，附原行号' });
  f.manager.input({ type: 'send', id: ordinary.id, text: '从 weekly.txt 核对本周完成和待办事项，附原行号' });
  type Match = { path: string; line: number; text: string };
  async function collect(id: string) {
    const workspace = f.host.catalog.get(id).workspace;
    writeFileSync(join(workspace, 'weekly.txt'), source);
    const grep = createPiTools({ workspace }).find((tool) => tool.name === 'grep')!;
    const result = await grep.execute(
      randomUUID(),
      { path: '.', query: '本周' },
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(result.isError, false);
    assert.equal(result.content[0].type, 'text');
    const raw = (result.content[0] as { text: string }).text;
    const data = JSON.parse(raw) as { matches: Match[]; truncated: boolean };
    assert.equal(data.truncated, false);
    assert.deepEqual(data.matches, [
      { path: 'weekly.txt', line: 3, text: '本周 | 完成 | 核对数据' },
      { path: 'weekly.txt', line: 5, text: '本周 | 待办 | 整理附录' },
      { path: 'weekly.txt', line: 6, text: '本周 | 完成 | 验证结果' },
    ]);
    const record = f.message(id, 'tool', raw, { tool: 'grep' });
    return { data, record };
  }
  const ordinaryEvidence = await collect(ordinary.id);
  assert.equal(f.host.view(ordinary.id).messages.at(-1)?.id, ordinaryEvidence.record.id);
  const managed = await collect(task.sessionId);
  f.settle(task.sessionId, 'idle', '已核对本周三项工作记录');
  const detail = await f.call('task_inspect', { taskId: task.taskId });
  assert.ok('messages' in detail && Array.isArray(detail.messages));
  const inspected = detail.messages.find((message) => message.version === managed.record.id);
  assert.equal(inspected?.tool, 'grep');
  const evidence = JSON.parse(inspected!.text) as { matches: Match[] };
  assert.deepEqual(evidence.matches, ordinaryEvidence.data.matches);
  assert.equal(evidence.matches.filter((item) => item.text.split(' | ')[1] === '完成').length, 2);
  assert.equal(evidence.matches.filter((item) => item.text.split(' | ')[1] === '待办').length, 1);
});

test('a new run without its own assistant output must not reuse a prior successful turn as current evidence', async (t) => {
  const f = fixture(t),
    a = await f.create();
  f.settle(a.sessionId, 'idle', 'old output');
  await f.review(a.taskId);
  f.manager.input({ type: 'send', id: a.sessionId, text: 'new request' });
  f.message(a.sessionId, 'user', 'new request');
  f.settle(a.sessionId, 'idle');
  assert.equal(f.task(a.taskId).status, 'failed');
  assert.notEqual(f.task(a.taskId).summary, 'old output');
  const inspected = (await f.call('task_inspect', { taskId: a.taskId })) as { runId: string };
  await assert.rejects(
    f.call('task_review', {
      taskId: a.taskId,
      runId: inspected.runId,
      verdict: 'done',
      summary: 'old output',
    }),
    /task_inspect/,
  );
});

test('an unconsumed newer user input cannot be silently accepted as if the prior task result satisfied it', async (t) => {
  const f = fixture(t),
    a = await f.create();
  const first = f.sends.at(-1)!;
  f.host.catalog.mark(first.requestId!, a.sessionId, 'consumed');
  f.message(a.sessionId, 'user', first.text);
  f.message(a.sessionId, 'assistant', 'original deliverable');
  const newer = 'new-user-requirement';
  f.manager.input({
    type: 'send',
    id: a.sessionId,
    requestId: newer,
    text: 'also verify source details',
    mode: 'followUp',
  });
  f.settle(a.sessionId, 'idle', undefined, false);
  assert.deepEqual(
    f.host.catalog.queue(a.sessionId).map((item) => ({ id: item.id, status: item.status })),
    [{ id: newer, status: 'uncertain' }],
  );
  const run = (await f.call('task_inspect', { taskId: a.taskId })) as { runId: string };
  await assert.rejects(
    f.call('task_review', {
      taskId: a.taskId,
      runId: run.runId,
      verdict: 'done',
      summary: 'original deliverable',
    }),
  );
  await assert.rejects(
    f.call('task_continue', { taskId: a.taskId, text: 'retry the original work' }),
    /核实|处理|待|未确认/,
  );
  assert.ok(['failed', 'stopped'].includes(f.task(a.taskId).status));
});

test('reset drops assignments and pending wake, rejects late old manager work and preserves ordinary conversations', async (t) => {
  const f = fixture(t),
    a = await f.create({ schedule: interval, runNow: true });
  const owner = f.manager.ensure(),
    oldOwner = publicSession(f.host.catalog.get(owner));
  const oldTask = publicSession(f.host.catalog.get(a.sessionId));
  const chat = f.host.create({ title: 'ordinary fixture' });
  f.message(chat.id, 'user', 'private fixture conversation');
  f.coordinator.chats.act({
    type: 'chatSchedule',
    id: chat.id,
    op: 'save',
    config: { prompt: 'fixture reminder', rule: interval as { kind: 'interval'; everyMinutes: number } },
  });
  f.message(a.sessionId, 'assistant', 'existing material');
  f.request(a.sessionId, {
    id: randomUUID(),
    kind: 'question',
    title: 'Clarification',
    detail: 'Which report?',
  });
  const release = f.host.release.bind(f.host);
  let unblock!: () => void;
  const barrier = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  f.host.release = async (id) => {
    await barrier;
    await release(id);
  };
  const resetting = f.manager.reset(owner);
  let replacement: string;
  try {
    f.manager.event(oldTask, 'settled');
    await assert.rejects(
      f.manager.call(
        oldOwner,
        'task_create',
        { title: 'stale', goal: 'forbidden' },
        new AbortController().signal,
      ),
      /初始化/,
    );
    assert.equal(f.manager.authorize(oldTask, command()), undefined);
  } finally {
    unblock();
    replacement = await resetting;
  }
  assert.notEqual(replacement, owner);
  assert.equal(f.host.catalog.sessions.has(owner), false);
  assert.equal(f.host.catalog.get(a.sessionId).kind, 'chat');
  assert.equal(f.host.catalog.get(a.sessionId).taskId, undefined);
  assert.equal(f.host.catalog.get(a.sessionId).permission, 'ask');
  assert.equal(f.manager.managed(f.host.catalog.get(a.sessionId)), false);
  assert.equal(f.host.view(a.sessionId).messages.at(-1)?.text, 'existing material');
  assert.equal(f.host.view(a.sessionId).pending.length, 0);
  assert.deepEqual(f.coordinator.snapshot().tasks, []);
  assert.equal(f.schedule.describe(a.taskId), undefined);
  assert.equal(f.host.view(chat.id).messages[0].text, 'private fixture conversation');
  assert.equal(f.coordinator.chats.list()[0].sessionId, chat.id);
  f.manager.event(oldTask, 'settled');
  await assert.rejects(
    f.manager.call(
      oldOwner,
      'task_create',
      { title: 'stale', goal: 'forbidden' },
      new AbortController().signal,
    ),
    /不允许/,
  );
  assert.deepEqual(f.coordinator.snapshot().tasks, []);
  f.manager.input({ type: 'send', id: chat.id, text: 'still usable' });
  assert.equal(f.sends.at(-1)?.id, chat.id);
  await delay(220);
  assert.equal(
    f.sends.some((send) => send.id === replacement),
    false,
  );
});

test('schedule-level command restrictions survive restart and stay local to managed work', async (t) => {
  const f = fixture(t);
  const a = await f.create({ schedule: interval, noTerminal: true });
  assert.equal(f.task(a.taskId).terminalRestriction, 'task');
  await f.restart();
  await f.call('task_run_once', { taskId: a.taskId, noTerminal: false });
  const session = f.host.catalog.get(a.sessionId);
  const context = f.contexts.get(f.sends.at(-1)!.requestId!)!;
  assert.match(context, /实际执行日期（本地）为 \d{4}-\d{2}-\d{2}/);
  assert.match(context, /禁用终端/);
  assert.equal(f.manager.authorize(session, command()), false);
  assert.equal(f.manager.authorize(session, { ...command(), tool: 'write', risk: 'write' }), true);
  assert.equal(f.manager.authorize(f.host.catalog.get(f.manager.ensure()), command()), true);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'takeover' });
  assert.equal(f.manager.authorize(session, command()), undefined);
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'return' });
  assert.equal(f.manager.authorize(session, command()), false);
  assert.equal(f.task(a.taskId).terminalRestriction, 'task');
});

test('task inspection distinguishes built-in receipts, command attempts, excerpt limits and a fresh run', async (t) => {
  const f = fixture(t);
  const a = await f.create({ noTerminal: true });
  const emit = (tool: string, extra: Partial<Message> = {}) =>
    f.message(a.sessionId, 'tool', 'details', { tool, ...extra });
  emit('list');
  emit('grep');
  emit('grep', { error: true });
  emit('run_shell', { error: true });
  emit('write', { running: true });
  for (let i = 0; i < 17; i++) f.message(a.sessionId, 'assistant', 'run_shell is a tool name, not a call');
  emit('academic_search', {
    resultStatus: 'matched',
    sources: Array.from({ length: 10 }, (_, index) => ({
      title: String(index),
      url: 'https://example.org/' + index,
    })),
  });
  emit('fetch_url', { httpStatus: 200, truncated: true });
  f.settle(a.sessionId, 'idle', 'ready');
  const summary = f.task(a.taskId).runs[0].activity!;
  assert.deepEqual(
    summary.map((x) => [x.tool, x.category, x.count, x.failed]),
    [
      ['list', '内置文件读取', 1, 0],
      ['grep', '内置文件检索', 2, 1],
      ['run_shell', '终端命令', 1, 1],
      ['academic_search', '内置联网检索', 1, 0],
      ['fetch_url', '内置网页读取', 1, 0],
    ],
  );
  const inspected = (await f.call('task_inspect', { taskId: a.taskId })) as unknown as {
    activity: unknown;
    messagesOmitted: number;
    messages: (Message & { sourceCount?: number })[];
  };
  assert.equal(inspected.messages.length, 16);
  assert.ok(inspected.messagesOmitted > 0);
  assert.deepEqual(inspected.activity, summary);
  const search = inspected.messages.find((m) => m.tool === 'academic_search')!;
  assert.equal(search.sourceCount, 10);
  assert.equal(search.sources?.length, 8);
  assert.equal(search.httpStatus, undefined);
  assert.equal(inspected.messages.find((m) => m.tool === 'fetch_url')?.httpStatus, 200);
  await f.call('task_continue', { taskId: a.taskId, text: 'review the new material' });
  emit('read');
  f.settle(a.sessionId, 'idle', 'verified');
  assert.deepEqual(
    f.task(a.taskId).runs[0].activity?.map((x) => x.tool),
    ['read'],
  );
  assert.deepEqual(f.task(a.taskId).runs[1].activity, summary);
});

test('review can read the captured page past the message preview without confusing preview and network truncation', async (t) => {
  const f = fixture(t);
  const a = await f.create();
  const taskId = a.taskId;
  const body = 'A'.repeat(15999) + '🌲结尾的核验原文';
  const first = f.message(a.sessionId, 'tool', body, {
    tool: 'fetch_url',
    httpStatus: 200,
    truncated: false,
  });
  for (let n = 0; n < 17; n++) f.message(a.sessionId, 'tool', 'file ' + n, { tool: 'read' });
  const second = f.message(a.sessionId, 'tool', '摘要末尾仍被来源截断', {
    tool: 'fetch_url',
    httpStatus: 200,
    truncated: true,
  });
  f.message(a.sessionId, 'tool', '请求失败', { tool: 'fetch_url', error: true });
  f.settle(a.sessionId, 'idle', '核验摘要');
  const inspect = async (args: Record<string, unknown> = {}) => {
    const outcome = (await f.call('task_inspect', { taskId, ...args })) as unknown as {
      webReceipt?: { version: string; sourceTruncated?: boolean; nextOffset?: number; text: string };
      webVersions: { version: string }[];
    };
    assert.ok('webReceipt' in outcome && outcome.webReceipt);
    return outcome;
  };
  const recent = await inspect();
  assert.equal(recent.webReceipt?.version, second.id);
  assert.equal(recent.webReceipt?.sourceTruncated, true);
  assert.equal(recent.webReceipt?.nextOffset, undefined);
  assert.deepEqual(
    recent.webVersions.map((v) => v.version),
    [first.id, second.id],
  );
  const start = (await inspect({ webVersion: first.id })).webReceipt!;
  assert.equal(start.sourceTruncated, false);
  assert.equal(start.nextOffset, 16000);
  assert.ok(start.text.endsWith('🌲'));
  const end = (await inspect({ webVersion: first.id, webOffset: start.nextOffset })).webReceipt!;
  assert.equal(start.text + end.text, body);
  assert.equal(end.nextOffset, undefined);
  await assert.rejects(inspect({ webOffset: 1 }), /版本/);
  await assert.rejects(inspect({ webVersion: first.id, webOffset: -1 }), /位置/);
  await assert.rejects(inspect({ webVersion: first.id, webOffset: body.length + 5 }), /位置/);
  const b = await f.create({ title: '另一个任务' });
  await assert.rejects(f.call('task_inspect', { taskId: b.taskId, webVersion: first.id }), /网页/);
  await f.call('task_continue', { taskId, text: '重新核对' });
  await assert.rejects(inspect({ webVersion: first.id }), /网页/);
});

test('long Unicode web receipts paginate by codepoints across three or more pages and bind continuations to task and version', async (t) => {
  const f = fixture(t);
  const a = await f.create();
  const taskId = a.taskId;
  const body = '核验🌲é\u0301'.repeat(8000);
  const chars = Array.from(body);
  assert.equal(chars.length, 40000);
  const version = f.message(a.sessionId, 'tool', body, {
    tool: 'fetch_url',
    httpStatus: 200,
    truncated: false,
  }).id;
  const other = f.message(a.sessionId, 'tool', '另一版本🌲短网页', {
    tool: 'fetch_url',
    httpStatus: 200,
    truncated: false,
  }).id;
  f.settle(a.sessionId, 'idle', '长网页已读取');
  type Receipt = {
    version: string;
    offset: number;
    nextOffset?: number;
    text: string;
    sourceTruncated?: boolean;
    totalChars: number;
    remainingChars: number;
    hasMore: boolean;
    continuation?: { taskId: string; webVersion: string; webOffset: number };
  };
  const inspect = async (args: Record<string, unknown> = {}) => {
    const outcome = (await f.call('task_inspect', { taskId, ...args })) as unknown as {
      webReceipt?: Receipt;
    };
    assert.ok(outcome.webReceipt);
    return outcome.webReceipt;
  };
  const pages: Receipt[] = [];
  let next: Record<string, unknown> = { webVersion: version };
  for (;;) {
    const page = await inspect(next);
    pages.push(page);
    const pageChars = Array.from(page.text).length;
    assert.ok(pageChars > 0 && pageChars <= 16000);
    assert.equal(page.version, version);
    assert.equal(page.sourceTruncated, false);
    assert.equal(page.totalChars, chars.length);
    assert.equal(page.remainingChars, chars.length - page.offset - pageChars);
    assert.equal(page.hasMore, page.remainingChars > 0);
    if (page.hasMore) {
      assert.equal(page.nextOffset, page.offset + pageChars);
      assert.deepEqual(page.continuation, {
        taskId,
        webVersion: version,
        webOffset: page.nextOffset,
      });
      next = { webVersion: page.continuation!.webVersion, webOffset: page.continuation!.webOffset };
    } else {
      assert.equal(page.nextOffset, undefined);
      assert.equal(page.continuation, undefined);
      assert.equal(page.remainingChars, 0);
      assert.equal(page.offset + pageChars, chars.length);
      break;
    }
  }
  assert.ok(pages.length >= 3);
  assert.equal(pages[0].text.length > 16000, true);
  pages.slice(0, -1).forEach((page) => assert.equal(Array.from(page.text).length, 16000));
  pages
    .slice(1)
    .forEach((page, index) =>
      assert.equal(page.offset, pages[index].offset + Array.from(pages[index].text).length),
    );
  assert.equal(pages.map((page) => page.text).join(''), body);
  assert.equal(
    pages.reduce((sum, page) => sum + Array.from(page.text).length, 0),
    chars.length,
  );
  await assert.rejects(inspect({ webVersion: version, webOffset: chars.length }), /位置/);
  await assert.rejects(inspect({ webVersion: version, webOffset: 1.5 }), /位置/);
  await assert.rejects(inspect({ webVersion: 'missing-version', webOffset: 0 }), /网页/);
  await assert.rejects(inspect({ webVersion: other, webOffset: 16000 }), /位置/);
  const b = await f.create({ title: '另一个长网页任务' });
  const continuation = pages[0].continuation!;
  await assert.rejects(
    f.call('task_inspect', {
      taskId: b.taskId,
      webVersion: continuation.webVersion,
      webOffset: continuation.webOffset,
    }),
    /网页/,
  );
});

test('model-declared output paths stay bound to the current execution and its review corrections', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '每 5 分钟交付 reports/plan.md 以及 notes.md，保持文件名不变。';
  f.userTurn('weekly');
  const expected = ['reports/plan.md', 'notes.md'];
  const a = await f.create({ schedule: interval, outputPaths: expected });
  const { taskId, sessionId } = a;
  const next = f.task(taskId).next;
  f.userTurn('run-now');
  await f.call('task_run_once', { taskId });
  assert.match(f.contexts.get(f.sends.at(-1)!.requestId!)!, /reports\/plan\.md/);
  const write = (file: string) => writeDelivery(f, taskId, file, '校验');
  write('reports/20261223-plan.md');
  write('notes.md');
  f.settle(sessionId, 'idle', '已经交付');
  f.userTurn();
  const inspect = async () =>
    (await f.call('task_inspect', { taskId })) as { missingOutputPaths?: string[]; outputPaths?: string[] };
  assert.deepEqual((await inspect()).missingOutputPaths, ['reports/plan.md']);
  await assert.rejects(f.review(taskId), /尚未按指定路径交付/);
  assert.equal(f.task(taskId).status, 'review');
  await f.call('task_continue', { taskId, text: '按指定路径保存' });
  write('reports/plan.md');
  f.settle(sessionId, 'idle', '已补齐');
  assert.deepEqual((await inspect()).missingOutputPaths, []);
  await f.review(taskId);
  assert.equal(f.task(taskId).next, next);
  assert.equal(f.task(taskId).status, 'done');
  f.userTurn('follow-up');
  await f.call('task_continue', { taskId, text: '只读回答一个问题' });
  f.settle(sessionId, 'idle', '已回答');
  assert.equal((await inspect()).outputPaths, undefined);
  await f.review(taskId);
  f.advance(period);
  f.coordinator.tick();
  f.settle(sessionId, 'idle', '这次没写文件');
  assert.deepEqual((await inspect()).missingOutputPaths, expected);
  await assert.rejects(f.review(taskId), /尚未按指定路径交付/);
  await f.review(taskId, 'failed');
});
test('assignments reject invented/traversing exact targets and never infer a path from a prompt', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '检查 input.md，禁止写入 ../other.md 或 /a.md';
  for (const path of ['not-provided.md', '../other.md', '/a.md'])
    await assert.rejects(f.create({ outputPaths: [path] }), /outputPaths/);
  assert.equal(f.coordinator.snapshot().tasks.length, 0);
  const a = await f.create({ goal: '检查 input.md' });
  f.settle(a.sessionId, 'idle', '仅回答');
  await f.review(a.taskId);
  assert.equal(f.task(a.taskId).status, 'done');
});
test('same user turn keeps declared output paths, noTerminal and revision chain through review corrections', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '每 5 分钟写入 ./reports/é.md。';
  f.userTurn('run-now');
  const a = await f.create({ schedule: interval, outputPaths: ['./reports/é.md'] });
  const { taskId, sessionId } = a;
  assert.deepEqual((a as { outputPaths?: string[] }).outputPaths, ['reports/é.md']);
  await f.call('task_run_once', { taskId, noTerminal: true });
  assert.equal(f.task(taskId).terminalRestriction, 'run');
  const first = f.task(taskId).runs[0].id;
  const write = (file: string) => writeDelivery(f, taskId, file, '校验');
  type Inspect = { missingOutputPaths?: string[]; outputPaths?: string[] };
  const inspect = async () => (await f.call('task_inspect', { taskId })) as Inspect;
  write('reports/sub/é.md');
  f.settle(sessionId, 'idle', '已写入子目录');
  assert.deepEqual((await inspect()).missingOutputPaths, ['reports/é.md']);
  await assert.rejects(f.review(taskId), /尚未按指定路径交付/);
  assert.equal(f.task(taskId).status, 'review');
  await f.call('task_continue', { taskId, text: '请写到指定路径' });
  assert.equal(f.task(taskId).terminalRestriction, 'run');
  assert.deepEqual((await inspect()).outputPaths, ['reports/é.md']);
  assert.equal(f.task(taskId).runs[0].revisionOf, first);
  write('other/é.md');
  f.settle(sessionId, 'idle', '已写入其它目录');
  assert.deepEqual((await inspect()).missingOutputPaths, ['reports/é.md']);
  await assert.rejects(f.review(taskId), /尚未按指定路径交付/);
  await f.call('task_continue', { taskId, text: '按指定路径保存' });
  assert.deepEqual((await inspect()).outputPaths, ['reports/é.md']);
  write('reports/e\u0301.md');
  f.settle(sessionId, 'idle', '已补齐');
  assert.deepEqual((await inspect()).missingOutputPaths, []);
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');
});
test('a one-off supplement is delivered to the existing session without changing its regular instructions', async (t) => {
  const f = fixture(t);
  const a = await f.create({ schedule: interval });
  const taskId = a.taskId;
  const next = f.task(taskId).next;
  const instructions = '本次报告单独注明执行日期。';
  f.userTurn('extra-run');
  await f.call('task_run_once', { taskId, instructions, noTerminal: true });
  assert.equal(f.sends.at(-1)?.id, a.sessionId);
  assert.ok(f.sends.at(-1)?.text.includes(instructions));
  assert.ok(!f.task(taskId).goal.includes(instructions));
  assert.equal(f.task(taskId).next, next);
  f.settle(a.sessionId, 'idle', '核对完毕');
  await f.review(taskId);
  f.advance(period);
  f.coordinator.tick();
  const scheduled = f.sends.filter((r) => r.id === a.sessionId).at(-1)!;
  assert.ok(!scheduled.text.includes(instructions));
  assert.equal(f.task(taskId).runs[0].kind, 'scheduled');
});

test('one-run restriction includes the revision and expires before the next scheduled run', async (t) => {
  const f = fixture(t);
  const a = await f.create({ schedule: interval });
  await f.call('task_run_once', { taskId: a.taskId, noTerminal: true });
  const session = f.host.catalog.get(a.sessionId);
  assert.equal(f.task(a.taskId).terminalRestriction, 'run');
  f.settle(a.sessionId, 'idle', 'initial report');
  await f.call('task_inspect', { taskId: a.taskId });
  await f.call('task_continue', { taskId: a.taskId, text: 'verify' });
  assert.equal(f.manager.authorize(session, command()), false);
  f.settle(a.sessionId, 'idle', 'corrected');
  await f.review(a.taskId);
  f.advance(period);
  f.coordinator.tick();
  assert.equal(f.task(a.taskId).runs[0].kind, 'scheduled');
  assert.equal(f.task(a.taskId).terminalRestriction, undefined);
  assert.equal(f.manager.authorize(session, command()), true);
});

test('assignment defaults bind once per new Pi session and survive restart without changing scheduled work', async (t) => {
  const f = fixture(t);
  const id = f.manager.ensure();
  const binding = { profileId: 'worker', model: 'weekly', choice: 'low' };
  f.settings.profiles.push({
    id: 'worker',
    model: 'weekly',
    active: false,
    locked: false,
    baseUrl: '',
    thinkingMode: 'reasoning-effort',
  });
  f.host.config.model = (profileId) => ({
    model: profileId === 'worker' ? 'weekly' : 'fixture',
    apiKey: 'fixture',
    baseUrl: '',
    thinkingMode: 'reasoning-effort',
  });
  const set = (selected: Session['assignmentModel'] | null) =>
    f.manager.setAssignmentModel({ type: 'assignmentModel', id, binding: selected });
  assert.throws(() => set({ ...binding, model: 'renamed' }), /变更/);
  assert.throws(() => set({ ...binding, choice: 'invalid' }), /思考/);
  set(binding);
  const scheduled = await f.create({ schedule: interval });
  const original = f.task(scheduled.taskId).next;
  assert.equal(f.host.catalog.get(scheduled.sessionId).profileId, 'worker');
  assert.equal(f.host.catalog.get(scheduled.sessionId).thinkingChoice, 'low');
  const override = await f.create({ schedule: interval, profileId: 'fixture' });
  assert.equal(f.host.catalog.get(override.sessionId).profileId, 'fixture');
  await f.restart();
  assert.deepEqual(f.host.catalog.get(id).assignmentModel, binding);
  const worker = f.settings.profiles.find((p) => p.id === 'worker')!;
  worker.unlocking = true;
  await assert.rejects(f.create({ schedule: interval }), /任务模型正在恢复，请稍后再试/);
  worker.unlocking = false;
  worker.locked = true;
  await assert.rejects(f.create({ schedule: interval }), /任务模型暂不可用.*模型设置/);
  assert.equal(f.manager.list().length, 2);
  set(null);
  const next = await f.create({ schedule: interval });
  assert.equal(f.host.catalog.get(next.sessionId).profileId, 'fixture');
  assert.equal(f.host.catalog.get(scheduled.sessionId).profileId, 'worker');
  assert.equal(f.task(scheduled.taskId).next, original);
});

test('the model can run a scheduled assignment once without creating another task, changing project, or shifting the next occurrence', async (t) => {
  const f = fixture(t);
  const owner = f.host.catalog.get(f.manager.ensure());
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'friend-scheduled-project-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const project = f.host.create({ workspace });
  owner.delegationRoot = project.workspace;
  f.host.catalog.save(owner);
  // The schedule keeps its independent matter grant when the default is removed.
  const matterId = f.manager.createMatter({ type: 'createMatter', id: owner.id, requestId: randomUUID(),
    title: '每周记录', goal: '', projects: [project.workspace], files: [], dispatch: false });
  const a = await f.create({ schedule: interval, matterId, projectIndex: 1 });
  const next = f.task(a.taskId).next;
  f.manager.revokeProjectSelection(owner.id, project.workspace, 'default');
  owner.delegationRoot = undefined;
  f.host.catalog.save(owner);
  assert.equal(f.task(a.taskId).workspace, project.workspace);
  await f.call('task_run_once', { taskId: a.taskId });
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.sends.at(-1)?.id, a.sessionId);
  await assert.rejects(f.call('task_run_once', { taskId: a.taskId }), /重复启动/);
  f.settle(a.sessionId, 'idle', 'report');
  await f.review(a.taskId);
  assert.equal(f.task(a.taskId).next, next);
  assert.equal(f.schedule.history(a.taskId)[0].status, 'success');
  assert.equal(f.task(a.taskId).runs.length, 1);
  await assert.rejects(
    f.call('task_create', { title: 'missing', goal: 'data', profileId: 'locked' }),
    /任务模型暂不可用.*模型设置/,
  );
});

test('a default-only schedule cannot use an old grant or create a manual run after removal and re-grant', async t => {
  const f = fixture(t);
  const owner = f.host.catalog.get(f.manager.ensure());
  const project = f.host.create();
  owner.delegationRoot = project.workspace;
  f.host.catalog.save(owner);
  const a = await f.create({ schedule: interval });
  const next = f.task(a.taskId).next;
  const blocked = async () => {
    const session = f.host.catalog.get(a.sessionId);
    await assert.rejects(f.call('task_run_once', { taskId: a.taskId }), /项目授权/);
    assert.equal(f.manager.authorize(session, command()), false);
    assert.equal(f.manager.canPublishProject(session, true, ['new.txt']), false);
    assert.equal(f.schedule.describe(a.taskId)?.activeRun, undefined);
    assert.equal(f.task(a.taskId).next, next);
    assert.equal(f.task(a.taskId).runs.length, 0);
    assert.equal(f.sends.length, 0);
  };
  f.manager.revokeProjectSelection(owner.id, project.workspace, 'default');
  owner.delegationRoot = undefined;
  f.host.catalog.save(owner);
  await blocked();
  owner.delegationRoot = project.workspace;
  f.host.catalog.save(owner);
  await f.restart();
  await blocked();
});


test('immediate assignments cannot smuggle a schedule and scheduled tasks need a current user instruction', async (t) => {
  const f = fixture(t);
  const args = { title: 'single delivery', goal: 'write weekly report', schedule: interval, runNow: true };
  await assert.rejects(f.call('task_create', args), /日程/);
  await assert.rejects(f.call('task_schedule_new', { ...args, scheduleQuote: 'tomorrow' }), /原文/);
  assert.equal(f.manager.list().length, 0);
  const ordinary = await f.create();
  await assert.rejects(
    f.call('task_schedule', { taskId: ordinary.taskId, schedule: interval, scheduleQuote: 'tomorrow' }),
    /原文/,
  );
  assert.equal(f.task(ordinary.taskId).next, undefined);
  assert.equal(f.task(ordinary.taskId).schedule, undefined);
  f.host.currentInput = () => undefined;
  await assert.rejects(f.call('task_schedule_new', { ...args, scheduleQuote: '每 5 分钟' }), /原文/);
});

test('same-turn matter identity, separate same-name matters and explicit continuation survive restart', async (t) => {
  const f = fixture(t);
  f.userTurn('user-round-1');
  const a = await f.create({ title: '青叶交接', topic: '青叶' });
  const b = await f.create({ title: '青叶提醒', topic: '青叶' });
  assert.equal(f.task(a.taskId).matterId, f.task(b.taskId).matterId);
  assert.equal(f.task(a.taskId).delegationId, 'user-round-1');
  assert.equal(f.task(b.taskId).delegationId, 'user-round-1');
  f.userTurn('user-round-2');
  const c = await f.create({ title: '另一件青叶工作', topic: '青叶' });
  assert.notEqual(f.task(a.taskId).matterId, f.task(c.taskId).matterId);
  assert.notEqual(f.task(a.taskId).delegationId, f.task(c.taskId).delegationId);
  const owner = f.manager.ensure();
  const matterId = f.task(a.taskId).matterId;
  f.manager.input({ type: 'send', id: owner, text: '检查整个事项', matterId, requestId: 'matter-reference' });
  const context = f.contexts.get('matter-reference')!;
  const selectedMatter = JSON.parse(context.slice(context.indexOf('{'))).selectedMatter;
  assert.equal(selectedMatter.matterId, matterId);
  assert.deepEqual(
    selectedMatter.tasks.map((x: { taskId: string }) => x.taskId),
    [a.taskId, b.taskId],
  );
  assert.throws(
    () => f.manager.input({ type: 'send', id: owner, text: '检查', matterId, taskId: c.taskId }),
    /请选择/,
  );
  f.settle(owner, 'idle', '已收到');
  f.settle(a.sessionId, 'idle', '原交接');
  f.message(a.sessionId, 'tool', '交接文件', { applied: true, file: 'handoff.md' });
  f.settle(b.sessionId, 'idle', '原提醒');
  f.message(b.sessionId, 'tool', '提醒文件', { applied: true, file: 'reminder.md' });
  await f.review(a.taskId);
  await f.review(b.taskId);
  f.settle(c.sessionId, 'idle', '另一件事项');
  await f.review(c.taskId);
  f.userTurn('user-round-3');
  f.manager.input({
    type: 'send',
    id: owner,
    text: '只修改提醒',
    taskId: b.taskId,
    requestId: 'task-reference',
  });
  await f.call('task_continue', { taskId: b.taskId, text: '修改提醒' });
  assert.equal(f.task(b.taskId).matterId, matterId);
  assert.equal(f.task(b.taskId).delegationId, 'user-round-3');
  assert.equal(f.task(b.taskId).sessionId, b.sessionId);
  assert.deepEqual(
    f.task(b.taskId).runs.map((x) => x.delegationId),
    ['user-round-3', 'user-round-1'],
  );
  assert.equal(f.task(a.taskId).runs.length, 1);
  f.message(b.sessionId, 'tool', '新提醒文件', { applied: true, file: 'reminder.md' });
  f.settle(b.sessionId, 'idle', '新提醒');
  await f.review(b.taskId);
  f.settle(owner, 'idle', '已修改');
  f.userTurn('user-round-4');
  const d = await f.create({ title: '追加资料', topic: '不同表述', matterId });
  assert.equal(f.task(d.taskId).matterId, matterId);
  assert.equal(f.task(d.taskId).topic, '青叶');
  f.settle(d.sessionId, 'idle', '追加内容');
  await f.review(d.taskId);
  await f.restart();
  assert.equal(f.task(a.taskId).matterId, matterId);
  assert.equal(f.task(b.taskId).files.length, 2);
  assert.equal(f.task(a.taskId).files.length, 1);
  assert.notEqual(f.task(c.taskId).matterId, matterId);
  assert.equal(f.task(d.taskId).matterId, matterId);
});

test('one grouped review arrives after independently completed tasks; unchanged return and restart do not repeat it', async (t) => {
  const f = fixture(t);
  f.userTurn('parallel-round');
  const a = await f.create({ title: '交接', topic: '青叶' });
  const b = await f.create({ title: '提醒', topic: '青叶' });
  const owner = f.manager.ensure();
  f.settle(a.sessionId, 'idle', '交接已完成');
  await delay(220);
  assert.equal(
    f.sends.filter((x) => x.id === owner).length,
    0,
    'a lone success does not wake a partial report',
  );
  f.settle(b.sessionId, 'idle', '提醒已完成');
  const sent = await f.waitForSend(owner);
  const payload = JSON.parse(sent.text.slice(sent.text.indexOf('[', 1)));
  assert.equal(payload.length, 2);
  assert.ok(
    payload.every(
      (e: { eventKind: string; delegationId: string; batchReadyForReview: boolean }) =>
        e.eventKind === 'review' && e.delegationId === 'parallel-round' && e.batchReadyForReview,
    ),
  );
  assert.equal((await f.review(a.taskId)).delegationReady, false);
  assert.equal((await f.review(b.taskId)).delegationReady, true);
  f.settle(owner, 'idle', '两项交付均已验收');
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'takeover' });
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'return' });
  f.event(a.sessionId, 'settled');
  await f.restart();
  f.coordinator.tick('startup');
  await delay(220);
  assert.equal(f.sends.filter((x) => x.id === owner).length, 1);
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.task(b.taskId).status, 'done');
});

test('real failure bypasses the batch barrier, and the surviving result later remains part of the consolidated conclusion', async (t) => {
  const f = fixture(t);
  f.userTurn('failure-round');
  const failed = await f.create({ title: '失败任务', topic: '批次' });
  const success = await f.create({ title: '独立交付', topic: '批次' });
  const owner = f.manager.ensure();
  f.settle(failed.sessionId, 'failed');
  const early = await f.waitForSend(owner);
  const earlyEvents = JSON.parse(early.text.slice(early.text.indexOf('[', 1)));
  assert.deepEqual(
    earlyEvents.map((e: { taskId: string; eventKind: string; batchReadyForReview: boolean }) => [
      e.taskId,
      e.eventKind,
      e.batchReadyForReview,
    ]),
    [[failed.taskId, 'attention', false]],
  );
  f.settle(owner, 'idle', '失败项已说明');
  f.settle(success.sessionId, 'idle', '可核对的交付');
  const final = await f.waitForSend(owner, 2);
  const finalEvents = JSON.parse(final.text.slice(final.text.indexOf('[', 1)));
  assert.deepEqual(
    finalEvents.map((e: { taskId: string; eventKind: string }) => [e.taskId, e.eventKind]),
    [
      [success.taskId, 'review'],
      [failed.taskId, 'context'],
    ],
  );
  const failedContext = finalEvents.find((row: { taskId: string }) => row.taskId === failed.taskId);
  assert.equal(failedContext.lastFailure.runId, f.task(failed.taskId).runs[0].id);
  assert.equal(failedContext.successfulToday, false);
  assert.match(failedContext.summary, /fixture execution failed/);
  assert.equal((await f.review(success.taskId)).delegationReady, true);
  assert.equal(f.task(failed.taskId).status, 'failed');
  f.settle(owner, 'idle', '部分交付成功，失败项仍保留');
  await delay(220);
  assert.equal(f.sends.filter((x) => x.id === owner).length, 2);
});

test('interrupted manager review resumes only the review after restart, without repeating the work', async (t) => {
  const f = fixture(t);
  const worker = await f.create();
  const manager = f.manager.ensure();
  f.settle(worker.sessionId, 'idle', 'verified data');
  await f.waitForSend(manager);
  f.settle(manager, 'failed');
  assert.equal(f.task(worker.taskId).reviewInterrupted, true);
  await f.restart();
  f.coordinator.tick('startup');
  assert.equal(f.task(worker.taskId).reviewInterrupted, true);
  const op = { type: 'task', taskId: worker.taskId, op: 'reviewAgain' } as const;
  f.manager.control(op);
  assert.throws(() => f.manager.control(op), /没有可恢复/);
  const manual = await f.waitForSend(manager, 2);
  assert.ok(f.recoveryReviewSends.has(manual.requestId!));
  assert.equal(f.sends.filter((s) => s.id === worker.sessionId).length, 1);
  // A legacy visible review is still in the queue before the worker consumes it.
  await assert.rejects(f.call('task_inspect', {taskId:worker.taskId}), /已变化/);
  f.host.catalog.mark(manual.requestId!, manager, 'consumed');
  await assert.rejects(f.call('task_continue', {taskId:worker.taskId, text:'重做'}), /仅限核验/);
  await f.review(worker.taskId);
  f.settle(manager, 'idle', '一份核对结果');
  assert.equal(f.task(worker.taskId).runs.length, 1);
  assert.equal(f.task(worker.taskId).status, 'done');
});

test('taking control of one task does not block review of its managed sibling', async (t) => {
  const f = fixture(t);
  f.userTurn('two-jobs');
  const a = await f.create({ title: 'A' }),
    b = await f.create({ title: 'B' });
  f.manager.control({ type: 'task', taskId: b.taskId, op: 'takeover' });
  f.settle(a.sessionId, 'idle', 'ready');
  const event = await f.waitForSend(f.manager.ensure());
  const rows = JSON.parse(event.text.slice(event.text.indexOf('[', 1)));
  assert.equal(rows.find((r: { taskId: string }) => r.taskId === b.taskId).eventKind, 'context');
  assert.equal(rows.find((r: { taskId: string }) => r.taskId === a.taskId).eventKind, 'review');
  await f.review(a.taskId);
  assert.equal(f.task(a.taskId).status, 'done');
  assert.equal(f.task(b.taskId).takeover, true);
});

async function inspectCurrent(f: ReturnType<typeof fixture>, taskId: string) {
  const result: unknown = await f.call('task_inspect', { taskId });
  assert.ok(result && typeof result === 'object' && 'messages' in result && Array.isArray(result.messages));
  assert.ok(
    'runId' in result &&
      typeof result.runId === 'string' &&
      'deliveryFiles' in result &&
      Array.isArray(result.deliveryFiles),
  );
  return result as {
    runId: string;
    currentRequest?: { origin: string; text: string; truncated: boolean };
    messages: { version: string; taskOrigin?: string }[];
    deliveryFiles: { path: string }[];
    missingOutputPaths?: string[];
    outputPaths?: string[];
    webReceipt?: unknown;
    webVersions?: { version: string }[];
  };
}

test('a direct user read-only follow-up inspects its own request without inheriting prior delivery requirements', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '首轮请生成 reports/report.md。';
  f.userTurn('initial-delivery');
  const a = await f.create({ outputPaths: ['reports/report.md'] });
  const { taskId, sessionId } = a;
  const goal = f.task(taskId).goal;
  f.message(sessionId, 'user', goal, { taskOrigin: 'assistant' });
  writeDelivery(f, taskId, 'reports/report.md', '首轮报告内容');
  f.settle(sessionId, 'idle', '已按指定路径交付。');
  const first = await inspectCurrent(f, taskId);
  assert.deepEqual(first.missingOutputPaths, []);
  assert.equal(first.deliveryFiles?.length, 1);
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');

  const followUp = '只读追问：请根据刚才的报告说明主要结论，不要修改或新建任何文件。';
  f.userTurn('readonly-follow-up');
  f.manager.input({ type: 'send', id: sessionId, requestId: 'readonly-follow-up', text: followUp });
  const userMessage = f.message(sessionId, 'user', followUp);
  f.message(sessionId, 'tool', '首轮报告内容', { tool: 'read', file: 'reports/report.md' });
  f.message(sessionId, 'assistant', '主要结论如下，未修改任何文件。');
  f.settle(sessionId, 'idle', '只读回答完成。');
  const inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest?.origin, 'user');
  assert.equal(inspected.currentRequest?.text, followUp);
  assert.notEqual(inspected.currentRequest?.text, goal);
  assert.equal(inspected.currentRequest?.truncated, false);
  assert.deepEqual(inspected.deliveryFiles, []);
  assert.equal(inspected.missingOutputPaths, undefined);
  assert.equal(inspected.outputPaths, undefined);
  const userEntry = inspected.messages.find((m) => m.version === userMessage.id);
  assert.equal(userEntry?.taskOrigin, 'user');
  await f.call('task_review', {
    taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: '本轮为只读追问，已回答问题且没有新的交付文件。',
  });
  assert.equal(f.task(taskId).status, 'done');
});

test('a genuinely unmet direct user follow-up still fails only through an explicit failed review', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '首轮请生成 reports/report.md。';
  f.userTurn('initial-delivery');
  const a = await f.create({ outputPaths: ['reports/report.md'] });
  const { taskId, sessionId } = a;
  writeDelivery(f, taskId, 'reports/report.md', '首轮报告内容');
  f.settle(sessionId, 'idle', '已按指定路径交付。');
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');

  const followUp = '请只读检查 reports/quarter.md 并告诉我本季结果。';
  f.userTurn('unmet-follow-up');
  f.manager.input({ type: 'send', id: sessionId, requestId: 'unmet-follow-up', text: followUp });
  f.message(sessionId, 'user', followUp);
  f.message(sessionId, 'tool', '无法打开该文件', { tool: 'read', file: 'reports/quarter.md', error: true });
  f.message(sessionId, 'assistant', '读取失败，无法核对本季结果。');
  f.settle(sessionId, 'idle', '未能核对。');
  const inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest?.origin, 'user');
  assert.equal(inspected.currentRequest?.text, followUp);
  assert.equal(inspected.currentRequest?.truncated, false);
  assert.deepEqual(inspected.deliveryFiles, []);
  assert.equal(inspected.missingOutputPaths, undefined);
  await f.call('task_review', {
    taskId,
    runId: inspected.runId,
    verdict: 'failed',
    summary: '未能读取用户指定的文件，无法核验本季结果。',
  });
  assert.equal(f.task(taskId).status, 'failed');
});

test('messages keep their origin and assistant, scheduled or retry messages never become the current request', async (t) => {
  const f = fixture(t);
  const a = await f.create({ schedule: interval });
  const { taskId, sessionId } = a;
  f.advance(period);
  f.coordinator.tick();
  const scheduledText = f.sends.filter((x) => x.id === sessionId).at(-1)!.text;
  const scheduled = f.message(sessionId, 'user', scheduledText, { taskOrigin: 'scheduled' });
  f.settle(sessionId, 'idle', '本期已完成。');
  let inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest, undefined);
  assert.equal(inspected.messages.find((m) => m.version === scheduled.id)?.taskOrigin, 'scheduled');
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');

  f.userTurn('retry-turn');
  await f.call('task_run_once', { taskId });
  const retryText = f.sends.filter((x) => x.id === sessionId).at(-1)!.text;
  const retried = f.message(sessionId, 'user', retryText, { taskOrigin: 'retry' });
  f.settle(sessionId, 'idle', '补做已完成。');
  inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest, undefined);
  assert.equal(inspected.messages.find((m) => m.version === retried.id)?.taskOrigin, 'retry');
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');

  const assistant = await f.create();
  const seeded = f.message(assistant.sessionId, 'user', 'Produce checked fixture report', {
    taskOrigin: 'assistant',
  });
  f.settle(assistant.sessionId, 'idle', '已处理。');
  const assistantInspect = await inspectCurrent(f, assistant.taskId);
  assert.equal(assistantInspect.currentRequest, undefined);
  assert.equal(assistantInspect.messages.find((m) => m.version === seeded.id)?.taskOrigin, 'assistant');
});

async function staleWakeScenario(t: TestContext, phase: 'running' | 'review') {
  const f = fixture(t);
  f.userTurn('batch-turn');
  const a = await f.create({ schedule: interval, runNow: true, title: '主交付', topic: '批次' });
  const b = await f.create({ schedule: interval, title: '同组上下文任务', topic: '批次' });
  const owner = f.manager.ensure();
  f.settle(a.sessionId, 'idle', '首轮交付');
  const initialRun = f.task(a.taskId).runs[0].id;
  const wake1 = await f.waitForSend(owner);
  const wakeEvents = JSON.parse(wake1.text.slice(wake1.text.indexOf('[', 1))) as {
    taskId: string;
    eventKind: string;
  }[];
  assert.equal(wakeEvents.find((event) => event.taskId === a.taskId)?.eventKind, 'review');
  assert.equal(
    wakeEvents.find((event) => event.taskId === b.taskId)?.eventKind,
    'context',
    'the sibling is only context in this background wake',
  );
  // The real user enters the managed task and starts its next run r2.
  f.manager.input({ type: 'send', id: a.sessionId, requestId: 'r2', text: '用户直接追问的新要求' });
  f.message(a.sessionId, 'user', '用户直接追问的新要求');
  if (phase === 'review') f.settle(a.sessionId, 'idle', 'r2 交付');
  const runR2 = f.task(a.taskId).runs[0].id;
  assert.notEqual(runR2, initialRun);
  assert.equal(f.task(a.taskId).status, phase);
  return { f, a, b, owner, runR2 };
}

async function assertStaleWakeBlocked(
  f: ReturnType<typeof fixture>,
  a: { taskId: string; sessionId: string },
  b: { taskId: string; sessionId: string },
  expectedStatus: 'running' | 'review',
  runR2: string,
) {
  const before = {
    a: JSON.stringify(f.task(a.taskId)),
    b: JSON.stringify(f.task(b.taskId)),
    sends: JSON.stringify(f.sends),
    stops: f.stops.length,
    scheduleA: f.schedule.describe(a.taskId),
    scheduleB: f.schedule.describe(b.taskId),
    workspaceA: f.host.catalog.get(a.sessionId).workspace,
    workspaceB: f.host.catalog.get(b.sessionId).workspace,
    tasks: f.manager.list().length,
  };
  await assert.rejects(f.call('task_continue', { taskId: a.taskId, text: '旧助理的延续指令' }));
  await assert.rejects(f.call('task_control', { taskId: a.taskId, op: 'stop' }));
  await assert.rejects(f.call('task_control', { taskId: a.taskId, op: 'cancel' }));
  await assert.rejects(f.call('task_control', { taskId: a.taskId, op: 'pause' }));
  await assert.rejects(f.call('task_continue', { taskId: b.taskId, text: '旧助理写给仅 context 任务' }));
  await assert.rejects(
    f.call('task_schedule', {
      taskId: a.taskId,
      schedule: { kind: 'interval', everyMinutes: 10 },
      scheduleQuote: '每 5 分钟',
    }),
  );
  await assert.rejects(
    f.call('task_create', { title: '旧助理新建任务', goal: '旧后台唤醒不应新建另一个任务' }),
  );
  assert.equal(JSON.stringify(f.sends), before.sends);
  assert.equal(f.stops.length, before.stops);
  assert.deepEqual(f.stops, []);
  assert.equal(JSON.stringify(f.task(a.taskId)), before.a);
  assert.equal(JSON.stringify(f.task(b.taskId)), before.b);
  assert.equal(f.task(a.taskId).status, expectedStatus);
  assert.equal(f.task(a.taskId).runs[0].id, runR2);
  assert.deepEqual(f.schedule.describe(a.taskId), before.scheduleA);
  assert.deepEqual(f.schedule.describe(b.taskId), before.scheduleB);
  assert.equal(f.host.catalog.get(a.sessionId).workspace, before.workspaceA);
  assert.equal(f.host.catalog.get(b.sessionId).workspace, before.workspaceB);
  assert.equal(f.manager.list().length, before.tasks);
}

async function finishStaleWake(
  f: ReturnType<typeof fixture>,
  a: { taskId: string; sessionId: string },
  owner: string,
  runR2: string,
) {
  // The old wake turn ends; the legitimate new wake for run r2 is then delivered normally.
  f.settle(owner, 'idle', '旧唤醒处理结束');
  const wake2 = await f.waitForSend(owner, 2);
  const events = JSON.parse(wake2.text.slice(wake2.text.indexOf('[', 1))) as {
    taskId: string;
    eventKind: string;
    runId?: string;
  }[];
  const entry = events.find((event) => event.taskId === a.taskId);
  assert.equal(entry?.eventKind, 'review');
  assert.equal(entry?.runId, runR2);
  const inspected = await inspectCurrent(f, a.taskId);
  await f.call('task_review', {
    taskId: a.taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: '已核对第二轮交付。',
  });
  assert.equal(f.task(a.taskId).status, 'done');
  f.settle(owner, 'idle', '新唤醒处理结束');
  // A real user speaking again can still manage the task normally.
  f.userTurn('user-again');
  f.manager.input({ type: 'send', id: owner, requestId: 'user-again', text: '用户再次要求处理此任务' });
  const before = f.sends.filter((send) => send.id === a.sessionId).length;
  await f.call('task_continue', { taskId: a.taskId, text: '按用户再次提出的要求继续' });
  assert.equal(f.sends.filter((send) => send.id === a.sessionId).length, before + 1);
  assert.equal(f.task(a.taskId).status, 'running');
  assert.notEqual(f.task(a.taskId).runs[0].id, runR2);
  assert.deepEqual(f.stops, []);
  f.settle(a.sessionId, 'idle', '再次交付');
  const again = await inspectCurrent(f, a.taskId);
  await f.call('task_review', {
    taskId: a.taskId,
    runId: again.runId,
    verdict: 'done',
    summary: '已核对再次交付。',
  });
  assert.equal(f.task(a.taskId).status, 'done');
  f.settle(owner, 'idle', '再次请求处理完成');
}

test('an unfinished background wake cannot continue or control a task while the direct user follow-up run r2 is running', async (t) => {
  const { f, a, b, owner, runR2 } = await staleWakeScenario(t, 'running');
  await assertStaleWakeBlocked(f, a, b, 'running', runR2);
  f.settle(a.sessionId, 'idle', 'r2 交付');
  assert.equal(f.task(a.taskId).status, 'review');
  await assertStaleWakeBlocked(f, a, b, 'review', runR2);
  await finishStaleWake(f, a, owner, runR2);
});

test('an unfinished background wake cannot continue, control, reschedule or create work while the direct user follow-up run r2 is in review', async (t) => {
  const { f, a, b, owner, runR2 } = await staleWakeScenario(t, 'review');
  await assertStaleWakeBlocked(f, a, b, 'review', runR2);
  await finishStaleWake(f, a, owner, runR2);
});

test('a direct user read-only follow-up stays the current request through task_continue revisions and restart without widening old web receipts', async (t) => {
  const f = fixture(t);
  f.host.currentInput = () => '每 5 分钟执行一次，首轮请生成 reports/report.md。';
  f.userTurn('initial-delivery');
  const a = await f.create({ schedule: interval, runNow: true, outputPaths: ['reports/report.md'] });
  const { taskId, sessionId } = a;
  const goal = f.task(taskId).goal;
  const next = f.task(taskId).next;
  f.message(sessionId, 'user', goal, { taskOrigin: 'assistant' });
  writeDelivery(f, taskId, 'reports/report.md', '首轮报告内容');
  f.settle(sessionId, 'idle', '已按指定路径交付。');
  const first = await inspectCurrent(f, taskId);
  assert.deepEqual(first.missingOutputPaths, []);
  assert.equal(first.deliveryFiles?.length, 1);
  await f.review(taskId);
  assert.equal(f.task(taskId).status, 'done');

  const followUp = '只读追问：请根据刚才的报告说明主要结论，不要修改或新建任何文件。';
  f.userTurn('readonly-follow-up');
  f.manager.input({ type: 'send', id: sessionId, requestId: 'readonly-follow-up', text: followUp });
  const userMessage = f.message(sessionId, 'user', followUp);
  const webMessage = f.message(sessionId, 'tool', '追问时读取的网页原文', {
    tool: 'fetch_url',
    httpStatus: 200,
    truncated: false,
  });
  f.message(sessionId, 'tool', '首轮报告内容', { tool: 'read', file: 'reports/report.md' });
  f.message(sessionId, 'assistant', '主要结论如下，未修改任何文件。');
  f.settle(sessionId, 'idle', '只读回答完成。');
  const followed = await inspectCurrent(f, taskId);
  assert.equal(followed.currentRequest?.origin, 'user');
  assert.equal(followed.currentRequest?.text, followUp);
  assert.notEqual(followed.currentRequest?.text, goal);
  assert.equal(followed.currentRequest?.truncated, false);
  assert.deepEqual(followed.deliveryFiles, []);
  assert.equal(followed.missingOutputPaths, undefined);
  assert.equal(followed.outputPaths, undefined);
  assert.equal(followed.messages.find((m) => m.version === userMessage.id)?.taskOrigin, 'user');
  assert.ok(followed.webVersions?.some((version) => version.version === webMessage.id));
  const followRun = f.task(taskId).runs[0].id;
  assert.equal(f.task(taskId).next, next);

  f.userTurn(undefined);
  await f.call('task_continue', { taskId, text: '请补充主要结论的依据。' });
  assert.equal(f.task(taskId).runs[0].revisionOf, followRun);
  f.message(sessionId, 'user', '请补充主要结论的依据。', { taskOrigin: 'assistant' });
  f.message(sessionId, 'assistant', '补充依据如下。');
  f.settle(sessionId, 'idle', '第一轮修订完成。');
  let inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest?.origin, 'user');
  assert.equal(inspected.currentRequest?.text, followUp);
  assert.notEqual(inspected.currentRequest?.text, goal);
  assert.equal(inspected.currentRequest?.truncated, false);
  assert.deepEqual(inspected.deliveryFiles, []);
  assert.equal(inspected.webReceipt, undefined);
  assert.equal(
    inspected.webVersions?.some((version) => version.version === webMessage.id),
    false,
  );
  await assert.rejects(f.call('task_inspect', { taskId, webVersion: webMessage.id }));
  assert.equal(f.task(taskId).next, next);

  const revisionOne = f.task(taskId).runs[0].id;
  await f.call('task_continue', { taskId, text: '请再核对其中的关键结论。' });
  assert.equal(f.task(taskId).runs[0].revisionOf, revisionOne);
  f.message(sessionId, 'user', '请再核对其中的关键结论。', { taskOrigin: 'assistant' });
  f.message(sessionId, 'assistant', '已再次核对。');
  f.settle(sessionId, 'idle', '第二轮修订完成。');
  inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest?.origin, 'user');
  assert.equal(inspected.currentRequest?.text, followUp);
  assert.notEqual(inspected.currentRequest?.text, goal);
  assert.equal(inspected.currentRequest?.truncated, false);
  assert.equal(inspected.webReceipt, undefined);
  assert.equal(
    inspected.webVersions?.some((version) => version.version === webMessage.id),
    false,
  );
  await assert.rejects(f.call('task_inspect', { taskId, webVersion: webMessage.id }));
  await f.call('task_review', {
    taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: '已核对只读追问及修订，未新增交付文件。',
  });
  assert.equal(f.task(taskId).status, 'done');
  assert.equal(f.task(taskId).next, next);

  await f.restart();
  f.coordinator.tick('startup');
  inspected = await inspectCurrent(f, taskId);
  assert.equal(inspected.currentRequest?.origin, 'user');
  assert.equal(inspected.currentRequest?.text, followUp);
  assert.notEqual(inspected.currentRequest?.text, goal);
  assert.equal(
    inspected.webVersions?.some((version) => version.version === webMessage.id),
    false,
  );
  await assert.rejects(f.call('task_inspect', { taskId, webVersion: webMessage.id }));

  const independent = '新的独立要求：请只读说明另一份材料。';
  f.userTurn('independent-request');
  f.manager.input({ type: 'send', id: sessionId, requestId: 'independent-request', text: independent });
  const independentMessage = f.message(sessionId, 'user', independent);
  f.message(sessionId, 'assistant', '独立问题的回答。');
  f.settle(sessionId, 'idle', '独立要求回答完成。');
  const independentInspect = await inspectCurrent(f, taskId);
  assert.equal(independentInspect.currentRequest?.origin, 'user');
  assert.equal(independentInspect.currentRequest?.text, independent);
  assert.notEqual(independentInspect.currentRequest?.text, followUp);
  assert.notEqual(independentInspect.currentRequest?.text, goal);
  assert.equal(
    independentInspect.messages.find((m) => m.version === independentMessage.id)?.taskOrigin,
    'user',
  );
  assert.equal(
    independentInspect.webVersions?.some((version) => version.version === webMessage.id),
    false,
  );
  await f.call('task_review', {
    taskId,
    runId: independentInspect.runId,
    verdict: 'done',
    summary: '已核对新的独立只读要求。',
  });
  assert.equal(f.task(taskId).status, 'done');

  f.advance(period);
  f.coordinator.tick();
  const scheduledSend = f.sends.filter((send) => send.id === sessionId).at(-1)!;
  assert.ok(scheduledSend.text.includes(goal));
  const scheduledMessage = f.message(sessionId, 'user', scheduledSend.text, { taskOrigin: 'scheduled' });
  writeDelivery(f, taskId, 'reports/report.md', '本期报告内容');
  f.message(sessionId, 'assistant', '本期报告已生成。');
  f.settle(sessionId, 'idle', '本期已完成。');
  const scheduledInspect = await inspectCurrent(f, taskId);
  assert.equal(scheduledInspect.currentRequest, undefined);
  assert.equal(
    scheduledInspect.messages.find((m) => m.version === scheduledMessage.id)?.taskOrigin,
    'scheduled',
  );
  assert.equal(
    scheduledInspect.webVersions?.some((version) => version.version === webMessage.id),
    false,
  );
  assert.deepEqual(scheduledInspect.missingOutputPaths, []);
  await f.call('task_review', {
    taskId,
    runId: scheduledInspect.runId,
    verdict: 'done',
    summary: '本期定时结果已核对。',
  });
  assert.equal(f.task(taskId).status, 'done');
});

test('a quota waiting run keeps its progress, does not wake early and still delivers normally after quota recovery', async (t) => {
  const f = fixture(t);
  const a = await f.create();
  const owner = f.manager.ensure();
  const run = f.task(a.taskId).runs[0].id;
  const session = f.host.catalog.get(a.sessionId);
  session.quota = { resetAt: f.now + period, queuedAt: f.now, state: 'waiting' };
  f.host.catalog.save(session);
  f.settle(a.sessionId, 'idle', '部分进度');
  assert.equal(f.task(a.taskId).status, 'waiting');
  assert.equal(f.task(a.taskId).runs[0].id, run);
  await delay(220);
  assert.equal(f.sends.filter((send) => send.id === owner).length, 0);
  assert.deepEqual(f.stops, []);
  const recovered = f.host.catalog.get(a.sessionId);
  recovered.quota = undefined;
  f.host.catalog.save(recovered);
  f.event(a.sessionId, 'started');
  assert.equal(f.task(a.taskId).status, 'running');
  f.settle(a.sessionId, 'idle', '额度恢复后的交付');
  assert.equal(f.task(a.taskId).status, 'review');
  const wake = await f.waitForSend(owner);
  assert.match(wake.text, /需独立核对结果并验收/);
  const inspected = await inspectCurrent(f, a.taskId);
  await f.call('task_review', {
    taskId: a.taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: '额度恢复后已核对交付。',
  });
  assert.equal(f.task(a.taskId).status, 'done');
});

test('nested managed workers obey current terminal restrictions and relinquish all authority on takeover', async (t) => {
  const f = fixture(t);
  f.settings.desktop = { childDepth: 3 };
  const { taskId, sessionId } = await f.create({ noTerminal: true });
  const signal = new AbortController().signal;
  let current = f.host.catalog.get(sessionId);
  const members: Session[] = [];
  for (let depth = 1; depth <= 3; depth++) {
    const tool = f.host.extension.tools!(current).find((item) => item.name === 'spawn_agent');
    assert.ok(tool);
    // A brokered tool must have the original Pi call. This synthetic manager
    // fixture has no Pi branch, so check rejection, then use its direct service.
    const args = { title: 'member', prompt: 'verify' };
    await assert.rejects(f.host.extension.call!(current, tool.name, args, signal, 0), /原派工|来源|权限/);
    const result = (await f.coordinator.agents.call(current, tool.name, args, signal)) as { id: string };
    current = f.host.catalog.get(result.id);
    members.push(current);
    assert.equal(f.manager.authorize(current, command()), false);
    assert.equal(f.manager.authorize(current, { ...command(), risk: 'write' }), true);
  }
  f.manager.control({ type: 'task', taskId, op: 'takeover' });
  for (const member of members) assert.equal(f.manager.authorize(member, command()), undefined);
  f.manager.control({ type: 'task', taskId, op: 'return' });
  for (const member of members) assert.equal(f.manager.authorize(member, command()), false);
  f.settle(sessionId);
  f.manager.control({ type: 'task', taskId, op: 'stop' });
  for (const member of members) {
    assert.equal(member.status, 'interrupted');
    assert.equal(f.manager.authorize(member, { ...command(), risk: 'write' }), undefined);
  }
});

function mainTurn(f: ReturnType<typeof fixture>, text: string, ref: Partial<Send> = {}) {
  const id = f.manager.ensure();
  const requestId = randomUUID();
  f.userTurn(requestId);
  f.manager.input({ ...ref, type: 'send', id, requestId, text });
  const context = f.contexts.get(requestId)!;
  assert.ok(context.startsWith('Friend 当前记录'));
  const facts = JSON.parse(context.slice(context.indexOf('{')));
  f.settle(id, 'idle', 'previous manager reply');
  return facts;
}

test('each manager input carries the local day and current evidence, independent of wording and stale replies', async (t) => {
  const f = fixture(t);
  f.advance(new Date(2031, 2, 14, 23, 55).getTime() - f.now);
  const a = await f.create({ schedule: { kind: 'daily', time: '08:30' }, title: '日报' });
  const empty = mainTurn(f, '嗯。');
  assert.equal(empty.today, '2031-03-14');
  assert.equal(empty.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(empty.recentTasks[0].attemptedToday, false);
  assert.equal(empty.recentTasks[0].successfulToday, false);
  assert.equal(empty.recentTasks[0].lastRun, undefined);
  assert.ok(empty.recentTasks[0].next);
  await f.call('task_run_once', { taskId: a.taskId });
  f.settle(a.sessionId, 'idle', '14日数据');
  const done = await f.review(a.taskId);
  const first = mainTurn(f, 'Δ');
  assert.equal(first.recentTasks[0].successfulToday, true);
  assert.equal(first.recentTasks[0].lastSuccess.runId, done.runId);
  f.advance(10 * 60_000);
  await f.restart();
  f.coordinator.tick('startup');
  const next = mainTurn(f, 'Δ');
  assert.equal(next.today, '2031-03-15');
  assert.equal(next.recentTasks[0].attemptedToday, false);
  assert.equal(next.recentTasks[0].successfulToday, false);
  assert.equal(next.recentTasks[0].lastSuccess.executionDate, '2031-03-14');
  assert.equal(next.recentTasks[0].next, empty.recentTasks[0].next);
  assert.equal(f.sends.filter((item) => item.id === a.sessionId).length, 1);
  const inspected = await f.call('task_inspect', { taskId: a.taskId });
  assert.ok('successfulToday' in inspected && !inspected.successfulToday);
  assert.equal(inspected.today, next.today);
  assert.equal(inspected.lastSuccess?.runId, done.runId);
});

test('catch-up after midnight reports the actual attempt and failed retry, without moving the next schedule', async (t) => {
  const f = fixture(t);
  f.advance(new Date(2031, 2, 14, 22, 30).getTime() - f.now);
  const a = await f.create({ schedule: { kind: 'daily', time: '23:00' } });
  const missedAt = f.task(a.taskId).next!;
  f.advance(2 * 60 * 60_000);
  const startedAt = f.now;
  await f.restart();
  f.coordinator.tick('startup');
  const next = f.task(a.taskId).next;
  const before = mainTurn(f, '？').recentTasks[0];
  assert.equal(before.status, 'missed');
  assert.equal(before.attemptedToday, false);
  assert.equal(before.lastRun, undefined);
  assert.equal(before.pendingMiss.count, 1);
  await f.call('task_run_once', { taskId: a.taskId });
  f.settle(a.sessionId, 'failed');
  const failed = f.task(a.taskId).runs[0];
  assert.equal(failed.at, startedAt);
  assert.equal(f.schedule.history(a.taskId)[0].scheduledAt, missedAt);
  // Exercise recovery of a pre-upgrade record where a manual attempt was dated by
  // its missed occurrence. The matching scheduler row still owns the actual start.
  f.host.catalog.db
    .prepare(
      `UPDATE assignments SET data=json_set(
         json_remove(data,'$.runs[0].executionDate','$.runs[0].scheduledAt'),'$.runs[0].at',?
       ) WHERE id=?`,
    )
    .run(missedAt, a.taskId);
  await f.restart();
  f.coordinator.tick('startup');
  const failedWake = await f.waitForSend(f.manager.ensure(), 2);
  const event = JSON.parse(failedWake.text.slice(failedWake.text.indexOf('[', 1)))[0];
  assert.equal(event.lastFailure.runId, failed.id);
  assert.equal(event.status, 'failed');
  assert.equal(event.pendingMiss.count, 1);
  f.settle(f.manager.ensure(), 'idle', 'failed');
  const retry = mainTurn(f, '！', { taskId: a.taskId }).selectedTask;
  assert.equal(retry.attemptedToday, true);
  assert.equal(retry.successfulToday, false);
  assert.equal(retry.lastFailure.executionDate, '2031-03-15');
  assert.equal(retry.lastRun, new Date(startedAt).toLocaleString('zh-CN', { hour12: false }));
  await f.call('task_run_once', { taskId: a.taskId });
  f.settle(a.sessionId, 'idle', 'recovered');
  const done = await f.review(a.taskId);
  const after = mainTurn(f, '！').recentTasks[0];
  assert.equal(after.successfulToday, true);
  assert.equal(after.lastSuccess.runId, done.runId);
  assert.equal(after.lastFailure.runId, failed.id);
  assert.match(after.lastFailure.summary, /fixture execution failed/);
  assert.equal(after.pendingMiss, undefined);
  assert.equal(f.task(a.taskId).next, next);
  assert.equal(f.sends.filter((item) => item.id === a.sessionId).length, 2);
});

test('startup keeps an interrupted scheduled run visible when recovery also records a missed occurrence', async (t) => {
  const f = fixture(t);
  const a = await f.create({ schedule: interval });
  f.advance(period);
  f.coordinator.tick();
  const runId = f.task(a.taskId).runs[0].id;
  // Model accepted the request before the desktop crashed. No unconfirmed transport remains.
  f.host.catalog.mark(runId, a.sessionId, 'consumed');
  await f.restart();
  f.coordinator.tick('startup');
  const wake = await f.waitForSend(f.manager.ensure());
  const item = JSON.parse(wake.text.slice(wake.text.indexOf('[', 1)))[0];
  assert.equal(item.eventKind, 'attention');
  assert.equal(item.runId, runId);
  assert.equal(item.status, 'stopped');
  assert.equal(item.lastFailure.status, 'stopped');
  assert.equal(item.pendingMiss.reason, 'interrupted');
  f.settle(f.manager.ensure(), 'idle', 'interruption reported');
  await f.restart();
  f.coordinator.tick('startup');
  await delay(220);
  assert.equal(f.sends.filter((item) => item.id === f.manager.ensure()).length, 1);
  assert.equal(f.sends.filter((item) => item.id === a.sessionId).length, 1);
});

test('prompt and matter projections are bounded, with paged discovery for omitted tasks', async (t) => {
  const f = fixture(t);
  f.userTurn('large-batch');
  const all = [];
  for (let i = 0; i < 15; ++i) {
    const a = await f.create({ title: '任务' + i, topic: '同批', goal: 'g'.repeat(16000) });
    f.settle(a.sessionId, 'idle', 'done');
    await f.review(a.taskId);
    all.push(a.taskId);
    f.advance(1);
  }
  const plain = mainTurn(f, '…');
  assert.equal(plain.recentTasks[0].taskId, all.at(-1));
  assert.equal(plain.recentTasks.length + plain.omittedTasks, all.length);
  assert.ok(plain.omittedTasks >= 5);
  assert.ok(JSON.stringify(plain.recentTasks).length <= 10002);
  const explicit = mainTurn(f, '…', { taskId: all[0] });
  assert.equal(explicit.selectedTask.taskId, all[0]);
  assert.ok(!JSON.stringify(explicit.recentTasks).includes(all[0]));
  const group = mainTurn(f, '…', { matterId: f.task(all[0]).matterId });
  assert.equal(group.selectedMatter.totalTasks, all.length);
  assert.equal(group.selectedMatter.tasks.length + group.omittedTasks, all.length);
  assert.equal(group.recentTasks.length, 0);
  const page = await f.call('task_list');
  assert.ok('tasks' in page && page.nextOffset);
  const rest = await f.call('task_list', { offset: page.nextOffset });
  assert.ok('tasks' in rest && rest.nextOffset === undefined);
  assert.deepEqual(
    [...page.tasks, ...rest.tasks].map((row) => row.taskId),
    all.toReversed(),
  );
  await assert.rejects(f.call('task_list', { offset: -1 }), /偏移量/);
  assert.ok(f.manager.system(f.host.catalog.get(f.manager.ensure())).includes('task_inspect'));
});

test('a correction after midnight still belongs to the original report and cancellation retains that outcome', async (t) => {
  const f = fixture(t);
  f.advance(new Date(2031, 2, 14, 23, 59).getTime() - f.now);
  const a = await f.create({ schedule: { kind: 'daily', time: '09:30' }, runNow: true });
  f.settle(a.sessionId, 'idle', 'first result');
  await f.call('task_inspect', { taskId: a.taskId });
  f.advance(2 * 60_000);
  await f.call('task_continue', { taskId: a.taskId, text: 'correct first report' });
  f.settle(a.sessionId, 'idle', 'corrected');
  const result = await f.review(a.taskId);
  assert.equal(result.today, '2031-03-15');
  assert.equal(result.attemptedToday, true);
  assert.equal(result.successfulToday, false);
  assert.equal(result.lastSuccess?.executionDate, '2031-03-14');
  f.manager.control({ type: 'task', taskId: a.taskId, op: 'cancel' });
  await f.restart();
  const task = mainTurn(f, '…').recentTasks[0];
  assert.equal(task.status, 'cancelled');
  assert.equal(task.lastSuccess.runId, result.runId);
  assert.equal(task.next, undefined);
});

test('Bunny creation requires a live explicit delegation and never escalates ordinary work', async (t) => {
  const f = fixture(t);
  const args = { agentMode: 'create' };
  await assert.rejects(f.create(args), /本轮即时/);
  f.userTurn(randomUUID());
  await assert.rejects(f.create({ ...args, schedule: interval }), /即时 task_create/);
  await assert.rejects(f.create({ ...args, agentId: 'template' }), /模板/);
  await assert.rejects(f.create({ ...args, noTerminal: true }), /脚本/);
  await assert.rejects(f.create({ agentMode: 'unknown' }), /即时 task_create/);
  const ordinary = await f.create({ goal: '使用创造模式 define_capability 开发新工具' });
  const normal = f.host.catalog.get(ordinary.sessionId);
  assert.equal(f.manager.creationGrant({ ...normal, agentMode: 'create' }), undefined);
  await assert.rejects(
    f.call('task_continue', { ...args, taskId: ordinary.taskId, text: 'patch' }),
    /即时 task_create/,
  );
  const { taskId, sessionId } = await f.create(args);
  const worker = f.host.catalog.get(sessionId);
  assert.equal(worker.agentMode, 'create');
  assert.equal((await f.create(args)).taskId, taskId);
  assert.equal(f.sends.filter((s) => s.id === sessionId).length, 1);
  assert.match(f.contexts.get(f.sends.at(-1)!.requestId!)!, /define_capability/);
  await assert.rejects(
    f.call('task_schedule', { taskId, schedule: interval, scheduleQuote: '每 5 分钟' }),
    /不能设置日程/,
  );
  const grant = f.manager.creationGrant(worker);
  assert.deepEqual(grant, { taskId, sessionId, runId: f.task(taskId).runs[0].id });
  const q = question();
  f.request(sessionId, q);
  assert.equal(f.manager.creationGrant(worker), undefined);
  await f.call('task_answer', { taskId, requestId: q.id, answer: 'A' });
  assert.deepEqual(f.manager.creationGrant(worker), grant);
  const stale = publicSession(worker);
  f.manager.control({ type: 'task', op: 'takeover', taskId });
  assert.equal(f.manager.creationGrant(stale), undefined);
  f.manager.control({ type: 'task', op: 'return', taskId });
  assert.equal(f.manager.creationGrant(worker), undefined);
  f.settle(sessionId, 'idle', '已生成');
  await assert.rejects(f.review(taskId), /凭据/);
  f.manager.control({ type: 'task', op: 'cancel', taskId });
  assert.equal(worker.agentMode, 'standard');
  assert.equal(f.manager.creationGrant(stale), undefined);
});

test('Bunny reviews only current live capability receipts and preserves accepted history across dates and restart', async (t) => {
  const f = fixture(t);
  f.userTurn(randomUUID());
  const { taskId, sessionId } = await f.create({ agentMode: 'create' });
  const worker = f.host.catalog.get(sessionId);
  const grant = f.manager.creationGrant(worker)!;
  const receipt = { id: 'fixture', name: 'Normalize', version: 1, testCount: 2 };
  const receipts = new Map<string, (typeof receipt)[]>();
  const bind = () =>
    f.manager.setCapabilityEvidence((g) => {
      assert.equal(g.taskId, taskId);
      assert.equal(g.sessionId, sessionId);
      return receipts.get(g.runId) ?? [];
    });
  bind();
  f.settle(sessionId, 'idle', '已生成 Normalize，测试全部通过');
  assert.equal(f.manager.creationGrant(worker), undefined);
  await assert.rejects(f.review(taskId), /凭据/);
  receipts.set(grant.runId, [receipt]);
  await f.call('task_continue', { taskId, text: '补齐测试' });
  const next = f.manager.creationGrant(worker)!;
  assert.notEqual(next.runId, grant.runId);
  f.settle(sessionId, 'idle', '已补齐');
  await assert.rejects(f.review(taskId), /凭据/);
  receipts.set(next.runId, [{ ...receipt, testCount: 0 }]);
  await assert.rejects(f.review(taskId), /凭据/);
  receipts.set(next.runId, [receipt]);
  const inspected = await f.call('task_inspect', { taskId });
  assert.ok('capabilityEvidence' in inspected);
  assert.deepEqual(inspected.capabilityEvidence, [receipt]);
  receipts.set(next.runId, []);
  await assert.rejects(
    f.call('task_review', { taskId, runId: next.runId, verdict: 'done', summary: 'ok' }),
    /证据已变化/,
  );
  receipts.set(next.runId, [receipt]);
  f.advance(86400000);
  await f.restart();
  bind();
  const done = await f.review(taskId);
  assert.equal(done.status, 'done');
  assert.equal(done.successfulToday, false);
  assert.deepEqual(done.lastCreation?.evidence, [receipt]);
  f.userTurn(randomUUID());
  await f.call('task_continue', { taskId, text: '说明用法' });
  assert.equal(f.manager.creationGrant(f.host.catalog.get(sessionId)), undefined);
  f.settle(sessionId, 'idle', '调用示例');
  const answer = await f.review(taskId);
  assert.equal(answer.lastCreation?.runId, next.runId);
  assert.equal(answer.requiresCapability, false);
  f.userTurn(randomUUID());
  await f.call('task_run_once', { taskId });
  const retry = f.manager.creationGrant(f.host.catalog.get(sessionId))!;
  assert.notEqual(retry.runId, next.runId);
  f.settle(sessionId, 'idle', '新版本已完成');
  await assert.rejects(f.review(taskId), /凭据/);
});

test('Bunny invalidates interrupted creation even if the old worker starts again after restart', async (t) => {
  const f = fixture(t);
  f.userTurn(randomUUID());
  const { taskId, sessionId } = await f.create({ agentMode: 'create' });
  const oldSession = publicSession(f.host.catalog.get(sessionId));
  const before = f.manager;
  assert.ok(before.creationGrant(oldSession));
  await f.restart();
  assert.equal(before.creationGrant(oldSession), undefined);
  assert.equal(f.task(taskId).status, 'stopped');
  const live = f.host.catalog.get(sessionId);
  live.status = 'running';
  f.event(sessionId, 'started');
  assert.equal(f.manager.creationGrant(live), undefined);
  f.manager.control({ type: 'task', taskId, op: 'takeover' });
  f.settle(sessionId, 'idle', '我已经成功创建了工具');
  assert.equal(f.task(taskId).status, 'review');
  f.manager.control({ type: 'task', taskId, op: 'return' });
  assert.notEqual(f.task(taskId).status, 'done');
  await assert.rejects(f.review(taskId), /凭据|待核实/);
});

test('the assistant task summary has no calendar, timer or obsolete tools', async (t) => {
  const f = fixture(t);
  f.manager.ensure();
  f.userTurn('live');
  const day = (await f.call('doro_today')) as Record<string,unknown>;
  assert.deepEqual(day.tasks, []);
  assert(!('calendar' in day || 'dailyBrief' in day));
  await assert.rejects(f.call('doro_today', {days: 1}));
  await assert.rejects(f.call('doro_brief_schedule', {enabled: true, time: '09:15'}));
});

test('Doro pins the selected standard or PTC mode on immediate work, keeps restricted runs direct', async (t) => {
  const f = fixture(t);
  f.userTurn(randomUUID());
  for (const [args, id] of [
    [{}, 'ptc'],
    [{ agentMode: 'ptc' }, 'ptc'],
    [{ agentMode: 'standard' }, 'standard'],
    [{ noTerminal: true }, 'standard'],
  ] as const) {
    const a = await f.create({ ...args, goal: randomUUID() });
    const s = f.host.catalog.get(a.sessionId);
    assert.equal(s.agentMode, id);
    assert.equal(f.host.catalog.modes.forSession(s)?.id, id);
    assert.equal(f.manager.creationGrant(s), undefined);
  }
  await assert.rejects(f.create({ agentMode: 'ptc', noTerminal: true }), /脚本/);
  await assert.rejects(f.create({ agentMode: 'ptc', agentId: 'template' }), /模板/);
  await assert.rejects(f.create({ agentMode: 'ptc', schedule: interval }), /即时 task_create/);
});

test('an adopted ordinary Work fork survives restart and stays read-only without an observation or project grant', async t => {
  const { AssistantWorkAccess, ordinarySearchAllowed } = await import('../src/pi/assistant-work-access');
  const { PersonalBoardService } = await import('../src/pi/personal-board-service');
  const { LocalReviewStore } = await import('../src/pi/local-review-store');
  const { desktopSnapshot } = await import('../src/pi/desktop-visibility');
  const { scopeProductSnapshot } = await import('../src/pi/renderer/product-workspace-mode');
  const { handoffResult, handoffTimeline } = await import('../src/pi/renderer/handoff-projection');
  const f = fixture(t);
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'friend-fork-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const ownerId = f.manager.ensure();
  const root = f.host.create({ workspace, title: 'Ordinary' });
  const fork = f.host.create({ workspace, title: 'Branch retained by name', parentId: root.id });
  const sessionId = fork.id;
  const ordinary = f.host.create({ workspace, title: 'Sibling', parentId: root.id });
  f.message(fork.id, 'assistant', 'earlier answer');
  const taskId = await f.coordinator.adopt(sessionId, 'Follow the thread without new operations');
  const itemId = f.task(taskId).matterId;
  const snapshot = () => f.coordinator.snapshot();
  const readable = (id: string, session: string) => f.manager.desktopAssignmentReadable(id, session);
  const personal = () => scopeProductSnapshot(desktopSnapshot(snapshot(), readable), 'personal')!;
  const work = () => scopeProductSnapshot(desktopSnapshot(snapshot(), readable), 'work')!;
  const board = new PersonalBoardService(new LocalReviewStore(f.host.root), {
    enabled: () => true, snapshot, messages: id => f.messages(id), canReadAssignment: readable,
    checkWorkProject: task => f.manager.workProjectReadable(task.id),
  });
  let threadReads = 0;
  const reader = new AssistantWorkAccess({
    catalogScope: f.host.root, snapshot, readable: () => false, handoffReadable: readable,
    reports: () => [], temporaryMatters: () => new Set(), messages: id => { threadReads++; return f.messages(id); },
    deliveryView: async () => assert.fail('No project grant'), archiveText: () => assert.fail('Not a project grant'),
  });
  const thread = () => reader.handle({ op: 'thread', ownerId, itemId, sessionId });
  const list = () => reader.handle({ op: 'list', ownerId });
  const boardItems = () => board.handle({ op: 'list', ownerId }).items;
  assert.equal(f.manager.desktopAssignmentReadable(taskId, sessionId), true);
  assert.equal(f.manager.desktopAssignmentReadable(taskId, ordinary.id), false);
  f.settle(sessionId, 'idle', 'checked the earlier answer');
  await f.review(taskId);
  const check = async () => {
    const tasks = personal().tasks;
    assert.deepEqual(tasks.map(t => t.id), [taskId]);
    assert.equal(tasks[0].handoff?.branch, true);
    assert.equal(handoffResult(tasks[0])?.text, 'inspected evidence');
    assert.equal(handoffTimeline([], tasks).cards.size, 1);
    assert.equal(ordinarySearchAllowed(f.host.catalog.get(sessionId)), false);
    assert.equal(boardItems()[0]?.handoff?.branch, true);
    assert.equal(boardItems()[0].executionCount, 1);
    assert.deepEqual(board.workExecutions(snapshot()), []);
    const index = await list();
    assert.equal(index.items[0]?.title, fork.title);
    assert.deepEqual(index.items[0].executions[0].files, []);
    assert.doesNotMatch(JSON.stringify(index), /earlier answer|inspected evidence|Follow the thread|Sibling/);
    assert.equal(JSON.stringify(index).includes(workspace), false);
    assert.equal(work().sessions.some(s => s.id === sessionId), false);
    assert.equal(work().sessions.some(s => s.id === ordinary.id), true);
    assert.equal((await thread()).messages[0].text, 'earlier answer');
    await assert.rejects(reader.handle({ op: 'thread', ownerId, itemId, sessionId: ordinary.id }));
    await assert.rejects(reader.handle({ op: 'thread', ownerId: 'unrelated', itemId, sessionId }));
  };
  await check();
  await f.restart();
  await check();
  const before = f.sends.length;
  f.manager.control({ type: 'task', taskId, op: 'takeover' });
  assert.equal(personal().tasks.length, 0);
  assert.equal(work().sessions.find(s => s.id === sessionId)?.reclaimedFork, true);
  assert.deepEqual((await list()).items, []);
  await assert.rejects(thread());
  f.manager.control({ type: 'task', taskId, op: 'return' });
  await check();
  let excluded = '';
  f.manager.setDecisionService(new PersonalDecisionService(id => id === ownerId), (_, id) => id === excluded);
  const deny = async () => {
    assert.equal(readable(taskId, sessionId), false);
    assert.deepEqual(personal().tasks, []);
    assert.deepEqual(boardItems(), []);
    assert.deepEqual((await list()).items, []);
    await assert.rejects(thread());
    await assert.rejects(f.call('task_inspect', { taskId }));
    assert.throws(() => f.manager.control({ type: 'task', taskId, op: 'takeover' }));
  };
  let permitted = false;
  f.manager.setProjectAccess({ candidates: () => [], permitted: (_, path) => permitted && path === workspace });
  await deny();
  permitted = true;
  excluded = root.id;
  await deny();
  excluded = fork.id;
  await deny();
  excluded = '';
  const live = f.host.catalog.get(fork.id);
  live.parentId = ordinary.id;
  await deny();
  live.parentId = root.id;
  live.isChild = true;
  await deny();
  live.isChild = undefined;
  const original = workspace + '-original';
  renameSync(workspace, original);
  t.after(() => rmSync(original, { recursive: true, force: true }));
  mkdirSync(workspace);
  await deny();
  assert.equal(threadReads, 3);
  assert.equal(f.sends.length, before);
});

test('handoff denies missing, archived, foreign, private and delegated ancestors before any admission', async t => {
  const f = fixture(t);
  const root = f.host.create();
  const child = f.host.create({ workspace: root.workspace, parentId: root.id });
  const sibling = f.host.create({ workspace: root.workspace, parentId: root.id });
  const foreign = f.host.create({ parentId: root.id });
  const adopt = (id: string) => f.manager.adopt(id, 'review');
  assert.throws(() => adopt(foreign.id));
  child.priorEntryIds = ['from-another-project'];
  assert.throws(() => adopt(child.id), /多个项目/);
  child.priorEntryIds = undefined;
  assert.throws(() => f.manager.adopt(child.id, 'review', ['unknown'] as never));
  for (const key of ['isChild', 'archived', 'projectDiagnosis', 'privateAssignmentHistory', 'detachedAssignment'] as const) {
    root[key] = true;
    assert.throws(() => adopt(child.id));
    delete root[key];
  }
  root.archived = false;
  for (const parentId of ['missing', child.id]) {
    child.parentId = parentId;
    assert.throws(() => adopt(child.id));
  }
  child.parentId = root.id;
  sibling.parentId = child.id;
  child.parentId = sibling.id;
  assert.throws(() => adopt(child.id));
  assert.equal(f.sends.length, 0);
  assert.equal(f.manager.list().length, 0);
});

test('legacy explicit handoff receipts recover without granting prior tools, never from an unbound branch', async t => {
  const f = fixture(t);
  const root = f.host.create();
  const fork = f.host.create({ workspace: root.workspace, parentId: root.id });
  const id = f.manager.adopt(fork.id, 'review', ['write']);
  f.settle(fork.id, 'idle', 'reviewed');
  await f.review(id);
  const db = f.host.catalog.db;
  db.prepare("UPDATE assignments SET data=json_remove(data,'$.adoptionAccess') WHERE id=?").run(id);
  await f.restart();
  assert.equal(f.manager.desktopAssignmentReadable(id, fork.id), true);
  assert.deepEqual(f.manager.handoffPermissions(f.host.catalog.get(fork.id)), []);
  f.host.catalog.db.prepare("UPDATE assignments SET data=json_remove(data,'$.adoptionAccess','$.creationDelegationId') WHERE id=?").run(id);
  await f.restart();
  assert.equal(f.manager.desktopAssignmentReadable(id, fork.id), false);
  assert.equal(f.manager.workProjectReadable(id), false);
});
