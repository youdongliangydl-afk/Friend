import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import type { Pending, Settings } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';

const settings: Settings = {
  profiles: [],
  defaultMode: 'steer',
  permission: 'ask',
  webProvider: 'duckduckgo',
  webConfigured: true,
};

type StoredEvent = { type: string; detail: unknown };

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-session-tool-trust-')));
  const events: StoredEvent[] = [];
  const host = new PiHost(
    root,
    '',
    {
      get: () => settings,
      model() {
        throw Error('session tool trust tests must not start a model');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  host.extension = {
    event(_session, type, detail) {
      events.push({ type, detail });
    },
  };
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, host, events };
}

function attach(host: PiHost, session: StoredSession) {
  const sent: ToWorker[] = [];
  const pending = new Map<string, Pending>();
  const runner = {
    ready: true,
    pending,
    questionTimers: new Map<string, NodeJS.Timeout>(),
    revision: 0,
    messages: [],
    delta: '',
    outgoing: [] as ToWorker[],
    tools: [] as string[],
    callbacks: new Map(),
    remotes: new Map(),
    child: {
      connected: true,
      exitCode: 0,
      signalCode: null,
      send: (command: ToWorker, callback?: (error?: Error | null) => void) => {
        sent.push(command);
        callback?.(null);
      },
      kill: () => true,
    },
    compacting: false,
  };
  const internals = host as unknown as {
    live: Map<string, unknown>;
    receive(session: StoredSession, runner: unknown, event: FromWorker): void;
  };
  internals.live.set(session.id, runner);
  const request = (fields: Partial<Pending> = {}): Pending => {
    const request: Pending = {
      id: randomUUID(),
      kind: 'approval',
      revision: runner.revision,
      title: '写入 fixture.txt',
      detail: '',
      tool: 'write',
      risk: 'write',
      ...fields,
    };
    internals.receive(session, runner, { type: 'request', request });
    return request;
  };
  const settle = () => internals.receive(session, runner, { type: 'settled', aborted: false });
  return { runner, sent, request, settle };
}

function decision(host: PiHost, id: string) {
  const row = host.catalog.db
    .prepare('SELECT actor, tool, approved FROM decisions WHERE id=?')
    .get(id) as { actor: string; tool: string | null; approved: number } | undefined;
  return row ? { ...row } : undefined;
}

function requestEvents(events: StoredEvent[], id: string) {
  return events.filter(
    (event) => event.type === 'request' && (event.detail as Pending | undefined)?.id === id,
  ).length;
}

function answerFor(sent: ToWorker[], id: string) {
  const command = sent.find((item) => item.type === 'answer' && item.id === id);
  return command?.type === 'answer' ? command : undefined;
}

function allowlistOf(host: PiHost) {
  return (host as unknown as { sessionToolAllowlist: Map<string, Set<string>> }).sessionToolAllowlist;
}

test('allowing a pending write records policy, clears pending and auto-approves later writes', (t) => {
  const { host, events } = fixture(t);
  const session = host.create({ title: '本会话写入信任' });
  const ui = attach(host, session);
  assert.equal(host.view(session.id).toolAllowlist, undefined);

  const first = ui.request({ title: '写入 first.txt', target: 'first.txt' });
  assert.equal(host.view(session.id).pending.length, 1);
  assert.equal(requestEvents(events, first.id), 1);
  assert.equal(decision(host, first.id), undefined);

  host.answer(session.id, first.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).pending, []);
  assert.equal(ui.runner.pending.has(first.id), false);
  assert.equal(requestEvents(events, first.id), 1, '用户批准只发出 answer，不应重复发出 request');
  assert.deepEqual(decision(host, first.id), { actor: 'policy', tool: 'write', approved: 1 });
  assert.deepEqual(host.view(session.id).toolAllowlist, ['write']);
  assert.equal(answerFor(ui.sent, first.id)?.value, true);

  events.length = 0;
  const second = ui.request({ title: '写入 second.txt', target: 'second.txt' });
  assert.equal(ui.runner.pending.has(second.id), false);
  assert.equal(host.view(session.id).pending.length, 0);
  assert.equal(requestEvents(events, second.id), 0, '已信任的 write 不应再发出待批准事件');
  assert.deepEqual(decision(host, second.id), { actor: 'policy', tool: 'write', approved: 1 });
  assert.equal(answerFor(ui.sent, second.id)?.value, true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['write']);
});

