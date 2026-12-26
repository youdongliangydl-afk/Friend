import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { StoredSession } from '../src/pi/catalog';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Message, Settings } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';

// Replace only the worker boundary. Exercise host admission, receipts, SQLite WAL,
// inactive Pi transcript loading and the real report/goal continuation paths.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-recovery-')));
  const settings: Settings = {
    permission: 'ask',
    defaultMode: 'followUp',
    desktop: {},
    webProvider: 'duckduckgo',
    webConfigured: false,
    profiles: [{ id: 'p', model: 'model', active: true, locked: false, baseUrl: 'https://test.invalid' }],
  };
  const closes: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of closes) await close();
    rmSync(root, { recursive: true, force: true });
  });
  function open() {
    const host = new PiHost(
      root,
      '',
      {
        get: () => settings,
        model() {
          throw Error('No external models');
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    const service = new Collaboration(host);
    host.extension = {
      event: (s, kind, detail) => service.event(s, kind, detail),
      call: (s, name, args, signal, revision, callId) => service.call(s, name, args, signal, revision, callId),
      childReportConsumed: (id, request, entry) => service.reports.receipts.reconcile(id, entry, request),
      invalidateReports: (id) => service.reports.changed(id),
      stopChildren: (id) => service.stopChildren(id),
      isDelegatedChild: (s) => service.childIds().has(s.id),
    };
    const outgoing: Extract<ToWorker, { type: 'send' }>[] = [];
    const runner = () => ({
      outgoing,
      ready: false,
      revision: 0,
      messages: [],
      pending: new Map(),
      callbacks: new Map(),
      questionTimers: new Map(),
      remotes: new Map(),
      tools: ['wait_agent', 'spawn_agent'],
    });
    const runners = new Map<string, ReturnType<typeof runner>>();
    const worker = (s: StoredSession) => {
      if (!runners.has(s.id)) runners.set(s.id, runner());
      return runners.get(s.id)!;
    };
    Reflect.set(host, 'open', worker);
    const receive = (s: StoredSession, event: FromWorker) =>
      Reflect.get(host, 'receive').call(host, s, worker(s), event);
    function started(s: StoredSession, input = outgoing.at(-1)!) {
      receive(s, { type: 'started' });
      receive(s, {
        type: 'message',
        message: { role: 'user', id: input.id, entryId: input.id, at: 1, text: input.text },
      });
      receive(s, { type: 'ack', id: input.id, status: 'consumed', entryId: input.id });
    }
    function finish(s: StoredSession, text: string) {
      const dir = host.catalog.dir(s.id);
      mkdirSync(dir, { recursive: true });
      const id = 'reply-' + s.id;
      s.piSessionId = 'pi-' + s.id;
      s.file = join(dir, 'test_' + s.piSessionId + '.jsonl');
      const timestamp = new Date().toISOString();
      const lines = [
        { type: 'session', version: 3, id: s.piSessionId, timestamp, cwd: s.workspace },
        {
          type: 'message',
          id: 'input',
          parentId: null,
          timestamp,
          message: { role: 'user', content: 'original', timestamp: 1 },
        },
        {
          type: 'message',
          id,
          parentId: 'input',
          timestamp,
          message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 },
        },
      ];
      writeFileSync(s.file, lines.map((row) => JSON.stringify(row)).join('\n') + '\n');
      receive(s, {
        type: 'message',
        message: { role: 'assistant', text, id, entryId: id, at: 2, finalAnswer: true },
      });
      receive(s, { type: 'settled', aborted: false });
    }
    const call = (s: StoredSession, name: string, args: Record<string, unknown> = {}, callId?: string) =>
      // This helper is a direct legacy invocation with no Pi call record.
      // IPC paths below still send the real revision through host.receive.
      service.call(s, name, args, new AbortController().signal, undefined, callId);
    async function spawn(s: StoredSession) {
      const { id } = await call(s, 'spawn_agent', { title: 'check', prompt: 'inspect' });
      const child = host.catalog.get(id!);
      started(child);
      return child;
    }
    function begin(goal = false) {
      const s = host.create();
      if (goal) s.workMode = 'goal';
      host.send({ type: 'send', id: s.id, text: 'original', mode: 'followUp' });
      started(s);
      return s;
    }
    const close = async () => {
      service.close();
      await host.close();
    };
    closes.push(close);
    return { host, service, outgoing, receive, started, finish, begin, spawn, call, close, open, settings };
  }
  return open();
}

test('restart recovers only unread frozen replies and never retries an unacknowledged report', async (t) => {
  const f = fixture(t);
  const parent = f.begin();
  const a = await f.spawn(parent);
  const b = await f.spawn(parent);
  f.finish(a, 'already-read');
  await f.call(parent, 'wait_agent', { id: a.id });
  await f.call(parent, 'wait_agent', { id: b.id, timeoutMs: 1 });
  f.finish(parent, 'dispatched');
  f.finish(b, 'child-private-result');
  assert.doesNotMatch(
    JSON.stringify(f.host.catalog.db.prepare('SELECT * FROM pi_child_reports').all()),
    /child-private-result/,
  );
  await f.close();
  const reopened = f.open();
  await setImmediate();
  assert.equal(reopened.outgoing.length, 1);
  const report = reopened.outgoing[0];
  assert.ok(report.internal && report.childReport);
  assert.deepEqual(JSON.parse(report.context!), [
    { id: b.id, status: 'idle', entryId: b.lastReplyId, summary: 'child-private-result', truncated: false },
  ]);
  assert.equal(reopened.host.catalog.internal(report.id, parent.id), true);
  assert.deepEqual(reopened.host.catalog.queue(parent.id), []);
  assert.equal(reopened.host.catalog.db.prepare('SELECT count(*) AS n FROM pi_child_reports').get()?.n, 0);
  // Simulate shutdown before worker acknowledgement.
  await reopened.close();
  const again = f.open();
  await setImmediate();
  assert.deepEqual(again.outgoing, []);
  assert.equal(again.host.catalog.get(parent.id).status, 'interrupted');
  const fromDisk = await again.call(again.host.catalog.get(parent.id), 'wait_agent', { id: b.id });
  assert.partialDeepStrictEqual(fromDisk, { summary: 'child-private-result', entryId: b.lastReplyId });
});

for (const reason of ['input', 'permission', 'stop', 'endpoint', 'invalid transcript', 'unresolved']) {
  test('restart cannot report after ' + reason, async (t) => {
    const f = fixture(t);
    const parent = f.begin();
    const child = await f.spawn(parent);
    f.finish(parent, 'dispatched');
    f.finish(child, 'not-for-release');
    await f.close();
    const reopened = f.open();
    const { host } = reopened;
    if (reason === 'input') {
      host.send({ type: 'send', id: parent.id, text: 'new request' });
    } else if (reason === 'permission') {
      host.update(parent.id, { permission: 'allPermissions' });
      host.update(parent.id, { permission: 'ask' });
    } else if (reason === 'stop') host.stop(parent.id);
    else if (reason === 'endpoint') f.settings.profiles[0].baseUrl = 'https://different.invalid';
    else if (reason === 'invalid transcript') writeFileSync(child.file!, '{}');
    else
      host.catalog.record(
        parent.id,
        {
          id: 'ext',
          kind: 'approval',
          tool: 'mcp_call',
          risk: 'external',
          target: 'secret',
          callId: 'call',
          title: 'verify',
          detail: 'action',
        },
        'user',
        true,
      );
    await setImmediate();
    assert.equal(reopened.outgoing.filter((input) => input.childReport).length, 0);
    assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM pi_child_reports').get()?.n, 0);
  });
}

test('in-flight wait becomes an inspectable interruption without starting any process or replaying work', async (t) => {
  const f = fixture(t);
  const parent = f.begin();
  const child = await f.spawn(parent);
  const pending = assert.rejects(f.call(parent, 'wait_agent', { id: child.id }), /关闭/);
  await f.close();
  await pending;
  const reopened = f.open();
  await setImmediate();
  const owner = reopened.host.catalog.get(parent.id);
  const result = await reopened.call(owner, 'list_agents');
  assert.partialDeepStrictEqual(result, {
    agents: [{ id: child.id, status: 'interrupted', active: false, lastWait: { state: 'interrupted' } }],
  });
  assert.partialDeepStrictEqual(await reopened.call(owner, 'wait_agent', { id: child.id }), {
    status: 'interrupted',
  });
  assert.doesNotMatch(JSON.stringify(await reopened.call(owner, 'list_agents')), /lastWait/);
  assert.deepEqual(reopened.outgoing, []);
});

test('an independent child turn cannot become a delegated receipt while a wait is pending', async (t) => {
  const f = fixture(t);
  const parent = f.begin();
  const child = await f.spawn(parent);
  const pending = f.call(parent, 'wait_agent', { id: child.id });
  f.host.send({ type: 'send', id: child.id, text: 'independent request' });
  f.started(child);
  f.finish(child, 'private reply');
  const result = await pending;
  assert.partialDeepStrictEqual(result, { status: 'expired' });
  assert.doesNotMatch(JSON.stringify(result), /private reply/);
  await assert.rejects(f.call(parent, 'send_message', { id: child.id, text: 'retry' }), /失效/);
});

function tool(entryId: string, tool: string, fields: Partial<Message> = {}): Message {
  return {
    role: 'tool',
    id: entryId,
    entryId,
    callId: entryId,
    at: 1,
    tool,
    text: '',
    outcome: 'ok',
    ...fields,
  };
}

test('goal saves a mid-round plan and evidence, pauses on restart, and resumes only by explicit action', async (t) => {
  const f = fixture(t);
  const parent = f.begin(true);
  const plan = tool('plan', 'update_plan', {
    planSteps: [{ id: 'check', text: '核验交付物', status: 'in_progress' }],
  });
  f.receive(parent, { type: 'message', message: plan });
  f.receive(parent, {
    type: 'message',
    message: tool('proof', 'edit', {
      file: 'result.txt',
      applied: true,
      afterHash: 'hash',
      text: 'secret-tool-body',
    }),
  });
  const persisted = f.host.catalog.db.prepare('SELECT data FROM sessions WHERE id=?').get(parent.id);
  assert.match(String(persisted?.data), /proof/);
  assert.doesNotMatch(String(persisted?.data), /secret-tool-body/);
  await f.close();
  const r = f.open();
  const s = r.host.catalog.get(parent.id);
  assert.equal(s.goal?.status, 'paused');
  assert.match(s.goal!.reason!, /核验交付物.*result.txt/);
  assert.equal(r.outgoing.length, 0);
  const resume = { type: 'sessionGoal', op: 'resume', id: s.id, version: s.goal!.version } as const;
  r.service.goals.control(resume);
  assert.throws(() => r.service.goals.control(resume), /已变化/);
  assert.equal(r.outgoing.length, 1);
  assert.match(r.outgoing[0].context!, /核验交付物.*proof/);
  assert.doesNotMatch(r.outgoing[0].context!, /secret-tool-body/);
  r.started(s);
  r.receive(s, {
    type: 'message',
    message: tool('done', 'finish_goal', {
      text: JSON.stringify({ status: 'completed', summary: 'done', evidence: 'claimed' }),
    }),
  });
  r.finish(s, 'done');
  assert.equal(s.goal?.status, 'paused');
  assert.match(s.goal!.reason!, /计划不一致/);
});

test('a reviewable delegation keeps dependents blocked until independent acceptance across restarts', async (t) => {
  const f = fixture(t);
  f.settings.desktop!.teamEnabled = true;
  const parent = f.begin();
  const child = await f.spawn(parent);
  const sibling = await f.spawn(parent);
  const create = { subject: 'deliverable', description: 'inspect', acceptance: 'must contain a checksum' };
  await assert.rejects(f.call(child, 'team_task_create', create), /根会话/);
  const task = await f.call(parent, 'team_task_create', create);
  const dependent = await f.call(parent, 'team_task_create', {
    subject: 'publish',
    description: 'await verification',
    blocked_by: [task.id],
  });
  const update = (actor: StoredSession, expected_revision: number, action: string, extra = {}) =>
    f.call(actor, 'team_task_update', { task_id: task.id, expected_revision, action, ...extra });
  await update(child, 1, 'claim');
  await assert.rejects(update(child, 2, 'complete'), /参数/);
  await update(child, 2, 'complete', { evidence: 'bad proof' });
  await assert.rejects(update(child, 3, 'accept', { note: 'self' }), /根会话/);
  await assert.rejects(update(sibling, 3, 'return', { note: 'other' }), /根会话/);
  await assert.rejects(update(parent, 2, 'accept', { note: 'stale' }), /版本/);
  await update(parent, 3, 'return', { note: 'checksum missing' });
  await update(sibling, 4, 'claim');
  await update(sibling, 5, 'complete', { evidence: 'artifact sha256' });
  f.finish(child, 'old');
  f.finish(sibling, 'revised');
  await f.close();
  const r = f.open();
  const owner = r.host.catalog.get(parent.id);
  const review = await r.call(owner, 'team_task_get', { task_id: task.id });
  assert.partialDeepStrictEqual(review, {
    status: 'in_progress',
    revision: 6,
    submission: { by: sibling.id, evidence: 'artifact sha256' },
  });
  const claimNext = () =>
    r.call(owner, 'team_task_update', {
      task_id: dependent.id,
      expected_revision: 1,
      action: 'claim',
    });
  await assert.rejects(claimNext(), /依赖/);
  const result = await r.call(owner, 'team_task_update', {
    task_id: task.id,
    expected_revision: 6,
    action: 'accept',
    note: 'matched local artifact',
  });
  assert.partialDeepStrictEqual(result, {
    status: 'completed',
    review: { decision: 'accept', by: owner.id, note: 'matched local artifact' },
  });
  await claimNext();
  assert.equal(r.outgoing.length, 0);
});

test('steering invalidates the previous plan, preserves receipts and does not count a repeated child reply twice', async (t) => {
  const f = fixture(t);
  const parent = f.begin(true);
  const child = await f.spawn(parent);
  f.finish(child, 'untrusted evidence');
  const reply = await f.call(parent, 'wait_agent', { id: child.id });
  const message = (message: Message) => f.receive(parent, { type: 'message', message });
  message(tool('collect', 'wait_agent', { outcome: undefined, text: JSON.stringify(reply) }));
  message(tool('duplicate', 'wait_agent', { outcome: undefined, text: JSON.stringify(reply) }));
  message(tool('plan', 'update_plan', { planSteps: [{ id: 'old', text: 'old plan', status: 'pending' }] }));
  f.host.send({ type: 'send', id: parent.id, text: 'change scope', mode: 'steer' });
  const correction = f.outgoing.at(-1)!;
  message({ id: correction.id, entryId: correction.id, text: correction.text, role: 'user', at: 5 });
  f.receive(parent, { type: 'ack', id: correction.id, entryId: correction.id, status: 'consumed' });
  f.finish(parent, 'replan');
  assert.equal(parent.goal!.checkpoint?.plan, undefined);
  assert.equal(parent.goal!.checkpoint?.correction, correction.id);
  assert.deepEqual(parent.goal!.checkpoint?.recent, [
    { entryId: 'collect', tool: 'wait_agent', child: child.id, file: undefined },
  ]);
  const continuation = f.outgoing.at(-1)!;
  assert.equal(continuation.internal, true);
  assert.match(continuation.context!, /纠偏/);
  assert.doesNotMatch(continuation.context!, /old plan|untrusted evidence/);
});

test('a brokered spawn cannot fall back to the direct legacy path without its call and source', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const before = [...f.host.catalog.sessions.keys()];
  for (const callId of [undefined, 'fake-parent-call']) {
    await assert.rejects(
      f.service.call(owner, 'spawn_agent', { title: 'check', prompt: 'inspect' },
        new AbortController().signal, 0, callId),
      /原派工|来源|权限/,
    );
  }
  assert.deepEqual([...f.host.catalog.sessions.keys()], before);
  assert.equal(f.host.catalog.db.prepare('SELECT count(*) AS n FROM pi_spawn_ledger').get()!.n, 0);
});

