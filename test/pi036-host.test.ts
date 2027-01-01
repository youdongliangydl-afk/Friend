import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import {
  approvalLifetime,
  workVoiceDecide,
  workVoicePending,
  workVoiceRevoke,
  type VoiceApprovalScope,
} from '../src/pi/execution-approval';
import { PiHost } from '../src/pi/host';
import { RunnerEffects } from '../src/pi/runner-effects';
import type { Pending, Settings } from '../src/pi/shared';
import { effectReceipt, effectSpec } from '../src/pi/tool-effect-contract';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';

const timeout = { timeout: 10_000 };

function deletion(count: number, version: string) {
  return {
    server: 'files',
    tool: 'delete_files',
    arguments: {
      permanent: true,
      folder: '旧版导出',
      paths: Array.from({ length: count }, (_, i) => '旧版导出/' + String(i + 1).padStart(2, '0') + '.csv'),
      version,
    },
  };
}

// Run the host, worker tool entry points, and durable ledger in-process.
// The worker transport, Work grant source, and external file service are fixtures.
function fixture(t: TestContext, managed = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-036-host-')));
  const settings: Settings = {
    profiles: [], defaultMode: 'steer', permission: 'allPermissions',
    webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(root, '', {
    get: () => settings,
    web: () => ({ provider: 'duckduckgo' }),
    model: () => { throw Error('The fixture has no real model.'); },
  }, () => {});
  const assistant = host.create({ kind: 'assistant' });
  const session = managed ? host.create({ kind: 'task', taskId: randomUUID() }) : host.create({ kind: 'chat' });
  // Manager keeps the detached fallback on its own task, independent of the live owner policy.
  if (managed) session.permission='ask';
  const owner = managed ? assistant : session;
  const policy = { allowed: true, generation: 1, remoteFailure: false };
  let delegationId = randomUUID();
  if (managed) {
    host.extension = {
      managed: candidate => candidate.id === owner.id || candidate.id === session.id,
      authorize: candidate => candidate.id === session.id ? policy.allowed : undefined,
      toolAuthority: candidate => candidate.id === session.id
        ? { taskId: session.taskId!, runId: 'fixture-run', authority: policy.generation, delegationId }
        : undefined,
      reviewUsageBinding: candidate => candidate.id === session.id
        ? { role: 'work', taskId: session.taskId!, owner: owner.id, runId: 'fixture-run', delegationId }
        : undefined,
    };
  }
  session.status = 'running';
  session.piSessionId = randomUUID();
  const runner = {
    userRequestId: '',
    tools: ['read', 'write', 'edit', 'mcp_call', 'run_shell'],
    ready: true,
    revision: 0,
    messages: [],
    pending: new Map<string, Pending>(),
    questionTimers: new Map(),
    remotes: new Map(),
    effects: undefined as RunnerEffects | undefined,
  };
  const live = Reflect.get(host, 'live') as Map<string, typeof runner>;
  live.set(session.id, runner);
  const control = new AbortController();
  t.after(async () => {
    control.abort();
    live.clear();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const effects = runner.effects = new RunnerEffects(host, session, runner, lstatSync(session.workspace, { bigint: true }));
  const dispatched: unknown[] = [];
  const tools = createPiTools({
    workspace: session.workspace,
    authorize: (request, signal) => host.confirm(session.id, request, signal),
    effect: async command => effects.local(command, runner.revision),
    onReceipt: async receipt => {
      const effect = effectReceipt(receipt);
      if (effect) return effects.local({ phase: 'receipt', ...effect }, runner.revision);
    },
    mcp: {
      tools: async () => [{
        server: 'files', tool: 'delete_files', name: 'files_delete_files', description: '隔离合成文件服务',
        source: 'global', exposure: 'direct', readOnly: false, inputSchema: { type: 'object' },
      }],
      call: async (server, tool, args) => {
        assert.deepEqual([server, tool], ['files', 'delete_files']);
        dispatched.push(structuredClone(args));
        if (policy.remoteFailure) throw Error('合成服务未回复');
        return { text: JSON.stringify({ deleted: (args.paths as string[]).length }), images: 0, isError: false };
      },
    },
  });
  async function run(tool: string, args: Record<string, unknown>) {
    const definition = tools.find(entry => entry.name === tool);
    assert.ok(definition, tool);
    return (await definition.execute(randomUUID(), args, control.signal, undefined, undefined as never)).details as PiToolReceipt;
  }
  function admit(target: typeof session, id: string, text: string, internal = false, consumed = true) {
    host.catalog.admit(target, { id, text, mode: 'steer', status: 'queued', attachments: [] }, internal);
    if (consumed) assert.equal(host.catalog.mark(id, target.id, 'consumed', randomUUID()), true);
  }
  function turn() {
    runner.userRequestId = randomUUID();
    admit(session, runner.userRequestId, '更新本轮合成资料', managed);
  }
  function voiceTurn(options: { internal?: boolean; consumed?: boolean } = {}): VoiceApprovalScope {
    delegationId = 'voice-' + randomUUID();
    admit(owner, delegationId, '【语音转写】整理旧版导出', options.internal, options.consumed);
    turn();
    return { owner: owner.id, callId: randomUUID(), requestIds: new Set([delegationId]) };
  }
  async function pending(count = 1) {
    for (let i = 0; i < 200; i++) {
      const cards = host.view(owner.id).pending;
      if (cards.length === count) return cards;
      await setTimeout(5);
    }
    assert.fail('未得到预期数量的核对卡片');
  }
  function shell(command: string) {
    const callId = randomUUID();
    const claim = effects.local({ phase: 'reserve', ...effectSpec('run_shell', callId, { command }) }, runner.revision);
    assert.equal(claim.kind, 'reserved');
    return host.confirm(session.id, {
      callId, tool: 'run_shell', risk: 'execute', title: '运行命令', detail: command, target: session.workspace,
    }, control.signal);
  }
  function decisions(id: string) {
    return host.catalog.db.prepare('SELECT actor,approved FROM decisions WHERE id=? AND sid=?').all(id, session.id)
      .map(record => [record.actor, record.approved]);
  }
  turn();
  return { host, session, owner, policy, run, pending, voiceTurn, shell, dispatched, decisions };
}

for (const managed of [false, true]) {
  test((managed ? '受管任务' : '普通 Work') + ' 自动执行普通读写、创建和覆盖', timeout, async t => {
    const f = fixture(t, managed);
    const path = '排期.txt';
    const file = join(f.session.workspace, path);
    assert.equal((await f.run('write', { path, content: '周三' })).status, 'ok');
    assert.equal((await f.run('read', { path })).status, 'ok');
    assert.equal((await f.run('edit', { path, oldText: '周三', newText: '周四' })).status, 'ok');
    assert.equal(readFileSync(file, 'utf8'), '周四');
    assert.deepEqual(f.host.view(f.owner.id).pending, []);
    const decisions = f.host.catalog.db.prepare('SELECT actor FROM decisions WHERE sid=?').all(f.session.id);
    assert.ok(decisions.every(decision => decision.actor !== 'user'));
  });
}

test('受管任务遵守本人逐项审批，管理器不能代答', timeout, async t => {
  const f=fixture(t,true);
  f.owner.permission='ask';
  const path='项目.txt';
  const creation=f.run('write',{path,content:'周三'});
  const [item]=await f.pending();
  assert.equal(item.tool,'write');
  f.host.answer(f.session.id,item.id,true,'manager');
  assert.equal(f.decisions(item.id).length,0);
  f.host.answer(f.owner.id,item.id,false);
  assert.equal((await creation).status,'rejected');
  assert.equal(existsSync(join(f.session.workspace,path)),false);
});

test('显式逐项审批保留原写入卡，拒绝不创建文件', timeout, async t => {
  const f = fixture(t);
  f.host.update(f.session.id, { permission: 'ask' });
  const path = '排期.txt';
  const creation = f.run('write', { path, content: '周三' });
  const [card] = await f.pending();
  assert.equal(card.tool, 'write');
  assert.equal(card.target, join(f.session.workspace, path));
  assert.equal(existsSync(card.target!), false);
  f.host.answer(f.session.id, card.id, false);
  assert.equal((await creation).status, 'rejected');
  assert.equal(existsSync(card.target!), false);
  assert.deepEqual(f.decisions(card.id), [['user', 0]]);
});

test('受管任务的原授权拒绝时，自动执行不写入也不开放审批', timeout, async t => {
  const f = fixture(t, true);
  f.policy.allowed = false;
  const path = '排期.txt';
  const result = await f.run('write', { path, content: '周三' });
  assert.equal(result.status, 'rejected');
  assert.equal(existsSync(join(f.session.workspace, path)), false);
  assert.deepEqual(f.host.pending(f.session.id), []);
  assert.deepEqual(f.host.view(f.owner.id).pending, []);
});

test('复合 Shell 的永久操作只有本人能决定，切换自动执行也不能放行', timeout, async t => {
  const f = fixture(t);
  const path = join(f.session.workspace, '旧版.csv');
  writeFileSync(path, '合成原始文件');
  f.host.update(f.session.id, { permission: 'ask' });
  // This request reaches the real host only. No shell process executes the command.
  const requested = f.shell("printf '%s' 核对 && rm -- '旧版.csv'");
  const [card] = await f.pending();
  f.host.update(f.session.id, { permission: 'allPermissions' });
  assert.equal(f.host.pending(f.session.id)[0]?.id, card.id);
  f.host.answer(f.session.id, card.id, true, 'manager');
  assert.throws(() => f.host.answer(f.session.id, card.id, true, 'policy'));
  assert.throws(() => f.host.answer(f.session.id, card.id, true, 'user', true));
  assert.deepEqual(f.decisions(card.id), []);
  f.host.answer(f.session.id, card.id, false);
  assert.equal(await requested, false);
  assert.throws(() => f.host.answer(f.session.id, card.id, true));
  assert.equal(readFileSync(path, 'utf8'), '合成原始文件');
});

test('复核复合命令的文件版本，替换原文件即使同名也使批准失效', timeout, async t => {
  const f = fixture(t);
  const path = join(f.session.workspace, '旧版.csv');
  writeFileSync(path, '合成原始文件');
  const operation = f.shell("printf '%s' 核对 && rm -- '旧版.csv'");
  const [card] = await f.pending();
  writeFileSync(path, '本人已编辑的新版，内容不同');
  const stopped = assert.rejects(operation, /失效|变化/);
  assert.throws(() => f.host.answer(f.session.id, card.id, true));
  await stopped;
  assert.equal(readFileSync(path, 'utf8'), '本人已编辑的新版，内容不同');
  assert.equal(f.decisions(card.id).some(([, value]) => value === 1), false);
});

test('受管 MCP 高危操作投影到原语音本人并由 Work 与语音共享一次消费', timeout, async t => {
  const f = fixture(t, true);
  const scope = f.voiceTurn();
  const original = [...scope.requestIds][0];
  const origin = f.host.catalog.db.prepare(`SELECT c.state,h.phase,h.entry_id
    FROM commands c JOIN pi_input_handoffs h ON c.id=h.request_id AND c.sid=h.sid
    WHERE c.id=? AND c.sid=?`).get(original, f.owner.id);
  assert.equal(origin?.state, 'consumed');
  assert.equal(origin?.phase, 'received');
  assert.ok(origin?.entry_id);
  assert.equal(f.host.catalog.internal(original, f.owner.id), false);
  const args = deletion(36, 'export-v1');
  const running = f.run('mcp_call', args);
  const [card] = await f.pending();
  const snapshot = workVoicePending(f.host, scope);
  assert.ok(snapshot && Object.isFrozen(snapshot));
  assert.equal(snapshot.requestId, original);
  assert.equal(snapshot.pendingId,card.id);
  assert.notEqual(snapshot.pendingId,snapshot.actionId);
  assert.notEqual(snapshot.pendingId,snapshot.requestId);
  assert.equal(snapshot.count, 36);
  assert.equal(snapshot.unit, '份文件');
  assert.equal(snapshot.targets?.length,36);
  assert.deepEqual(card.consequenceItems,args.arguments.paths);
  assert.deepEqual(snapshot.targets,card.consequenceItems);
  assert.ok(Object.isFrozen(snapshot.targets));
  assert.match(snapshot.target, /旧版导出/);
  assert.match(snapshot.consequence, /永久删除/);
  assert.equal(card.target, 'files/delete_files');
  assert.deepEqual(f.host.view(f.session.id).pending, []);
  assert.deepEqual(f.dispatched, []);
  assert.throws(() => f.host.answer(f.session.id, card.id, true));
  assert.throws(() => f.host.answer(f.owner.id, card.id, true, 'manager'));
  assert.throws(() => f.host.answer(f.owner.id, card.id, true, 'user', true));
  assert.equal(workVoicePending(f.host, { ...scope, callId: randomUUID() }), undefined);
  assert.equal(workVoiceDecide(f.host, { ...scope, owner: f.session.id }, snapshot, true), 'expired');
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'accepted');
  assert.throws(() => f.host.answer(f.owner.id, card.id, true));
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'expired');
  assert.equal((await running).status, 'ok');
  assert.deepEqual(f.dispatched, [args.arguments]);
  assert.deepEqual(f.decisions(card.id), [['user', 1]]);
  const replay = await f.run('mcp_call', args);
  assert.equal(replay.status, 'ok');
  assert.equal(replay.replayed, true);
  assert.deepEqual(f.dispatched, [args.arguments]);
  assert.deepEqual(f.host.view(f.owner.id).pending, []);
});

test('本人改口撤销原 36 项，再核对新版本 12 项，Work 先决定后语音不可重放', timeout, async t => {
  const f = fixture(t, true);
  const scope = f.voiceTurn();
  const previous = f.run('mcp_call', deletion(36, 'export-v1'));
  const [oldCard] = await f.pending();
  const old = workVoicePending(f.host, scope);
  assert.ok(old);
  workVoiceRevoke(f.host, scope);
  assert.equal(workVoiceDecide(f.host, scope, old, true), 'expired');
  assert.equal((await previous).status, 'superseded');
  assert.deepEqual(f.dispatched, []);
  const next = { ...f.voiceTurn(), callId: scope.callId };
  const revised = deletion(12, 'export-v2');
  const running = f.run('mcp_call', revised);
  const [card] = await f.pending();
  const snapshot = workVoicePending(f.host, next);
  assert.ok(snapshot);
  assert.equal(snapshot.count, 12);
  assert.notEqual(snapshot.requestId, old.requestId);
  assert.notEqual(snapshot.version, old.version);
  assert.notEqual(snapshot.actionId, old.actionId);
  assert.throws(() => f.host.answer(f.owner.id, oldCard.id, true));
  assert.equal(workVoiceDecide(f.host, next, old, true), 'expired');
  f.host.answer(f.owner.id, card.id, true);
  assert.equal(workVoiceDecide(f.host, next, snapshot, true), 'expired');
  assert.equal((await running).status, 'ok');
  assert.deepEqual(f.dispatched, [revised.arguments]);
});

test('语音明确拒绝只处理一次，过期批准不能派发', timeout, async t => {
  const f = fixture(t, true);
  let scope = f.voiceTurn();
  const declined = f.run('mcp_call', deletion(36, 'export-v1'));
  const [card] = await f.pending();
  const old = workVoicePending(f.host, scope);
  assert.ok(old);
  assert.equal(workVoiceDecide(f.host, scope, old, false), 'rejected');
  assert.equal(workVoiceDecide(f.host, scope, old, true), 'expired');
  assert.equal((await declined).status, 'rejected');
  assert.deepEqual(f.decisions(card.id), [['user', 0]]);

  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  scope = f.voiceTurn();
  const expiring = f.run('mcp_call', deletion(36, 'export-v2'));
  await f.pending();
  const snapshot = workVoicePending(f.host, scope);
  assert.ok(snapshot);
  assert.equal(snapshot.expiresAt, now + approvalLifetime);
  clock.mock.mockImplementation(() => snapshot.expiresAt + 1);
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'expired');
  assert.equal((await expiring).status, 'superseded');
  assert.deepEqual(f.dispatched, []);
});

