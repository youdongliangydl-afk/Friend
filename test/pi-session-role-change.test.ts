import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { active } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { resolveAgentProfile } from '../src/pi/agent-profiles';
import type { Settings } from '../src/pi/shared';

type Call = { name: string; args: object };
type Captured = { model: string; system: string; reasoningEffort?: string };

function makeSettings(): Settings {
  return {
    profiles: [
      { id: 'fixture', model: 'fixture', active: true, locked: false, baseUrl: '' },
      {
        id: 'editor-model',
        model: 'editor-model',
        active: false,
        locked: false,
        baseUrl: '',
        status: 'passed',
        thinkingMode: 'reasoning-effort',
        reasoningEffortLevels: ['low', 'high'],
        reasoningEffort: 'low',
      },
      { id: 'locked-model', model: 'locked-model', active: false, locked: true, baseUrl: '' },
    ],
    agents: [
      { id: 'researcher', name: '调研员', prompt: '调研员工作说明：每个结论先列出来源。', pinned: false },
      {
        id: 'editor',
        name: '编辑',
        prompt: '编辑工作说明：先给出改稿，再说明理由。',
        pinned: false,
        profileId: 'editor-model',
        choice: 'high',
      },
      { id: 'locked', name: '锁定角色', prompt: '锁定角色工作说明。', pinned: false, profileId: 'locked-model' },
    ],
    permission: 'ask',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
    desktop: { academicSearch: true, generativeUI: true },
  };
}

async function waitFor(check: () => boolean, message: string, timeout = 10_000) {
  for (let i = 0; i < timeout / 20; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(message);
}

function rawSession(host: PiHost, id: string): string {
  const row = host.catalog.db.prepare('SELECT data FROM sessions WHERE id=?').get(id) as
    | { data: string }
    | undefined;
  assert.ok(row, 'session row missing');
  return String(row.data);
}

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-roles-')));
  const workspace = join(base, 'project');
  mkdirSync(workspace);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'data');
  const settings = makeSettings();
  const calls: (Call | string)[] = [];
  const requests: Captured[] = [];
  let gate: { promise: Promise<void>; open: () => void } | undefined;
  const hold = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    gate = { promise, open };
    return () => {
      gate = undefined;
      open();
    };
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const system = (body.messages ?? [])
      .filter((m: { role?: string }) => m.role === 'system')
      .map((m: { content?: unknown }) => String(m.content ?? ''))
      .join('\n');
    requests.push({
      model: String(body.model ?? ''),
      system,
      ...(body.reasoning_effort !== undefined && { reasoningEffort: String(body.reasoning_effort) }),
    });
    if (gate) await gate.promise;
    const action = calls.shift() ?? 'done';
    const message =
      typeof action === 'string'
        ? { content: action }
        : {
            tool_calls: [
              {
                index: 0,
                id: 'call_' + requests.length,
                type: 'function',
                function: { name: action.name, arguments: JSON.stringify(action.args) },
              },
            ],
          };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { delta: { role: 'assistant', ...message }, finish_reason: null },
      { delta: {}, finish_reason: typeof action === 'string' ? 'stop' : 'tool_calls' },
    ])
      res.write(
        'data: ' + JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, ...choice }] }) + '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl =
    'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const worker = join(base, 'worker.mjs');
  writeFileSync(
    worker,
    `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`,
  );
  const config = {
    get: () => settings,
    model: (profileId?: string) => {
      const profile = settings.profiles.find((item) =>
        profileId ? item.id === profileId : item.active,
      );
      if (!profile) throw Error('请先在设置中配置模型');
      return {
        model: profile.model,
        baseUrl,
        apiKey: 'fixture-role-key',
        ...(profile.thinkingMode && {
          thinkingMode: profile.thinkingMode,
          reasoningEffort: profile.reasoningEffort,
          reasoningEffortLevels: profile.reasoningEffortLevels,
        }),
      };
    },
    web: () => ({ provider: 'duckduckgo' as const }),
  };
  const releaseCalls: string[] = [];
  const open = () => {
    const host = new PiHost(root, worker, config, () => {});
    const originalRelease = host.release.bind(host);
    host.release = async (id: string) => {
      releaseCalls.push(id);
      return originalRelease(id);
    };
    const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
    return { host, coordinator };
  };
  let app = open();
  t.after(async () => {
    app.coordinator.close();
    await app.host.close();
    server.closeAllConnections();
    server.close();
  });
  async function restart() {
    app.coordinator.close();
    await app.host.close();
    app = open();
  }
  async function run(text: string, actions: Call[] = [], id: string) {
    const before = requests.length;
    calls.push(...actions, 'done');
    app.host.send({ type: 'send', text, id });
    for (let i = 0; i < 600 && active(app.host.catalog.get(id)); i++) await delay(25);
    const view = app.host.view(id);
    assert.equal(view.session.status, 'idle', view.session.error ?? JSON.stringify(view.pending));
    assert.equal(requests.length - before, actions.length + 1);
    return { request: requests[before], view };
  }
  return {
    get host() {
      return app.host;
    },
    get coordinator() {
      return app.coordinator;
    },
    settings,
    workspace,
    requests,
    calls,
    releaseCalls,
    hold,
    restart,
    run,
    rawSession: (id: string) => rawSession(app.host, id),
  };
}