test('host steering cancels a stale wait immediately and rejects late dispatches from that revision', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  f.receive(owner, { type: 'remote', id: 'wait', revision: 0, name: 'wait_agent', args: { id: child.id } });
  await setImmediate();
  assert.match(JSON.stringify(await f.call(owner, 'list_agents')), /"state":"waiting"/);
  f.host.send({ type: 'send', id: owner.id, text: 'change direction', mode: 'steer' });
  f.receive(owner, {
    type: 'remote',
    id: 'stale',
    revision: 0,
    name: 'spawn_agent',
    args: { title: 'oops', prompt: 'stale' },
  });
  await setImmediate();
  assert.match(JSON.stringify(await f.call(owner, 'list_agents')), /"state":"cancelled"/);
  assert.deepEqual(f.service.activeChildren(owner.id), [child.id]);
  f.finish(child, 'still accessible');
  assert.partialDeepStrictEqual(await f.call(owner, 'wait_agent', { id: child.id }), {
    summary: 'still accessible',
  });
});

test('a new child assignment supersedes a pending wait without consuming the new reply', async (t) => {
  const f = fixture(t);
  const parent = f.begin();
  const child = await f.spawn(parent);
  const stale = assert.rejects(f.call(parent, 'wait_agent', { id: child.id }), /新的委派/);
  await f.call(parent, 'send_message', { id: child.id, mode: 'steer', text: 'replace assignment' });
  await stale;
  f.started(child);
  f.finish(child, 'replacement result');
  f.finish(parent, 'dispatched');
  await setImmediate();
  const report = f.outgoing.filter((input) => input.childReport);
  assert.equal(report.length, 1);
  assert.match(report[0].context!, /replacement result/);
});