test('换授权或改动执行参数都不能沿用原同意', timeout, async t => {
  const f = fixture(t, true);
  let scope = f.voiceTurn();
  const lostGrant = f.run('mcp_call', deletion(36, 'export-v1'));
  await f.pending();
  const old = workVoicePending(f.host, scope);
  assert.ok(old);
  f.policy.generation++;
  assert.equal(workVoiceDecide(f.host, scope, old, true), 'expired');
  assert.equal((await lostGrant).status, 'superseded');
  assert.deepEqual(f.dispatched, []);

  scope = f.voiceTurn();
  const args = deletion(36, 'export-v2');
  const changed = f.run('mcp_call', args);
  await f.pending();
  const snapshot = workVoicePending(f.host, scope);
  assert.ok(snapshot);
  args.arguments.paths.splice(12);
  args.arguments.version = 'export-v3';
  // The host snapshot stays bound to the original payload. The real tool
  // compares its execution arguments against that payload before dispatch.
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'accepted');
  const result = await changed;
  assert.notEqual(result.status, 'ok');
  assert.match(result.error!, /对象或内容已变化/);
  assert.deepEqual(f.dispatched, []);
});

for (const options of [{ internal: true }, { consumed: false }]) {
  test('语音来源必须是已接收的本人消息 ' + JSON.stringify(options), timeout, async t => {
    const f = fixture(t, true);
    const scope = f.voiceTurn(options);
    const running = f.run('mcp_call', deletion(36, 'export-v1'));
    const [card] = await f.pending();
    assert.equal(workVoicePending(f.host, scope), undefined);
    f.host.answer(f.owner.id, card.id, false);
    assert.equal((await running).status, 'rejected');
    assert.deepEqual(f.dispatched, []);
  });
}