test('edit trust does not authorize write, write trust does not authorize run_shell, and chats do not share trust', (t) => {
  const { host, events } = fixture(t);
  const session = host.create({ title: '只信任 edit' });
  const ui = attach(host, session);

  const edit = ui.request({
    tool: 'edit',
    risk: 'write',
    title: '编辑 note.txt',
    target: 'note.txt',
  });
  host.answer(session.id, edit.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['edit']);

  events.length = 0;
  const write = ui.request({ title: '写入 note.txt', target: 'note.txt' });
  assert.equal(ui.runner.pending.has(write.id), true, '只信任 edit 时 write 必须重新询问');
  assert.equal(requestEvents(events, write.id), 1);
  assert.equal(decision(host, write.id), undefined);
  host.answer(session.id, write.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['edit', 'write']);

  events.length = 0;
  const shell = ui.request({
    tool: 'run_shell',
    risk: 'execute',
    title: '执行终端命令',
    detail: 'pwd',
  });
  assert.equal(ui.runner.pending.has(shell.id), true, 'write 信任绝不能自动批准 run_shell');
  assert.equal(requestEvents(events, shell.id), 1);
  assert.equal(decision(host, shell.id), undefined);
  host.answer(session.id, shell.id, false);

  const other = host.create({ title: '另一个会话' });
  const otherUi = attach(host, other);
  events.length = 0;
  const otherWrite = otherUi.request({ title: '写入 other.txt', target: 'other.txt' });
  assert.equal(otherUi.runner.pending.has(otherWrite.id), true, '其他会话不得继承信任');
  assert.equal(requestEvents(events, otherWrite.id), 1);
  assert.equal(host.view(other.id).toolAllowlist, undefined);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['edit', 'write']);
});

test('revoke removes only the named tool and the next write asks again', (t) => {
  const { host, events } = fixture(t);
  const session = host.create({ title: '撤销写入信任' });
  const ui = attach(host, session);

  const write = ui.request();
  host.answer(session.id, write.id, true, 'user', true);
  const edit = ui.request({ tool: 'edit', risk: 'write', title: '编辑 file.txt' });
  host.answer(session.id, edit.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['write', 'edit']);

  host.revokeToolAllowance(session.id, 'write');
  assert.deepEqual(host.view(session.id).toolAllowlist, ['edit']);
  assert.equal(allowlistOf(host).get(session.id)?.has('write'), false);

  events.length = 0;
  const afterRevoke = ui.request({ title: '再次写入 file.txt' });
  assert.equal(ui.runner.pending.has(afterRevoke.id), true, '撤销后下一次 write 必须重新弹出审批');
  assert.equal(requestEvents(events, afterRevoke.id), 1);
  assert.equal(decision(host, afterRevoke.id), undefined);
  host.answer(session.id, afterRevoke.id, false);

  events.length = 0;
  const editAgain = ui.request({ tool: 'edit', risk: 'write', title: '再次编辑 file.txt' });
  assert.equal(ui.runner.pending.has(editAgain.id), false, '撤销 write 不应影响 edit');
  assert.equal(requestEvents(events, editAgain.id), 0);
  assert.deepEqual(decision(host, editAgain.id), { actor: 'policy', tool: 'edit', approved: 1 });

  host.revokeToolAllowance(session.id, 'edit');
  assert.equal(host.view(session.id).toolAllowlist, undefined);
  events.length = 0;
  const editLast = ui.request({ tool: 'edit', risk: 'write', title: '最后编辑 file.txt' });
  assert.equal(ui.runner.pending.has(editLast.id), true);
  assert.equal(requestEvents(events, editLast.id), 1);
});