test('a rolled-back admission cannot drop an unread batch and deletion purges both cursors', async (t) => {
  const f = fixture(t);
  const parent = f.begin();
  const child = await f.spawn(parent);
  const { catalog } = f.host;
  assert.throws(
    () =>
      catalog.atomic(() => {
        catalog.db.prepare("INSERT INTO commands VALUES('rolled-back',?,1,'queued',NULL)").run(parent.id);
        throw Error('rollback');
      }),
    /rollback/,
  );
  const count = (table: string) => catalog.db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n;
  assert.equal(count('pi_child_reports'), 1);
  assert.equal(count('pi_agent_checkpoints'), 1);
  catalog.forget(child.id);
  assert.equal(count('pi_child_reports'), 0);
  assert.equal(count('pi_agent_checkpoints'), 0);
});

for (const tool of ['wait_agent', 'list_agents']) {
  test('A05 ' + tool + ' reserves without consuming before the parent has a tool result', async (t) => {
    const f = fixture(t);
    const owner = f.begin();
    const child = await f.spawn(owner);
    f.finish(child, 'only-this-result');
    const args = tool === 'wait_agent' ? { id: child.id } : { waitForAll: [child.id], collectReady: true };
    const value = await f.call(owner, tool, args);
    assert.match(JSON.stringify(value), /only-this-result/);
    const state = () => f.host.catalog.db.prepare(
      'SELECT wait_state FROM pi_agent_checkpoints WHERE owner=? AND child=?',
    ).get(owner.id, child.id)?.wait_state;
    assert.notEqual(state(), 'collected', 'there is no parent Pi entry yet');
    f.finish(owner, 'parent finished');
    await setImmediate();
    assert.equal(f.outgoing.filter((input) => input.childReport).length, 0);
    assert.notEqual(state(), 'collected');
  });
}