test('idle role switch applies next turn, keeps old attribution, survives restart and role edits', async (t) => {
  const fx = await fixture(t);
  const chat = fx.host.create({
    workspace: fx.workspace,
    title: '评审稿',
    agent: resolveAgentProfile(fx.settings, 'researcher'),
  });
  const id = chat.id;
  fx.host.update(id, { permission: 'auto' });
  const other = fx.host.create({ workspace: fx.workspace, title: '无关会话' });
  const otherBefore = fx.rawSession(other.id);

  const first = await fx.run('第一轮：核对引用', [], id);
  assert.match(first.request.system, /调研员工作说明/);
  assert.doesNotMatch(first.request.system, /编辑工作说明/);
  assert.equal(first.request.model, 'fixture');
  assert.equal(first.request.reasoningEffort, undefined);
  assert.ok(first.view.messages.length >= 2);
  assert.ok(first.view.messages.every((m) => m.agentName === '调研员'));
  const oldTexts = first.view.messages.map((m) => m.text);
  const boundaryCount = oldTexts.length;
  const filePath = fx.host.catalog.get(id).file!;
  const transcriptBefore = readFileSync(filePath, 'utf8');

  // Same role is a no-op: no write, no boundary, no worker release.
  let raw = fx.rawSession(id);
  let releases = fx.releaseCalls.length;
  await fx.coordinator.setSessionRole(id, 'researcher');
  assert.equal(fx.rawSession(id), raw);
  assert.equal(fx.releaseCalls.length, releases);
  assert.equal(fx.host.catalog.get(id).roleHistory, undefined);

  // Switch to the editor role.
  await fx.coordinator.setSessionRole(id, 'editor');
  assert.equal(fx.releaseCalls.length, releases + 1);
  const switched = fx.host.view(id);
  assert.equal(switched.session.agent?.id, 'editor');
  assert.equal(switched.session.agent?.name, '编辑');
  assert.equal(switched.session.agent?.prompt, '编辑工作说明：先给出改稿，再说明理由。');
  assert.equal(switched.session.profileId, 'editor-model');
  assert.equal(switched.session.model, 'editor-model');
  assert.equal(switched.session.thinkingChoice, 'high');
  assert.equal(switched.session.permission, 'auto');
  assert.ok(!switched.session.managed);
  assert.deepEqual(switched.messages.map((m) => m.text), oldTexts);
  assert.ok(switched.messages.every((m) => m.agentName === '调研员'));
  assert.equal(readFileSync(filePath, 'utf8'), transcriptBefore);
  assert.equal(fx.rawSession(other.id), otherBefore);
  const stored = fx.host.catalog.get(id);
  assert.equal(stored.roleHistory?.length, 1);
  assert.deepEqual(stored.roleHistory![0].from, { id: 'researcher', name: '调研员' });
  assert.deepEqual(stored.roleHistory![0].to, { id: 'editor', name: '编辑' });
  assert.equal(
    stored.roleHistory![0].entryId,
    first.view.messages.at(-1)?.entryId ?? first.view.messages.at(-1)?.id,
  );

  // Repeating the same role does not duplicate boundaries or release again.
  raw = fx.rawSession(id);
  releases = fx.releaseCalls.length;
  await fx.coordinator.setSessionRole(id, 'editor');
  await fx.coordinator.setSessionRole(id, 'editor');
  assert.equal(fx.rawSession(id), raw);
  assert.equal(fx.releaseCalls.length, releases);
  assert.equal(fx.host.catalog.get(id).roleHistory?.length, 1);

  // Next turn uses the new role's instructions, model and thinking choice.
  const second = await fx.run('第二轮：请按编辑方式改稿', [], id);
  assert.equal(second.request.model, 'editor-model');
  assert.equal(second.request.reasoningEffort, 'high');
  assert.match(second.request.system, /编辑工作说明：先给出改稿/);
  assert.doesNotMatch(second.request.system, /调研员工作说明/);
  assert.ok(second.view.messages.length > boundaryCount);
  assert.ok(second.view.messages.slice(0, boundaryCount).every((m) => m.agentName === '调研员'));
  assert.ok(second.view.messages.slice(boundaryCount).every((m) => m.agentName === '编辑'));
  assert.equal(
    second.view.messages.find((m) => m.role === 'user' && m.text.includes('第二轮'))?.agentName,
    '编辑',
  );

  // Editing the role definition only affects future bindings, not this session snapshot.
  fx.settings.agents = fx.settings.agents!.map((agent) =>
    agent.id === 'editor' ? { ...agent, prompt: '编辑工作说明 v2：先压缩再改稿。' } : agent,
  );
  const third = await fx.run('第三轮：沿用绑定说明', [], id);
  assert.match(third.request.system, /编辑工作说明：先给出改稿/);
  assert.doesNotMatch(third.request.system, /编辑工作说明 v2/);
  assert.equal(third.request.model, 'editor-model');

  // Deleting the old role blocks re-binding without changing the current binding.
  fx.settings.agents = fx.settings.agents!.filter((agent) => agent.id !== 'researcher');
  raw = fx.rawSession(id);
  releases = fx.releaseCalls.length;
  await assert.rejects(fx.coordinator.setSessionRole(id, 'researcher'), /找不到 Agent/);
  assert.equal(fx.rawSession(id), raw);
  assert.equal(fx.releaseCalls.length, releases);
  assert.equal(fx.host.catalog.get(id).agent?.id, 'editor');

  const textsBeforeRestart = fx.host.view(id).messages.map((m) => m.text);
  await fx.restart();
  const restored = fx.host.view(id);
  assert.equal(restored.session.agent?.id, 'editor');
  assert.equal(restored.session.agent?.prompt, '编辑工作说明：先给出改稿，再说明理由。');
  assert.deepEqual(restored.messages.map((m) => m.text), textsBeforeRestart);
  assert.ok(restored.messages.slice(0, boundaryCount).every((m) => m.agentName === '调研员'));
  assert.ok(restored.messages.slice(boundaryCount).every((m) => m.agentName === '编辑'));

  // Follow-up after restart still uses the bound editor role and its cached system is replaced.
  const fourth = await fx.run('第四轮：重启后继续', [], id);
  assert.equal(fourth.request.model, 'editor-model');
  assert.equal(fourth.request.reasoningEffort, 'high');
  assert.match(fourth.request.system, /编辑工作说明：先给出改稿/);
  assert.doesNotMatch(fourth.request.system, /调研员工作说明|编辑工作说明 v2/);
  assert.equal(fourth.view.messages.length, textsBeforeRestart.length + 2);
  assert.ok(fourth.view.messages.slice(0, boundaryCount).every((m) => m.agentName === '调研员'));
  assert.ok(fourth.view.messages.slice(boundaryCount).every((m) => m.agentName === '编辑'));
  assert.equal(fx.rawSession(other.id), otherBefore);
});