test('switching projects clears tool trust', async (t) => {
  const { host, root, events } = fixture(t);
  const session = host.create({ title: '切换项目清空信任' });
  const ui = attach(host, session);
  const write = ui.request();
  host.answer(session.id, write.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['write']);
  ui.settle();
  assert.equal(host.view(session.id).session.status, 'idle');

  const project = join(root, 'switched-project');
  mkdirSync(project, { recursive: true });
  await host.switchProject(session.id, { workspace: project, temporary: false }, () => {});
  assert.equal(host.view(session.id).session.workspace, project);
  assert.equal(host.view(session.id).toolAllowlist, undefined);
  assert.equal(allowlistOf(host).has(session.id), false);

  events.length = 0;
  const next = attach(host, session);
  const nextWrite = next.request({ title: '切换项目后写入' });
  assert.equal(host.view(session.id).pending.length, 1, '切换项目后 write 必须重新审批');
  assert.equal(requestEvents(events, nextWrite.id), 1);
  assert.equal(decision(host, nextWrite.id), undefined);
});

test('archiving clears tool trust and unarchiving does not restore it', (t) => {
  const { host, events } = fixture(t);
  const session = host.create({ title: '归档清空信任' });
  const ui = attach(host, session);
  const write = ui.request();
  host.answer(session.id, write.id, true, 'user', true);
  ui.settle();

  host.update(session.id, { archived: true });
  assert.equal(host.view(session.id).session.archived, true);
  assert.equal(host.view(session.id).toolAllowlist, undefined);
  assert.equal(allowlistOf(host).has(session.id), false);
  host.update(session.id, { archived: false });
  assert.equal(host.view(session.id).toolAllowlist, undefined);

  events.length = 0;
  const next = attach(host, session);
  const nextWrite = next.request({ title: '恢复后写入' });
  assert.equal(host.view(session.id).pending.length, 1);
  assert.equal(requestEvents(events, nextWrite.id), 1);
});

test('forgetting a session clears its tool trust', async (t) => {
  const { host } = fixture(t);
  const session = host.create({ title: '遗忘清空信任' });
  const ui = attach(host, session);
  const write = ui.request();
  host.answer(session.id, write.id, true, 'user', true);
  assert.deepEqual(host.view(session.id).toolAllowlist, ['write']);

  await host.forget(session.id);
  assert.equal(host.catalog.sessions.has(session.id), false);
  assert.equal(allowlistOf(host).has(session.id), false);
});