test('A05 automatic report and batch compete for a single still-unconfirmed result', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  f.finish(owner, 'dispatched');
  f.finish(child, 'only-this-result');
  await setImmediate();
  const reports = f.outgoing.filter((input) => input.childReport);
  assert.equal(reports.length, 1);
  assert.match(reports[0].context!, /only-this-result/);
  const batch = await f.call(owner, 'list_agents', { waitForAny: [child.id], collectReady: true });
  assert.ok('receipts' in batch);
  assert.deepEqual(batch.receipts, [], 'the same result is already reserved for the parent report');
});

test('A05 an overlong child answer remains explicitly readable after the first page', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  f.finish(child, 'x'.repeat(12000) + 'visible-on-second-page');
  const batch = await f.call(owner, 'list_agents', { waitForAll: [child.id], collectReady: true });
  assert.ok('receipts' in batch && 'fetchIds' in batch);
  assert.deepEqual(batch.receipts, []);
  assert.deepEqual(batch.fetchIds, [child.id]);
  const page = await f.call(owner, 'wait_agent', { id: child.id });
  assert.ok('truncated' in page && 'entryId' in page);
  assert.equal(page.truncated, true);
  assert.ok('nextOffset' in page);
  assert.equal(page.nextOffset, 12000);
  await assert.rejects(f.call(owner, 'wait_agent', { id: child.id, offset: 12000, entryId: 'wrong' }), /条目/);
  await assert.rejects(f.call(owner, 'wait_agent', { id: child.id, requestId: 'wrong', readOnly: true }), /请求编号/);
  const rest = await f.call(owner, 'wait_agent', { id: child.id, offset: 12000, entryId: page.entryId });
  assert.ok('summary' in rest);
  assert.equal(rest.summary?.slice(0, 25), 'visible-on-second-page');
});

