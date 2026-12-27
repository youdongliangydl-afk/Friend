import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { ProjectRequests } from '../src/pi/project-target';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { PersonalDeliveryStore } from '../src/pi/personal-delivery';
import { RunnerEffects } from '../src/pi/runner-effects';
import type { Pending, Task } from '../src/pi/shared';
import { effectReceipt } from '../src/pi/tool-effect-contract';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-rc52-authority-')));
  const folder = join(base, 'records');
  mkdirSync(folder);
  const root = join(base, 'profile');
  const excluded = new Set<string>();
  const collaboration = new Set<string>();
  const abort = new AbortController();
  function start() {
    const host = new PiHost(root, '', {
      get: () => ({ profiles: [{ id: 'stub', model: 'stub', baseUrl: '', active: true, locked: false }],
        permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false }),
      model: () => { throw Error('No external model in authority tests'); },
      web: () => ({ provider: 'duckduckgo' }),
    }, () => {});
    const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
    const manager = coordinator.manager;
    const owner = host.catalog.get(manager.ensure());
    const decisions = new PersonalDecisionService(id => id === owner.id);
    manager.setDecisionService(decisions, (_, sid) => excluded.has(sid));
    manager.setProjectAccess({ candidates: () => [...collaboration], permitted: (id, path) => id === owner.id && (path === folder || collaboration.has(path)) });
    manager.setProjectDecisionService(decisions);
    let request: string | undefined;
    let input: string | undefined;
    host.currentRequestId = id => id === owner.id ? request : undefined;
    host.currentInput = id => id === owner.id ? input : undefined;
    host.currentUserEntryId = id => id === owner.id && request ? 'entry-' + request : undefined;
    // Only replace worker transport. Use the real catalog, original Manager grants,
    // PiHost request/answer path, RunnerEffects, file tools and SQLite receipts.
    host.send = (a, _context, internal) => {
      const id = a.requestId ?? randomUUID();
      host.catalog.admit(host.catalog.get(a.id), { id, text: a.text, attachments: [], mode: 'steer', status: 'queued' }, internal);
      return id;
    };
    const matter = () => manager.createMatter({ type: 'createMatter', id: owner.id, requestId: randomUUID(),
      title: '数据核对', goal: '核对记录', projects: [folder], files: [], dispatch: false });
    const update = (matterId: string, projects: string[]) =>
      manager.updateMatter({ type: 'updateMatter', id: owner.id, matterId, patch: { projects } });
    const select = (path?: string) => {
      if (owner.delegationRoot && owner.delegationRoot !== path)
        manager.revokeProjectSelection(owner.id, owner.delegationRoot, 'default');
      owner.delegationRoot = path;
      host.catalog.save(owner);
    };
    function send(text: string, matterId?: string) {
      const requestId = randomUUID();
      manager.input({ type: 'send', id: owner.id, requestId, text, matterId, personalChat: true });
      if (host.catalog.has(requestId, owner.id)) {
        host.catalog.mark(requestId, owner.id, 'consumed');
        request = requestId;
        input = text;
      }
      return requestId;
    }
    async function create(matterId?: string, text = '请核对活动记录') {
      const requestId = send(text, matterId);
      await manager.call(owner, 'task_create', { title: '核对活动记录', goal: text,
        ...(matterId && { matterId, projectIndex: 1 }) }, abort.signal);
      const task = manager.list().find(row => row.delegationId === requestId);
      assert.ok(task);
      return task;
    }
    function authority(task: Task) {
      const s = host.catalog.get(task.sessionId);
      const req: Pending = { kind: 'approval', id: 'proposal', risk: 'write', tool: 'edit', title: '编辑',
        detail: '更改记录', target: join(folder, 'entry.txt'), before: 'original', after: 'edited' };
      return {
        approval: manager.authorize(s, req), effect: !!manager.toolAuthority(s),
        file: manager.canPublishProject(s, true, ['entry.txt'], true),
        shell: manager.canPublishProject(s, true, ['other.txt']),
      };
    }
    const live = Reflect.get(host, 'live') as Map<string, unknown>;
    async function pendingEdit(task: Task) {
      const s = host.catalog.get(task.sessionId);
      const cmd = host.catalog.queue(s.id)[0];
      assert.ok(cmd);
      host.catalog.mark(cmd.id, s.id, 'consumed');
      s.status = 'running';
      s.piSessionId = randomUUID();
      const runner = { userRequestId: cmd.id, tools: ['edit'], ready: true, revision: 0, messages: [],
        pending: new Map<string, Pending>(), questionTimers: new Map(), effects: undefined as RunnerEffects | undefined };
      live.set(s.id, runner);
      const effects = runner.effects = new RunnerEffects(host, s, runner, lstatSync(folder, { bigint: true }));
      const edit = createPiTools({
        workspace: folder, effect: async cmd => effects.local(cmd, runner.revision),
        onReceipt: async receipt => {
          const effect = effectReceipt(receipt);
          if (effect) return effects.local({ phase: 'receipt', ...effect }, runner.revision);
        },
        authorize: (req, signal) => host.confirm(s.id, req, signal),
      }).find(tool => tool.name === 'edit')!;
      const file = join(folder, 'entry.txt');
      writeFileSync(file, 'original');
      const result = edit.execute(randomUUID(), { path: 'entry.txt', oldText: 'original', newText: 'edited' },
        abort.signal, undefined, undefined as never);
      for (let i = 0; i < 60; i++) {
        const card = host.view(owner.id).pending[0];
        if (card) return { card, result, file };
        await delay(5);
      }
      throw Error('No live owner approval');
    }
    return { manager, host, owner, matter, update, create, select, authority, pendingEdit, decisions, send,
      close: async () => { live.clear(); coordinator.close(); await host.close(); } };
  }
  let state = start();
  t.after(async () => { abort.abort(); await state.close(); rmSync(base, { recursive: true, force: true }); });
  return { folder, excluded, collaboration, get app() { return state; },
    restart: async () => { await state.close(); state = start(); } };
}

