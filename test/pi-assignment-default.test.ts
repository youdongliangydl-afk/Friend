import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getAgentProfiles } from '../src/pi/agent-profiles';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import { sessionMode } from '../src/pi/session-thinking';
import type { Action, Profile, Settings } from '../src/pi/shared';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-assignment-default-')));
  const profiles: Profile[] = [
    {
      id: 'assistant',
      model: 'assistant',
      baseUrl: 'https://example.test',
      active: true,
      locked: false,
      thinkingMode: 'reasoning-effort',
      reasoningEffort: 'low',
    },
    {
      id: 'worker-a',
      model: 'Worker A',
      baseUrl: 'https://example.test',
      active: false,
      locked: false,
      status: 'passed',
      thinkingMode: 'reasoning-effort',
      reasoningEffort: 'medium',
    },
    {
      id: 'worker-b',
      model: 'Worker B',
      baseUrl: 'https://example.test',
      active: false,
      locked: false,
      status: 'passed',
      thinkingMode: 'thinking-disabled',
    },
  ];
  const settings: Settings = {
    profiles,
    permission: 'ask',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  const contexts: string[] = [];
  const sent: { id: string; model: string; reasoningEffort?: string }[] = [];
  let host!: PiHost;
  let manager!: Manager;
  let schedule: PiSchedule;
  function start() {
    host = new PiHost(
      root,
      '',
      {
        get: () => settings,
        model(id) {
          const profile = settings.profiles.find((p) => p.id === id);
          if (!profile || profile.locked) throw Error('fixture profile unavailable');
          return { ...profile, apiKey: 'fixture' };
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    schedule = new PiSchedule(host.catalog.db);
    manager = new Manager(host, schedule);
    host.currentInput = () => '每 5 分钟执行';
    host.send = (input, context) => {
      if (context) contexts.push(context);
      const session = host.catalog.get(input.id);
      const model = sessionMode(host.config.model(session.profileId), session.thinkingChoice);
      sent.push({ id: session.id, model: model.model, reasoningEffort: model.reasoningEffort });
      return input.requestId ?? randomUUID();
    };
  }
  start();
  const ownerId = manager.ensure();
  host.catalog.get(ownerId).thinkingChoice = 'high';
  host.catalog.save(host.catalog.get(ownerId));
  async function close() {
    manager.close();
    await host.close();
  }
  t.after(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  function selectDefault(id: string) {
    for (const profile of settings.profiles) profile.active = profile.id === id;
  }
  const call = (name: string, args: Record<string, unknown> = {}) =>
    manager.call(host.catalog.get(ownerId), name, args, new AbortController().signal);
  const create = async (args: Record<string, unknown> = {}, immediate = false) => {
    const task = (await call(immediate ? 'task_create' : 'task_schedule_new', {
      title: 'Fixture',
      goal: 'Produce report',
      ...(!immediate && { schedule: { kind: 'interval', everyMinutes: 5 }, scheduleQuote: '每 5 分钟' }),
      ...args,
    })) as { taskId: string; sessionId: string };
    return { ...task, session: host.catalog.get(task.sessionId) };
  };
  const set = (binding: Extract<Action, { type: 'assignmentModel' }>['binding']) =>
    manager.setAssignmentModel({ type: 'assignmentModel', id: ownerId, binding });
  return {
    get host() {
      return host;
    },
    get manager() {
      return manager;
    },
    get schedule() {
      return schedule;
    },
    ownerId,
    profiles,
    settings,
    contexts,
    sent,
    call,
    create,
    set,
    selectDefault,
    async restart() {
      await close();
      start();
    },
  };
}

test('follow-default snapshots the global model and its configured thinking choice only for new tasks', async (t) => {
  const f = fixture(t);
  const original = await f.create();
  assert.equal(original.session.profileId, 'assistant');
  assert.equal(original.session.thinkingChoice, 'high');
  f.set({ followDefault: true });
  const sameProfile = await f.create();
  assert.equal(sameProfile.session.profileId, 'assistant');
  assert.equal(sameProfile.session.thinkingChoice, 'low');

  f.selectDefault('worker-a');
  const scheduled = await f.create();
  const next = f.schedule.next(scheduled.taskId);
  assert.equal(scheduled.session.profileId, 'worker-a');
  assert.equal(scheduled.session.thinkingChoice, 'medium');
  f.profiles[1].reasoningEffort = 'low';
  f.selectDefault('worker-b');
  await f.restart();
  const owner = f.host.catalog.get(f.ownerId);
  assert.equal(owner.assignmentFollowsDefault, true);
  assert.equal(owner.assignmentModel, undefined);
  assert.equal(owner.thinkingChoice, 'high');
  const latest = await f.create({}, true);
  assert.equal(latest.session.profileId, 'worker-b');
  assert.equal(latest.session.thinkingChoice, 'disabled');
  assert.equal(f.sent.at(-1)?.model, 'Worker B');
  assert.equal(f.schedule.next(scheduled.taskId), next);
  await f.call('task_run_once', { taskId: scheduled.taskId });
  assert.deepEqual(f.sent.at(-1), { id: scheduled.sessionId, model: 'Worker A', reasoningEffort: 'medium' });
  assert.equal(f.host.catalog.get(original.sessionId).thinkingChoice, 'high');
});

test('locked and missing dynamic defaults are explicit errors while explicit overrides retain priority', async (t) => {
  const f = fixture(t);
  f.settings.agents = [
    ...getAgentProfiles(f.settings),
    {
      id: 'custom',
      name: 'Custom role',
      prompt: 'Fixture prompt',
      pinned: false,
      profileId: 'worker-a',
      choice: 'low',
    },
  ];
  f.selectDefault('worker-b');
  f.set({ followDefault: true });
  const unbound = await f.create({ agentId: 'explore' });
  assert.equal(unbound.session.profileId, 'worker-b');
  assert.equal(unbound.session.thinkingChoice, 'disabled');
  f.profiles[2].unlocking = true;
  await assert.rejects(f.create(), /全局默认任务模型正在恢复，请稍后再试/);
  f.profiles[2].unlocking = false;
  f.profiles[2].locked = true;
  await assert.rejects(f.create(), /全局默认任务模型暂不可用.*模型设置.*重新测试/);
  await assert.rejects(f.create({ agentId: 'explore' }), /全局默认任务模型暂不可用.*模型设置.*重新测试/);
  assert.equal(f.manager.list().length, 1);
  const explicit = await f.create({ profileId: 'assistant' });
  assert.equal(explicit.session.profileId, 'assistant');
  assert.equal(explicit.session.thinkingChoice, 'high');
  const template = await f.create({ agentId: 'custom' });
  assert.equal(template.session.profileId, 'worker-a');
  assert.equal(template.session.thinkingChoice, 'low');

  f.selectDefault('missing');
  await assert.rejects(f.create(), /全局默认任务模型.*未配置或已移除/);
  const taskList = (await f.call('task_list')) as {
    newTaskModel?: string;
    newTaskModelPolicy?: string;
    newTaskModelError?: string;
  };
  assert.equal(taskList.newTaskModel, undefined);
  assert.equal(taskList.newTaskModelPolicy, 'followDefault');
  assert.match(taskList.newTaskModelError!, /未配置或已移除/);
  f.manager.input({ type: 'send', id: f.ownerId, text: '查询默认任务模型' });
  assert.match(f.contexts.at(-1)!, /newTaskModelError/);
  assert.doesNotMatch(f.contexts.at(-1)!, /"newTaskModel":"assistant"/);
});

test('fixed profiles and shared mode remain explicit when switching away from follow-default', async (t) => {
  const f = fixture(t);
  f.set({ followDefault: true });
  f.set({ profileId: 'worker-a', model: 'Worker A', choice: 'high' });
  f.selectDefault('worker-b');
  const fixed = await f.create();
  assert.equal(fixed.session.profileId, 'worker-a');
  assert.equal(fixed.session.thinkingChoice, 'high');
  f.profiles[1].model = 'Renamed Worker A';
  await f.restart();
  assert.equal(f.host.catalog.get(f.ownerId).assignmentFollowsDefault, undefined);
  await assert.rejects(f.create(), /任务模型已移除或变更/);
  f.set(null);
  const shared = await f.create();
  assert.equal(shared.session.profileId, 'assistant');
  assert.equal(shared.session.thinkingChoice, 'high');
  f.settings.desktop = { assistantEnabled: false };
  assert.throws(() => f.set({ followDefault: true }), /助理协作已关闭/);
  await assert.rejects(f.create(), /助理协作已关闭/);
});