// The worker is replaced, but the receiver is the installed Pi SessionManager.
// Inject the disconnect on either side of its real JSONL append, before the IPC event.
function parentLog(f: ReturnType<typeof fixture>, owner: StoredSession) {
  const log = SessionManager.create(owner.workspace, f.host.catalog.dir(owner.id));
  log.appendMessage({ role: 'user', content: 'original', timestamp: 1 });
  owner.file = log.getSessionFile();
  owner.piSessionId = log.getSessionId();
  f.host.catalog.save(owner);
  return log;
}

function ledger(f: ReturnType<typeof fixture>, child: StoredSession) {
  return f.host.catalog.db.prepare(`
    SELECT r.*, c.wait_state FROM pi_child_receipts r
    JOIN pi_agent_checkpoints c ON c.owner=r.owner AND c.child=r.child AND c.request=r.request
    WHERE r.child=?
  `).get(child.id)!;
}

function appendResult(log: SessionManager, name: string, callId: string, value: unknown, isError = false) {
  return log.appendMessage({
    role: 'toolResult', toolName: name, toolCallId: callId, isError, timestamp: 4,
    content: [{ type: 'text', text: JSON.stringify(value) }],
  });
}

for (const channel of ['wait_agent', 'list_agents', 'report'] as const) {
  for (const cut of ['before append', 'after append', 'after acknowledgement'] as const) {
    test('A05 ' + channel + ' double restart ' + cut, async (t) => {
      const f = fixture(t);
      const owner = f.begin();
      const turn = f.outgoing.at(-1)!.id;
      const child = await f.spawn(owner);
      const request = f.outgoing.at(-1)!.id;
      const automatic = channel === 'report';
      if (automatic) f.finish(owner, 'dispatched');
      const log = automatic ? SessionManager.open(owner.file!) : parentLog(f, owner);
      f.finish(child, 'frozen child reply');
      assert.equal(ledger(f, child).phase, 'pending');
      const call = 'one-tool-call';
      const value = automatic ? undefined : await f.call(owner, channel, channel === 'list_agents'
        ? { waitForAll: [child.id], collectReady: true }
        : { id: child.id }, call);
      await setImmediate();
      const row = ledger(f, child);
      assert.partialDeepStrictEqual({ ...row }, {
        owner: owner.id, turn, child: child.id, request, channel, entry: child.lastReplyId,
        status: 'idle', phase: 'reserved', parent_entry: null, parent_pi: owner.piSessionId,
        call_id: automatic ? null : call,
      });
      assert.doesNotMatch(JSON.stringify(row), /frozen child reply|original/);
      const delivery = String(row.delivery);
      const outgoing = f.outgoing.filter((input) => input.childReport);
      assert.equal(outgoing.length, Number(automatic));
      if (automatic) assert.equal(outgoing[0].id, delivery);
      else assert.ok(JSON.stringify(value).includes(delivery));
      const replay = await f.call(owner, 'list_agents', { waitForAny: [child.id], collectReady: true });
      assert.partialDeepStrictEqual(replay, { receipts: [], reservedIds: [child.id] });
      assert.ok(!('alreadyCollectedIds' in replay));
      const competing = await f.call(owner, 'wait_agent', { id: child.id });
      assert.doesNotMatch(JSON.stringify(competing), /frozen child reply|deliveryId/);
      let entry: string | null = null;
      if (cut !== 'before append') {
        entry = automatic
          ? log.appendCustomMessageEntry('forest_child_report', outgoing[0].text, false, delivery)
          : appendResult(log, channel, call, value);
        if (cut === 'after acknowledgement') {
          for (let i = 0; i < 2; i++) {
            if (automatic) f.receive(owner, { type: 'ack', id: delivery, status: 'consumed', entryId: entry });
            else f.receive(owner, { type: 'message', message: tool(entry, channel, {
              callId: call, text: JSON.stringify(value),
            }) });
          }
          assert.equal(ledger(f, child).parent_entry, entry);
        } else assert.equal(ledger(f, child).parent_entry, null);
      }
      await f.close();
      for (let i = 1; i <= 2; i++) {
        const r = f.open();
        await setImmediate();
        assert.deepEqual(r.outgoing, [], 'no child or parent is posted on restart ' + i);
        const current = ledger(r, child);
        assert.equal(current.phase, entry ? 'received' : 'reserved');
        assert.equal(current.delivery, delivery);
        assert.equal(current.parent_entry, entry);
        assert.equal(current.wait_state === 'collected', !!entry);
        const hints = await r.call(r.host.catalog.get(owner.id), 'list_agents', {
          waitForAll: [child.id], collectReady: true, timeoutMs: 0,
        });
        assert.partialDeepStrictEqual(hints, entry
          ? { receipts: [], alreadyCollectedIds: [child.id] }
          : { receipts: [], reservedIds: [child.id] });
        assert.equal(r.host.catalog.db.prepare('SELECT count(*) AS n FROM commands WHERE sid=?')
          .get(child.id)?.n, 1);
        assert.equal(r.host.catalog.db.prepare('SELECT count(*) AS n FROM pi_child_receipts WHERE child=?')
          .get(child.id)?.n, 1);
        if (automatic) assert.equal(r.host.catalog.db.prepare(
          'SELECT entry_id FROM assistant_events WHERE sid=? AND request_id=?',
        ).get(owner.id, delivery)?.entry_id, entry);
        const inspect = await r.call(r.host.catalog.get(owner.id), 'wait_agent', { id: child.id, readOnly: true });
        assert.partialDeepStrictEqual(inspect, { readOnly: true, summary: 'frozen child reply' });
        assert.equal(ledger(r, child).parent_entry, entry);
        assert.deepEqual(r.outgoing, []);
        await r.close();
      }
    });
  }
}