const denied = { approval: false, effect: false, file: false, shell: false };
const allowed = { approval: true, effect: true, file: true, shell: true };

for (const source of ['matter', 'default'] as const) {
  test(source + ' removal denies an old command at every gate, including re-grant and restart', async t => {
    const f = fixture(t);
    const a = f.app;
    if (source === 'default') a.select(f.folder);
    const matterId = source === 'matter' ? a.matter() : undefined;
    const task = await a.create(matterId);
    assert.deepEqual(a.authority(task), allowed);
    const [command] = a.host.catalog.queue(task.sessionId);
    a.host.catalog.mark(command.id, task.sessionId, 'consumed', randomUUID());
    if (matterId) a.update(matterId, []); else a.select(undefined);
    assert.equal(a.manager.workProjectReadable(task.id), false);
    assert.deepEqual(a.authority(task), denied);
    if (matterId) a.update(matterId, [f.folder]); else a.select(f.folder);
    assert.deepEqual(a.authority(task), denied);
    await f.restart();
    assert.deepEqual(f.app.authority(task), denied);
    const next = await f.app.create(matterId ? f.app.matter() : undefined);
    assert.notEqual(next.id, task.id);
    assert.deepEqual(f.app.authority(next), allowed);
  });

  test(source + ' loss retires a real forwarded edit without clicking the hidden card', async t => {
    const f = fixture(t);
    const a = f.app;
    if (source === 'default') a.select(f.folder);
    const id = source === 'matter' ? a.matter() : undefined;
    const task = await a.create(id);
    const { card, file, result } = await a.pendingEdit(task);
    assert.equal(card.tool, 'edit');
    if (id) a.update(id, []); else a.select(undefined);
    assert.equal(a.host.view(a.owner.id).pending.length, 0);
    assert.equal(a.host.pending(task.sessionId).length, 0);
    if (id) a.update(id, [f.folder]); else a.select(f.folder);
    assert.throws(() => a.host.answer(a.owner.id, card.id, true), /失效|已变化/);
    assert.equal(((await result).details as PiToolReceipt).status, 'superseded');
    assert.equal(readFileSync(file, 'utf8'), 'original');
  });
}

test('one directory, two independent matters and a default grant do not inherit revocation', async t => {
  const f = fixture(t);
  const a = f.app;
  a.select(f.folder);
  const one = a.matter(), two = a.matter();
  const first = await a.create(one), second = await a.create(two), inherited = await a.create();
  a.select(undefined);
  assert.ok(a.manager.workProjectReadable(first.id));
  assert.ok(a.manager.workProjectReadable(second.id));
  assert.deepEqual(a.authority(inherited), denied);
  a.update(one, []);
  assert.deepEqual(a.authority(first), denied);
  assert.ok(a.manager.workProjectReadable(second.id));
  assert.deepEqual(a.authority(second), allowed);
  const ordinary = a.host.create({ kind: 'chat', workspace: f.folder });
  assert.equal(a.manager.toolAuthority(ordinary), undefined);
  assert.equal(a.manager.authorize(ordinary, { kind: 'approval', id: 'a', title: '普通', detail: '', risk: 'write' }), undefined);
});