test('role switch rejects unsafe sessions and bindings before writing', async (t) => {
  const fx = await fixture(t);
  const chat = fx.host.create({
    workspace: fx.workspace,
    title: '评审稿',
    agent: resolveAgentProfile(fx.settings, 'researcher'),
  });
  const id = chat.id;
  await fx.run('先完成一轮', [], id);
  const expectRejected = async (target: string, agentId: string, pattern: RegExp) => {
    const before = fx.rawSession(target);
    const roleBefore = fx.host.catalog.get(target).agent?.id;
    const releases = fx.releaseCalls.length;
    await assert.rejects(fx.coordinator.setSessionRole(target, agentId), pattern);
    assert.equal(fx.rawSession(target), before);
    assert.equal(fx.releaseCalls.length, releases);
    assert.equal(fx.host.catalog.get(target).agent?.id, roleBefore);
  };

  await expectRejected(id, 'ghost', /找不到 Agent/);
  await expectRejected(id, 'locked', /模型暂不可用.*模型设置/);

  const assistant = fx.host.create({ kind: 'assistant' });
  await expectRejected(assistant.id, 'editor', /仅可为本人可编辑的普通会话/);
  const task = fx.host.create({ kind: 'task', taskId: 'task-1' });
  await expectRejected(task.id, 'editor', /仅可为本人可编辑的普通会话/);
  const child = fx.host.create({ kind: 'chat', workspace: fx.workspace, parentId: id });
  await expectRejected(child.id, 'editor', /仅可为本人可编辑的普通会话/);
  const archived = fx.host.create({ workspace: fx.workspace });
  fx.host.update(archived.id, { archived: true });
  await expectRejected(archived.id, 'editor', /仅可为本人可编辑的普通会话/);

  const managed = fx.coordinator.manager.managed.bind(fx.coordinator.manager);
  fx.coordinator.manager.managed = () => true;
  try {
    await expectRejected(id, 'editor', /仅可为本人可编辑的普通会话/);
  } finally {
    fx.coordinator.manager.managed = managed;
  }

  let s = fx.host.catalog.get(id);
  s.quota = { resetAt: Date.now() + 60_000, queuedAt: Date.now(), state: 'blocked', reason: '配额不足' };
  fx.host.catalog.save(s);
  await expectRejected(id, 'editor', /空闲/);
  s = fx.host.catalog.get(id);
  s.quota = undefined;
  fx.host.catalog.save(s);

  s = fx.host.catalog.get(id);
  s.goal = { version: 'goal-1', objective: '完成评审', status: 'active', attempts: 0, updated: Date.now() };
  fx.host.catalog.save(s);
  await expectRejected(id, 'editor', /空闲/);
  s = fx.host.catalog.get(id);
  s.goal = undefined;
  fx.host.catalog.save(s);

  fx.host.catalog.admit(fx.host.catalog.get(id), {
    id: 'queued-role',
    text: '排队消息',
    mode: 'followUp',
    status: 'queued',
    attachments: [],
  });
  await expectRejected(id, 'editor', /空闲/);
  fx.host.catalog.removeQueued('queued-role', id);

  fx.host.catalog.db
    .prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)')
    .run('u-role', id, 'call-u-role', 'external', Date.now());
  await expectRejected(id, 'editor', /空闲/);
  fx.host.catalog.db.prepare('DELETE FROM external_calls WHERE id=?').run('u-role');

  const delegated = fx.host.create({
    kind: 'chat',
    workspace: fx.workspace,
    parentId: id,
    title: '子任务 · 调研',
  });
  delegated.status = 'running';
  fx.host.catalog.save(delegated);
  fx.host.catalog.db.prepare('INSERT INTO pi_delegations(child,owner) VALUES(?,?)').run(delegated.id, id);
  await expectRejected(id, 'editor', /子任务/);
  fx.host.catalog.db.prepare('DELETE FROM pi_delegations WHERE child=?').run(delegated.id);
  fx.host.catalog.forget(delegated.id);

  // Real running turn held mid-request.
  const beforeHeld = fx.requests.length;
  const open = fx.hold();
  fx.calls.push('done');
  fx.host.send({ type: 'send', text: '保持运行', id });
  await waitFor(
    () => fx.host.catalog.get(id).status === 'running' && fx.requests.length > beforeHeld,
    '会话未进入运行状态',
  );
  await expectRejected(id, 'editor', /空闲/);
  open();
  await waitFor(() => fx.host.catalog.get(id).status === 'idle', '会话未回到空闲');

  // Real pending write approval.
  const beforePending = fx.requests.length;
  fx.calls.push({ name: 'write', args: { path: 'blocked.txt', content: '不应写入' } }, 'done');
  fx.host.send({ type: 'send', text: '请求写入', id });
  await waitFor(
    () =>
      fx.host.catalog.get(id).status === 'waiting' &&
      fx.host.pending(id).length > 0 &&
      fx.requests.length > beforePending,
    '未出现待批操作',
  );
  await expectRejected(id, 'editor', /空闲/);
  fx.host.answer(id, fx.host.pending(id)[0].id, false, 'user');
  await waitFor(() => fx.host.catalog.get(id).status === 'idle', '拒绝写入后未回到空闲');
  assert.ok(!existsSync(join(fx.workspace, 'blocked.txt')));

  // Once safe again the switch succeeds.
  await fx.coordinator.setSessionRole(id, 'editor');
  assert.equal(fx.host.catalog.get(id).agent?.id, 'editor');
});