test('两个 Work 待决项维持界面处理，语音不替本人选取', timeout, async t => {
  const f = fixture(t, true);
  const scope = f.voiceTurn();
  const first = f.run('mcp_call', deletion(36, 'export-v1'));
  await f.pending();
  const second = f.run('mcp_call', deletion(12, 'export-v2'));
  const cards = await f.pending(2);
  assert.notEqual(cards[0].id, cards[1].id);
  assert.equal(workVoicePending(f.host, scope), undefined);
  workVoiceRevoke(f.host, scope);
  assert.deepEqual((await Promise.all([first, second])).map(result => result.status), ['superseded', 'superseded']);
  assert.deepEqual(f.dispatched, []);
});

test('外部结果未知时已消费的确认不能重复执行', timeout, async t => {
  const f = fixture(t, true);
  f.policy.remoteFailure = true;
  const scope = f.voiceTurn();
  const args = deletion(36, 'export-v1');
  const running = f.run('mcp_call', args);
  const [card] = await f.pending();
  const snapshot = workVoicePending(f.host, scope);
  assert.ok(snapshot);
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'accepted');
  assert.equal((await running).status, 'unknown');
  assert.equal(f.host.catalog.unresolved(f.session.id).length, 1);
  assert.equal(workVoicePending(f.host, scope), undefined);
  assert.equal(workVoiceDecide(f.host, scope, snapshot, true), 'expired');
  assert.throws(() => f.host.answer(f.owner.id, card.id, true));
  assert.notEqual((await f.run('mcp_call', args)).status, 'ok');
  assert.deepEqual(f.dispatched, [args.arguments]);
});