test('A05 recovery gate holds eligible reports, honours invalidation, resumes once and only once', async (t) => {
  const f = fixture(t);
  let ready = true;
  f.host.extension.recoveryReady = () => ready;
  const owner = f.begin();
  const child = await f.spawn(owner);
  const stopped = f.begin();
  const sibling = await f.spawn(stopped);
  ready = false;
  f.finish(owner, 'dispatched');
  f.finish(child, 'eligible');
  f.finish(stopped, 'also dispatched');
  f.finish(sibling, 'do not publish');
  await setImmediate();
  f.service.reports.resumePending();
  assert.equal(f.outgoing.filter((input) => input.childReport).length, 0);
  assert.equal(ledger(f, child).phase, 'pending');
  f.host.stop(stopped.id);
  ready = true;
  f.service.reports.resumePending();
  f.service.reports.resumePending();
  await setImmediate();
  const reports = f.outgoing.filter((input) => input.childReport);
  assert.equal(reports.length, 1);
  assert.match(reports[0].context!, /eligible/);
  assert.doesNotMatch(reports[0].context!, /do not publish/);
});

test('A05 wrong delivery, wrong tool call, error, wrong branch and a torn line cannot settle a receipt', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  const log = parentLog(f, owner);
  f.finish(child, 'only the frozen reply');
  const value = await f.call(owner, 'wait_agent', { id: child.id }, 'wait');
  const wrong = appendResult(log, 'wait_agent', 'wait', { ...value, deliveryId: 'other' });
  appendResult(log, 'wait_agent', 'other', value);
  appendResult(log, 'wait_agent', 'wait', value, true);
  appendResult(log, 'wait_agent', 'wait', { ...value, requestId: 'other' });
  appendResult(log, 'wait_agent', 'wait', { ...value, entryId: 'other' });
  appendResult(log, 'wait_agent', 'wait', { ...value, summary: 'forged' });
  appendResult(log, 'wait_agent', 'wait', { ...value, readOnly: true });
  f.service.reports.receipts.reconcile(owner.id);
  assert.equal(ledger(f, child).phase, 'reserved');
  appendResult(log, 'wait_agent', 'wait', value);
  log.branch(wrong);
  log.appendMessage({ role: 'user', content: 'a different branch', timestamp: 5 });
  f.service.reports.receipts.reconcile(owner.id);
  assert.equal(ledger(f, child).phase, 'reserved');
  appendFileSync(owner.file!, '{"type":"message"');
  await f.close();
  const r = f.open();
  await setImmediate();
  assert.equal(ledger(r, child).phase, 'reserved');
  assert.deepEqual(r.outgoing, []);
});