test('default assistant history stays null, legacy role history attributes all messages, forks keep boundaries', async (t) => {
  const fx = await fixture(t);
  const plain = fx.host.create({ workspace: fx.workspace, title: '无角色会话' });
  const first = await fx.run('默认助理回复', [], plain.id);
  assert.ok(first.view.messages.length >= 2);
  assert.ok(first.view.messages.every((m) => m.agentName === null));
  const plainOldTexts = first.view.messages.map((m) => m.text);
  const plainOldCount = plainOldTexts.length;

  await fx.coordinator.setSessionRole(plain.id, 'researcher');
  const afterSwitch = fx.host.view(plain.id);
  assert.deepEqual(afterSwitch.messages.map((m) => m.text), plainOldTexts);
  assert.ok(afterSwitch.messages.every((m) => m.agentName === null));

  const second = await fx.run('换主后的回复', [], plain.id);
  assert.match(second.request.system, /调研员工作说明/);
  assert.ok(second.view.messages.slice(0, plainOldCount).every((m) => m.agentName === null));
  assert.ok(second.view.messages.slice(plainOldCount).every((m) => m.agentName === '调研员'));

  await fx.restart();
  const restored = fx.host.view(plain.id);
  assert.ok(restored.messages.slice(0, plainOldCount).every((m) => m.agentName === null));
  assert.ok(restored.messages.slice(plainOldCount).every((m) => m.agentName === '调研员'));

  // Legacy sessions created with a role have no boundary rows; all history uses the bound snapshot.
  const legacy = fx.host.create({
    workspace: fx.workspace,
    title: '旧角色会话',
    agent: resolveAgentProfile(fx.settings, 'researcher'),
  });
  const legacyTurn = await fx.run('旧会话消息', [], legacy.id);
  assert.equal(fx.host.catalog.get(legacy.id).roleHistory, undefined);
  assert.ok(legacyTurn.view.messages.every((m) => m.agentName === '调研员'));

  const raw = fx.rawSession(legacy.id);
  const releases = fx.releaseCalls.length;
  await fx.coordinator.setSessionRole(legacy.id, 'researcher');
  assert.equal(fx.rawSession(legacy.id), raw);
  assert.equal(fx.releaseCalls.length, releases);
  assert.equal(fx.host.catalog.get(legacy.id).roleHistory, undefined);

  // Forked copies keep the historical attribution and cannot be re-bound as root sessions.
  const forked = await fx.host.fork(plain.id);
  const forkedView = fx.host.view(forked);
  assert.ok(forkedView.messages.slice(0, plainOldCount).every((m) => m.agentName === null));
  assert.ok(forkedView.messages.slice(plainOldCount).every((m) => m.agentName === '调研员'));
  await assert.rejects(fx.coordinator.setSessionRole(forked, 'editor'), /仅可为本人可编辑的普通会话/);
});