test('a same-path matter keeps its original missing-file decision when the default changes', async t => {
  const f = fixture(t);
  const a = f.app;
  a.select(f.folder);
  const id = a.matter();
  const task = await a.create(id, '读取 inventory.csv，统计产生的数量。');
  const [before] = a.decisions.pending(a.owner.id);
  assert.ok(before && task.status === 'waiting');
  a.select(undefined);
  const [after] = a.decisions.pending(a.owner.id);
  assert.equal(after?.token, before.token);
  assert.equal(after?.id, before.id);
});

test('removing only the source from a matter immediately hides its report and desktop record', async t => {
  const f = fixture(t);
  const a = f.app, id = a.matter();
  const task = await a.create(id);
  const report = new PersonalDeliveryStore(a.host.catalog.db);
  report.publish(a.owner.id, task.delegationId, Date.now(), [{ taskId: task.id, sessionId: task.sessionId,
    matterId: id, runId: task.currentRunId!, title: task.title, summary: 'ok', files: [], readSources: [] }]);
  assert.equal(a.manager.personalFeedback(a.owner)?.reports.length, 1);
  a.update(id, []);
  assert.equal(a.manager.personalFeedback(a.owner)?.reports.length, 0);
  assert.equal(a.manager.desktopAssignmentReadable(task.id, task.sessionId), false);
  assert.equal(a.manager.desktopAssignmentReadable(task.id, a.owner.id), false);
});

test('stopping a separate Personal reply keeps the prior project choice and releases it only once', async t => {
  const f = fixture(t);
  const a = f.app, owner = a.owner.id;
  const duplicate = join(f.folder, 'peer', 'records');
  mkdirSync(duplicate, { recursive: true });
  f.collaboration.add(f.folder);
  f.collaboration.add(duplicate);
  const previous = a.send('在「records」项目中检查进度。');
  const [card] = a.decisions.pending(owner);
  assert.ok(card?.choices.length >= 2);
  assert.equal(a.host.catalog.has(previous, owner), false);
  const current = a.send('先聊另一个话题。');
  a.owner.status = 'running';
  assert.equal(a.host.currentRequestId(owner), current);
  a.manager.stopPersonalReply(owner);
  const [retained] = a.decisions.pending(owner);
  assert.equal(retained?.token, card.token);
  a.owner.status = 'idle';
  const pick = { kind: 'choice' as const, choiceId: card.choices[0].id };
  await a.decisions.resolve(owner, card.id, card.token, pick);
  assert.equal(a.host.catalog.has(previous, owner), true);
  await assert.rejects(a.decisions.resolve(owner, card.id, card.token, pick), /失效/);
  assert.equal(a.host.catalog.queue(owner).filter(r => r.id === previous).length, 1);
});

test('only the exact pending reply can be stopped, a ready request and a peer are untouched', t => {
  const a = fixture(t).app;
  const requests = new ProjectRequests(a.host.catalog.db);
  const owner = a.owner.id;
  for (const [requestId, status] of [['one','pending'],['two','pending'],['ready','ready']] as const)
    requests.put({ ownerId: owner, requestId, inputDigest: requestId, status, candidates: [] });
  requests.stopReply('different', 'two');
  requests.stopReply(owner, 'ready');
  requests.stopReply(owner, 'two');
  assert.equal(requests.get(owner, 'two')?.status, 'cancelled');
  assert.equal(requests.get(owner, 'ready')?.status, 'ready');
  assert.equal(requests.get(owner, 'one')?.status, 'pending');
});

test('a pause is scoped to the original, active and authorized run and never crosses to another task', async t => {
  const f = fixture(t);
  const a = f.app, id = a.matter();
  const task = await a.create(id);
  const work = a.host.catalog.get(task.sessionId);
  const key = () => a.manager.personalPauseKey(task.id, work.id, task.currentRunId!);
  assert.equal(key(), undefined);
  const [command] = a.host.catalog.queue(work.id);
  a.host.catalog.mark(command.id, work.id, 'consumed', randomUUID());
  work.status = 'running';
  const initial = key();
  assert.ok(initial);
  assert.equal(key(), initial);
  assert.equal(a.manager.personalPauseKey(task.id, work.id, 'stale-run'), undefined);
  assert.equal(a.manager.personalPauseKey(task.id, a.owner.id, task.currentRunId!), undefined);
  f.excluded.add(work.id);
  assert.equal(key(), undefined);
  f.excluded.clear();
  a.update(id, []);
  a.update(id, [f.folder]);
  assert.equal(key(), undefined);
});