test('alwaysAllowTool refuses questions, plans, tests, shell, external, non-chat, delegated and managed requests', (t) => {
  const { host } = fixture(t);
  const denied = /只有普通会话的 write\/edit 文件写入审批可以设置本会话始终允许。/;

  const reject = (
    sessionId: string,
    request: Pending,
    value: boolean | string,
    pattern: RegExp,
    cleanup: boolean | string,
  ) => {
    assert.equal(host.pending(sessionId).some((item) => item.id === request.id), true);
    assert.throws(() => host.answer(sessionId, request.id, value, 'user', true), pattern);
    assert.equal(host.pending(sessionId).some((item) => item.id === request.id), true, '被拒绝后请求仍待处理');
    assert.equal(decision(host, request.id), undefined, '被拒绝后不得记录决定');
    assert.equal(host.view(sessionId).toolAllowlist, undefined, '被拒绝后不得添加工具信任');
    host.answer(sessionId, request.id, cleanup);
    assert.equal(host.pending(sessionId).length, 0);
  };
  const create = (changes: Partial<StoredSession> = {}) => {
    const session = host.create({ title: '拒绝 alwaysAllow' });
    Object.assign(session, changes);
    host.catalog.save(session);
    return { session, ui: attach(host, session) };
  };
  const unable = /只有批准操作才能设置本会话始终允许。/;

  {
    const { session, ui } = create();
    const question = ui.request({
      kind: 'question',
      tool: 'ask_user',
      risk: undefined,
      title: '选一个',
      detail: '',
      options: ['A', 'B'],
      recommendedOption: 'A',
    });
    reject(session.id, question, 'A', unable, 'B');
  }
  for (const [label, fields] of [
    ['plan', { tool: 'confirm_plan', risk: 'plan' }],
    ['run_tests', { tool: 'run_tests', risk: 'execute' }],
    ['run_shell-with-write-risk', { tool: 'run_shell', risk: 'write' }],
  ] as const) {
    const { session, ui } = create();
    const request = ui.request({ ...fields });
    reject(session.id, request, true, denied, true);
    assert.equal(host.view(session.id).toolAllowlist, undefined, label + ' 不得获得信任');
  }
  {
    const { session, ui } = create();
    const external = ui.request({
      tool: 'mcp_call',
      risk: 'external',
      callId: 'call_external',
      target: 'https://example.test/tool',
      detail: 'external call',
    });
    reject(session.id, external, true, denied, false);
  }
  for (const kind of ['task', 'assistant'] as const) {
    const { session, ui } = create({ kind });
    reject(session.id, ui.request(), true, denied, true);
  }
  for (const [label, changes] of [
    ['taskId', { taskId: randomUUID() }],
    ['takeover', { takeover: true }],
    ['isChild', { isChild: true }],
  ] as const) {
    const { session, ui } = create(changes);
    reject(session.id, ui.request(), true, denied, true);
    assert.equal(host.view(session.id).toolAllowlist, undefined, label + ' 不得获得信任');
  }
  for (const [label, flag] of [
    ['managed', 'managed'],
    ['delegated', 'isDelegatedChild'],
  ] as const) {
    const original = host.extension;
    host.extension = { ...original, [flag]: () => true };
    try {
      const session = host.create({ title: '托管拒绝' });
      const ui = attach(host, session);
      reject(session.id, ui.request(), true, denied, true);
      assert.equal(host.view(session.id).toolAllowlist, undefined, label + ' 不得获得信任');
    } finally {
      host.extension = original;
    }
  }
});

test('a concrete overwrite only authorizes the reviewed operation', t => {
  const { host } = fixture(t);
  const session = host.create({ title: '核对变更' });
  const ui = attach(host, session);
  const proposal = { tool: 'edit', before: 'old', after: 'new' };
  const first = ui.request(proposal);
  assert.throws(() => host.answer(session.id, first.id, true, 'user', true), /始终允许/);
  host.answer(session.id, first.id, true);
  assert.equal(host.view(session.id).toolAllowlist, undefined);
  const second = ui.request(proposal);
  assert.ok(ui.runner.pending.has(second.id));
  host.answer(session.id, second.id, false);
});

test('a Work recheck rejects a repeat write and requires explicit test approval even with all permissions', t => {
  const { host } = fixture(t);
  const session = host.create({ title: '复核' });
  session.permission = 'allPermissions';
  const ui = attach(host, session);
  Object.assign(ui.runner, { userRequestId: 'work-recheck-fixture' });
  const write = ui.request({ before: 'old', after: 'new', tool: 'edit' });
  assert.equal(ui.runner.pending.has(write.id), false);
  assert.ok(ui.sent.some(c => c.type === 'answer' && c.id === write.id && c.value === false));
  const request = ui.request({ tool: 'run_tests', risk: 'execute', title: '项目测试' });
  assert.ok(ui.runner.pending.has(request.id));
  assert.throws(() => host.answer(session.id, request.id, true, 'policy'), /单次批准/);
  host.answer(session.id, request.id, true);
  assert.equal(decision(host, request.id)?.actor, 'user');
});