test('restoring the general assistant clears the binding for future turns only', async (t) => {
  const fx = await fixture(t);
  const chat = fx.host.create({ workspace: fx.workspace });
  const { id } = chat;
  fx.host.update(id, { permission: 'ask' });
  await fx.coordinator.setSessionRole(id, 'editor');
  const first = await fx.run('整理提纲', [], id);
  assert.match(first.request.system, /编辑工作说明/);
  const oldCount = first.view.messages.length;
  const history = fx.rawSession(id);
  await assert.rejects(fx.coordinator.setSessionRole(id, ''), /请选择角色/);
  await assert.rejects(fx.coordinator.setSessionRole(id, undefined as never), /请选择角色/);
  assert.equal(fx.rawSession(id), history);
  await fx.coordinator.setSessionRole(id, null);
  const stored = fx.host.catalog.get(id);
  assert.equal(stored.agent, undefined);
  assert.equal(stored.permission, 'ask');
  assert.equal(stored.roleHistory?.at(-1)?.to, null);
  const releases = fx.releaseCalls.length;
  await fx.coordinator.setSessionRole(id, null);
  assert.equal(fx.releaseCalls.length, releases);
  const second = await fx.run('继续', [], id);
  assert.doesNotMatch(second.request.system, /编辑工作说明/);
  assert.equal(second.request.model, 'fixture');
  assert.equal(second.request.reasoningEffort, undefined);
  const authors = second.view.messages.map((message) => message.agentName);
  assert.ok(authors.length > oldCount);
  assert.ok(authors.slice(0, oldCount).every((name) => name === '编辑'));
  assert.ok(authors.slice(oldCount).every((name) => name === null));
  await fx.restart();
  assert.deepEqual(fx.host.view(id).messages.map((m) => m.agentName), authors);
  const fork = await fx.host.fork(id);
  assert.deepEqual(fx.host.view(fork).messages.map((m) => m.agentName), authors);
  await assert.rejects(fx.coordinator.setSessionRole(fork, null), /仅可为本人可编辑/);
  const assistant = fx.host.create({ kind: 'assistant' });
  await assert.rejects(fx.coordinator.setSessionRole(assistant.id, null), /仅可为本人可编辑/);
});

