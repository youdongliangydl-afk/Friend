import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
      call: (s, name, args, signal) => service.call(s, name, args, signal),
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
    const call = (s: StoredSession, name: string, args: Record<string, unknown> = {}) =>
      service.call(s, name, args, new AbortController().signal);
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

test('restart recovers only unread frozen replies, consumes them with ephemeral admission and never retries', async (t) => {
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