test('a collaboration-only source cannot regain write authority after withdrawal and re-grant', async t => {
  const f = fixture(t);
  const a = f.app;
  f.collaboration.add(f.folder);
  const task = await a.create(undefined, '在「records」项目中核对活动记录。');
  assert.equal(task.workspace, f.folder);
  assert.deepEqual(a.authority(task), allowed);
  f.collaboration.clear();
  assert.deepEqual(a.authority(task), denied);
  a.manager.revokeProjectParticipation(a.owner.id, { workspace: f.folder, source: 'collaboration' });
  f.collaboration.add(f.folder);
  assert.deepEqual(a.authority(task), denied);
});

test('temporary provenance binds legacy reads to a single active owner and an unexcluded root', async t => {
  const f = fixture(t);
  const a = f.app;
  const task = await a.create();
  assert.ok(a.host.catalog.get(task.sessionId).temporary);
  assert.equal(a.manager.desktopAssignmentReadable(task.id, task.sessionId), true);
  f.excluded.add(task.sessionId);
  assert.equal(a.manager.desktopAssignmentReadable(task.id, task.sessionId), false);
});

test('stopping precisely one actual task preserves its inputs, and a new inspected turn resumes that task once', async t => {
  const f = fixture(t);
  const a = f.app;
  const target = await a.create(a.matter()), peer = await a.create(a.matter());
  const work = a.host.catalog.get(target.sessionId);
  const [cmd] = a.host.catalog.queue(work.id);
  a.host.catalog.mark(cmd.id, work.id, 'consumed', randomUUID());
  work.status = 'running';
  a.host.catalog.save(work);
  const source = join(f.folder, 'source.csv');
  writeFileSync(source, 'name,value\nsource,42');
  const sent: string[] = [];
  const runner = { userRequestId: cmd.id, tools: [], ready: true, revision: 0, messages: [],
    pending: new Map(), questionTimers: new Map(), callbacks: new Map(), remotes: new Map(),
    child: { connected: true, send: (message: { type: string }) => sent.push(message.type) } };
  const live = Reflect.get(a.host, 'live') as Map<string, unknown>;
  live.set(work.id, runner);
  assert.ok(a.manager.personalPauseKey(target.id, work.id, target.currentRunId!));
  a.manager.control({ type: 'task', taskId: target.id, op: 'stop' });
  assert.deepEqual(sent, ['abort']);
  assert.equal(a.host.stopping(work.id), true);
  assert.equal(a.manager.personalPauseKey(target.id, work.id, target.currentRunId!), undefined);
  Reflect.get(a.host, 'receive').call(a.host, work, runner, { type: 'settled', aborted: true });
  assert.equal(a.host.catalog.get(work.id).status, 'interrupted');
  assert.equal(a.manager.list().find(row => row.id === target.id)?.status, 'stopped');
  assert.equal(a.manager.list().find(row => row.id === peer.id)?.status, peer.status);
  assert.equal(readFileSync(source, 'utf8'), 'name,value\nsource,42');
  a.send('继续原事项的核对。', target.matterId);
  const call = (tool: string, extra = {}) => a.manager.call(a.owner, tool,
    { taskId: target.id, ...extra }, new AbortController().signal);
  await call('task_inspect');
  await call('task_continue', { text: '从已核对的地方继续。' });
  const resumed = a.manager.list().find(row => row.id === target.id)!;
  assert.equal(resumed.runs.length, 2);
  assert.equal(resumed.sessionId, target.sessionId);
  assert.notEqual(resumed.currentRunId, target.currentRunId);
  assert.equal(a.manager.list().length, 2);
  await assert.rejects(call('task_continue', { text: '重复启动' }), /已经启动|重复执行/);
  assert.equal(a.manager.personalPauseKey(target.id, work.id, target.currentRunId!), undefined);
});

test('losing the default retires its missing-file wait without blocking a fresh explicit grant', async t => {
  const f = fixture(t);
  const a = f.app, text = '读取 inventory.csv，统计产生的数量。';
  a.select(f.folder);
  const task = await a.create(undefined, text);
  const [old] = a.decisions.pending(a.owner.id);
  assert.ok(old);
  a.select(undefined);
  a.select(f.folder);
  assert.equal(a.manager.list().find(row => row.id === task.id)?.status, 'stopped');
  assert.equal(a.decisions.pending(a.owner.id).length, 0);
  await assert.rejects(a.decisions.resolve(a.owner.id, old.id, old.token, { kind: 'choice', choiceId: 'ready' }), /失效/);
  const fresh = await a.create(undefined, text);
  assert.notEqual(fresh.id, task.id);
  assert.equal(fresh.status, 'waiting');
  assert.notEqual(a.decisions.pending(a.owner.id)[0]?.token, old.token);
});