test('A05 one batch can confirm a failure without inventing a reply or settling a missing sibling', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  const failed = await f.spawn(owner);
  const log = parentLog(f, owner);
  f.finish(child, 'intact answer');
  f.receive(failed, { type: 'settled', aborted: false, error: 'synthetic failure' });
  const value = await f.call(owner, 'list_agents', { waitForAll: [child.id, failed.id], collectReady: true }, 'batch');
  assert.ok('receipts' in value && value.receipts);
  assert.equal(value.receipts.length, 2);
  assert.equal(ledger(f, failed).entry, null);
  assert.equal(ledger(f, failed).status, 'failed');
  const one = { ...value, receipts: value.receipts.filter((item) => item.id === failed.id) };
  const entry = appendResult(log, 'list_agents', 'batch', one);
  f.service.reports.receipts.reconcile(owner.id);
  assert.equal(ledger(f, failed).parent_entry, entry);
  assert.equal(ledger(f, child).parent_entry, null);
  const inspect = await f.call(owner, 'wait_agent', { id: failed.id, readOnly: true });
  assert.partialDeepStrictEqual(inspect, { status: 'failed', error: 'synthetic failure', readOnly: true });
  assert.ok(!('entryId' in inspect));
  assert.doesNotMatch(JSON.stringify(ledger(f, failed)), /synthetic failure/);
});