test('a side fork anchors its own copied prefix, and does not import later root messages', async (t) => {
  const { sideHistory } = await import('../src/pi/renderer/side-history');
  const fx = await fixture(t);
  const session = fx.host.create({ workspace: fx.workspace, title: '对照记录' });
  const initial = await fx.run('核对原稿', [], session.id);
  const fork = await fx.host.fork(session.id, undefined, true);
  const root = initial.view.messages;
  const side = fx.host.view(fork);
  assert.equal(side.session.sideHistoryEnd, root.at(-1)?.entryId ?? root.at(-1)?.id);
  assert.equal(side.session.permission, session.permission);
  assert.deepEqual(sideHistory(side, [session]), { title: session.title, recent: [], empty: true });
  const answer = await fx.run('请单独说明标题', [], fork);
  await fx.run('补充主会话', [], session.id);
  const newer = answer.view.messages.slice(root.length);
  assert.ok(newer.some(m => m.text === '请单独说明标题'));
  await fx.restart();
  const again = fx.host.view(fork);
  assert.deepEqual(sideHistory(again, [session])?.recent.map(m => m.text), newer.map(m => m.text));
  assert.equal(sideHistory(again, [])?.title, undefined);
  assert.equal(sideHistory(again, [{ ...session, managed: true }])?.title, undefined);
  assert.equal(sideHistory({ ...again, messages: newer }, [session]), undefined);
  assert.equal(sideHistory({ ...again, session: { ...again.session, isChild: true } }, [session]), undefined);
  assert.equal(sideHistory(fx.host.view(session.id), [session]), undefined);
  const ordinary = await fx.host.fork(session.id);
  assert.equal(fx.host.view(ordinary).session.sideHistoryEnd, undefined);
});

test('drag pins only once, menu can unpin, and both survive restarts without changing project rights', async (t) => {
  const { sessionDrop } = await import('../src/pi/renderer/session-drag');
  const { readOrganization } = await import('../src/pi/renderer/sidebar-organization');
  const fx = await fixture(t);
  const original = fx.host.create({ workspace: fx.workspace });
  const { id, workspace, permission } = original;
  for (const pinned of [true, false]) {
    const chat = fx.host.view(id).session;
    const action = sessionDrop(chat, chat, false, readOrganization(undefined), { kind: 'pin' });
    if (pinned) {
      assert.ok(action?.type === 'update');
      assert.deepEqual(action.patch, { pinned: true });
      await fx.host.update(action.id, action.patch);
    } else {
      assert.equal(action, undefined, 'a repeat drop cannot unpin');
      assert.equal(fx.host.view(id).session.pinned, true);
      await fx.host.update(id, { pinned: !chat.pinned });
    }
    await fx.restart();
    const stored = fx.host.view(id).session;
    assert.equal(stored.workspace, workspace);
    assert.equal(stored.pinned, pinned);
    assert.equal(stored.permission, permission);
    assert.equal(stored.kind, 'chat');
    assert.equal(stored.managed, undefined);
    assert.equal(stored.taskId, undefined);
    assert.equal(fx.requests.length, 0);
  }
});