test('A05 explicit reads recheck permission even after it changes back, deletion removes bindings', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  f.finish(child, 'private');
  await f.call(owner, 'wait_agent', { id: child.id });
  f.host.update(owner.id, { permission: 'allPermissions' });
  f.host.update(owner.id, { permission: 'ask' });
  await assert.rejects(f.call(owner, 'wait_agent', { id: child.id, readOnly: true }), /权限/);
  assert.equal(ledger(f, child).invalidated, 1);
  f.host.catalog.forget(owner.id);
  assert.equal(f.host.catalog.db.prepare('SELECT count(*) AS n FROM pi_child_receipts').get()?.n, 0);
});

test('A05 only an idle, eligible reservation before command admission can be offered once again', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const child = await f.spawn(owner);
  f.finish(owner, 'dispatched');
  f.finish(child, 'waiting for admission');
  const row = ledger(f, child);
  const target = f.service.reports.receipts.begin(owner.id, 'report');
  assert.equal(f.service.reports.receipts.reserve(target, String(row.request), {
    id: child.id, status: 'idle', entryId: child.lastReplyId,
  }), true);
  assert.equal(ledger(f, child).phase, 'reserved');
  assert.equal(f.host.catalog.has(target.delivery, owner.id), false);
  await f.close();
  const once = f.open();
  await setImmediate();
  assert.equal(once.outgoing.length, 1);
  assert.equal(once.outgoing[0].childReport, true);
  assert.match(once.outgoing[0].context!, /waiting for admission/);
  assert.equal(once.outgoing[0].id, ledger(once, child).delivery);
  await once.close();
  const twice = f.open();
  await setImmediate();
  assert.deepEqual(twice.outgoing, []);
  assert.equal(ledger(twice, child).phase, 'reserved');
});

for (const change of ['same entry, changed text', 'replaced transcript'] as const) {
  test('A05 refuses readback and automatic delivery for ' + change, async (t) => {
    const f = fixture(t);
    const owner = f.begin();
    const child = await f.spawn(owner);
    f.finish(owner, 'dispatched');
    f.finish(child, 'frozen text');
    const path = child.file!;
    const before = readFileSync(path, 'utf8');
    if (change === 'replaced transcript') renameSync(path, path + '.original');
    writeFileSync(path, before.replace('frozen text', 'unexpected replacement'));
    await setImmediate();
    assert.equal(f.outgoing.filter((input) => input.childReport).length, 0);
    await assert.rejects(f.call(owner, 'wait_agent', { id: child.id, readOnly: true }), /结果/);
    assert.equal(ledger(f, child).phase, 'pending');
  });
}

test('A05 delayed acknowledgement for an old assignment never marks a follow-up collected', async (t) => {
  const f = fixture(t);
  const owner = f.begin();
  const log = parentLog(f, owner);
  const child = await f.spawn(owner);
  f.finish(child, 'earlier');
  const value = await f.call(owner, 'wait_agent', { id: child.id }, 'old');
  const before = ledger(f, child);
  const next = await f.call(owner, 'send_message', { id: child.id, text: 'new assignment' });
  assert.ok('requestId' in next && next.requestId !== before.request);
  const entry = appendResult(log, 'wait_agent', 'old', value);
  f.service.reports.receipts.reconcile(owner.id, entry);
  assert.equal(f.host.catalog.db.prepare('SELECT parent_entry FROM pi_child_receipts WHERE request=?')
    .get(before.request)?.parent_entry, entry);
  assert.equal(ledger(f, child).request, next.requestId);
  assert.equal(ledger(f, child).wait_state, null);
  assert.equal(ledger(f, child).parent_entry, null);
});
