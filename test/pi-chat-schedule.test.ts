import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { PiSchedule } from '../src/pi/schedule';
import { ChatSchedules } from '../src/pi/chat-schedule';
import type { Action, Session } from '../src/pi/shared';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-chat-schedule-')));
  let now = Date.now();
  let host: PiHost, schedule: PiSchedule, chat: ChatSchedules;
  const sends: Extract<Action, { type: 'send' }>[] = [];
  let launchError: Error | undefined;
  function start() {
    host = new PiHost(
      root,
      '',
      {
        get: () => ({
          profiles: [],
          permission: 'ask',
          defaultMode: 'steer',
          webProvider: 'duckduckgo',
          webConfigured: true,
        }),
        model() {
          throw Error('unexpected real model request');
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    schedule = new PiSchedule(host.catalog.db, () => now);
    chat = new ChatSchedules(host, schedule);
    host.extension = { event: (s, type, detail) => chat.event(s, type, detail) };
    host.send = (input) => {
      if (launchError) throw launchError;
      sends.push(input);
      const s = host.catalog.get(input.id);
      s.status = 'starting';
      s.error = undefined;
      host.catalog.admit(s, {
        id: input.requestId!,
        text: input.text,
        attachments: [],
        mode: input.mode!,
        status: 'queued',
      });
      return input.requestId!;
    };
  }
  function settle(id: string, status: Session['status'] = 'idle', consumed = true) {
    const s = host.catalog.get(id),
      run = schedule.describe('chat:' + id)?.activeRun;
    if (run) host.catalog.mark(run.id, id, consumed ? 'consumed' : 'uncertain');
    s.status = status;
    if (status === 'failed') s.error = 'fixture failure';
    host.catalog.save(s);
    chat.event(s, 'settled');
  }
  function tick(recovery?: 'startup' | 'resume') {
    const report = schedule.tick({ recovery, busy: (id) => chat.busy(id) });
    report.runs.forEach((run) => chat.due(run));
    report.missed.forEach((miss) => chat.miss(miss));
    return report;
  }
  function save(id: string, prompt = '定期检查项目') {
    chat.act({
      type: 'chatSchedule',
      id,
      op: 'save',
      config: { prompt, rule: { kind: 'interval', everyMinutes: 5 } },
    });
  }
  start();
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    get host() {
      return host;
    },
    get schedule() {
      return schedule;
    },
    get chat() {
      return chat;
    },
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    restart: async () => {
      await host.close();
      start();
    },
    save,
    tick,
    settle,
    sends,
    failLaunch(error: Error | undefined) {
      launchError = error;
    },
  };
}

test('ordinary schedules atomically save, pause, resume, survive restart and delete independently', async (t) => {
  const f = fixture(t),
    chat = f.host.create(),
    assistant = f.host.create({ kind: 'assistant' });
  const other = f.host.create();
  f.schedule.set('assistant-task', { kind: 'daily', time: '09:00' });
  assert.throws(() => f.save(assistant.id), /普通会话/);
  assert.throws(
    () =>
      f.chat.act({
        type: 'chatSchedule',
        id: chat.id,
        op: 'save',
        config: { prompt: 'x', rule: { kind: 'interval', everyMinutes: 1 } },
      }),
    /参数/,
  );
  assert.equal(f.chat.list().length, 0);
  assert.throws(
    () =>
      f.chat.act({
        type: 'chatSchedule',
        id: chat.id,
        op: 'save',
        config: { prompt: 'x', rule: { kind: 'once', at: f.now - 1 } },
      }),
    /未来/,
  );
  assert.equal(f.chat.list().length, 0, 'invalid first save must not persist a binding');
  f.save(chat.id, '   核对日报  ');
  f.save(other.id);
  assert.equal(f.chat.list().find((s) => s.sessionId === chat.id)?.config.prompt, '核对日报');
  f.chat.act({ type: 'chatSchedule', id: chat.id, op: 'pause' });
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].id, other.id);
  f.settle(other.id);
  f.chat.act({
    type: 'chatSchedule',
    id: chat.id,
    op: 'save',
    config: { prompt: '查看周报', rule: { kind: 'weekly', time: '10:00', weekdays: [1, 3, 5] } },
  });
  assert.equal(
    f.chat.list().find((s) => s.sessionId === chat.id)?.paused,
    true,
    'editing should not silently unpause',
  );
  await f.restart();
  f.tick('startup');
  assert.equal(f.chat.list().find((s) => s.sessionId === chat.id)?.config.prompt, '查看周报');
  f.chat.act({ type: 'chatSchedule', id: chat.id, op: 'resume' });
  assert.equal(f.chat.list().find((s) => s.sessionId === chat.id)?.enabled, true);
  f.chat.act({ type: 'chatSchedule', id: chat.id, op: 'delete' });
  assert.equal(f.chat.list().length, 1);
  assert.equal(f.schedule.describe('chat:' + chat.id), undefined);
  assert.ok(f.schedule.describe('assistant-task'));
  assert.equal(
    f.host.catalog.get(chat.id).id,
    chat.id,
    'deleting the schedule preserves the original conversation',
  );
});

test('a due run uses the original session and durable request exactly once and reports confirmation and settlement', (t) => {
  const f = fixture(t),
    s = f.host.create(),
    other = f.host.create();
  f.save(s.id);
  f.advance(5 * 60_000);
  const [run] = f.tick().runs;
  assert.ok(run);
  f.chat.due(run);
  assert.deepEqual(f.sends, [
    { type: 'send', id: s.id, text: '定期检查项目', mode: 'followUp', requestId: run.id },
  ]);
  assert.equal(f.host.catalog.get(other.id).status, 'idle');
  assert.equal(f.chat.list()[0].running, true);
  const req = { kind: 'approval' as const, id: 'req', title: '确认', detail: '允许操作？' };
  s.status = 'waiting';
  f.host.catalog.save(s);
  f.chat.event(s, 'request', req);
  assert.equal(f.chat.list()[0].runs[0].status, 'waiting');
  assert.throws(() => f.save(s.id), /等待本次/);
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: s.id, op: 'delete' }), /等待本次/);
  f.settle(s.id);
  assert.equal(f.chat.list()[0].running, false);
  assert.equal(f.chat.list()[0].runs[0].status, 'success');
  f.chat.due(run);
  assert.equal(f.sends.length, 1, 'late duplicate dispatch must not be re-submitted');
});

test('busy and offline misses remain pending until one successful explicit catch-up and retain their history', async (t) => {
  const f = fixture(t),
    s = f.host.create();
  f.save(s.id);
  s.status = 'running';
  f.host.catalog.save(s);
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.sends.length, 0);
  assert.equal(f.chat.list()[0].missedCount, 1);
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' }), /空闲/);
  s.status = 'idle';
  f.host.catalog.save(s);
  f.advance(10 * 60_000);
  await f.restart();
  f.tick('startup');
  assert.equal(f.chat.list()[0].missedCount, 3);
  f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' });
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' }), /空闲|运行/);
  assert.equal(f.sends.length, 1);
  const next = f.chat.list()[0].next;
  f.settle(s.id, 'failed');
  assert.equal(f.chat.list()[0].missedCount, 3);
  f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' });
  f.settle(s.id);
  assert.equal(f.chat.list()[0].missedCount, 1, 'a successful catch-up covers its latest missed record');
  f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' });
  f.settle(s.id);
  assert.equal(f.chat.list()[0].missedCount, 0);
  assert.equal(f.chat.list()[0].next, next, 'manual catch-up preserves the next regular trigger');
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' }), /暂无/);
  assert.ok(f.chat.list()[0].runs.some((r) => r.status === 'missed' && r.summary.includes('已补跑')));
});

test('interruption with an unconfirmed queued message blocks another launch after restart', async (t) => {
  const f = fixture(t),
    s = f.host.create();
  f.save(s.id);
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.sends.length, 1);
  await f.restart();
  f.tick('startup');
  assert.equal(f.sends.length, 1);
  assert.equal(f.chat.list()[0].missedCount, 1);
  assert.ok(f.chat.list()[0].runs.some((r) => r.status === 'interrupted'));
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' }), /核实/);
  const queue = f.host.catalog.queue(s.id);
  assert.equal(queue[0].status, 'uncertain');
  f.host.dequeue(s.id, queue[0].id);
  f.chat.act({ type: 'chatSchedule', id: s.id, op: 'catchUp' });
  assert.equal(f.sends.length, 2);
});

test('archive pauses the schedule, invalid bindings or delegated sessions cannot be dispatched', (t) => {
  const f = fixture(t),
    ordinary = f.host.create(),
    delegate = f.host.create(),
    task = f.host.create({ kind: 'task' });
  f.host.catalog.db.exec('CREATE TABLE pi_delegations(child TEXT PRIMARY KEY,owner TEXT NOT NULL) STRICT');
  f.host.catalog.db.prepare('INSERT INTO pi_delegations VALUES(?,?)').run(delegate.id, ordinary.id);
  assert.throws(() => f.save(delegate.id), /普通会话/);
  assert.throws(() => f.save(task.id), /普通会话/);
  f.save(ordinary.id);
  f.host.update(ordinary.id, { archived: true });
  f.chat.pauseForArchive(ordinary.id);
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.sends.length, 0);
  assert.throws(() => f.chat.act({ type: 'chatSchedule', id: ordinary.id, op: 'resume' }), /恢复原会话/);
  f.host.update(ordinary.id, { archived: false });
  f.chat.act({ type: 'chatSchedule', id: ordinary.id, op: 'resume' });
  ordinary.workspace = delegate.workspace;
  f.host.catalog.save(ordinary);
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.sends.length, 0);
  assert.equal(f.chat.list()[0].missedCount, 1);
});

test('model launch failure is retained as failed and is not reported completed', (t) => {
  const f = fixture(t),
    s = f.host.create();
  f.save(s.id);
  f.failLaunch(Error('模型锁定'));
  f.advance(5 * 60_000);
  f.tick();
  assert.equal(f.chat.list()[0].runs[0].status, 'failed');
  assert.match(f.chat.list()[0].runs[0].summary, /模型锁定/);
  assert.equal(f.sends.length, 0);
});

test('a goal continuation keeps the scheduled run open until the conversation finally settles', (t) => {
  const f = fixture(t),
    s = f.host.create();
  f.save(s.id);
  f.advance(5 * 60_000);
  const [run] = f.tick().runs;
  f.host.catalog.mark(run.id, s.id, 'consumed');
  // The collaboration handler already accepted a continuation during the settled event.
  s.status = 'running';
  f.host.catalog.save(s);
  f.chat.event({ ...s, status: 'idle' }, 'settled');
  assert.equal(f.chat.list()[0].running, true);

  f.settle(s.id);
  assert.equal(f.chat.list()[0].runs[0].status, 'success');
  assert.equal(f.chat.list()[0].running, false);
});

test('a failed scheduled conversation preserves the next trigger and later succeeds without duplicate dispatch', (t) => {
  const f = fixture(t),
    s = f.host.create();
  f.save(s.id);
  const firstDue = f.chat.list()[0].next!;
  f.advance(5 * 60_000);
  const first = f.tick().runs[0];
  f.settle(s.id, 'failed'); // Simulate a network failure reported by the conversation.
  assert.equal(f.chat.list()[0].runs[0].status, 'failed');
  assert.equal(f.chat.list()[0].next, firstDue + 5 * 60_000);
  assert.equal(f.chat.list()[0].missedCount, 0);
  f.chat.due(first);
  assert.equal(f.sends.length, 1);
  f.advance(5 * 60_000);
  const second = f.tick().runs[0];
  assert.notEqual(second.id, first.id);
  assert.equal(second.scheduledAt, firstDue + 5 * 60_000);
  assert.equal(f.sends.length, 2);
  f.settle(s.id);
  assert.equal(f.chat.list()[0].runs[0].status, 'success');
  assert.equal(f.chat.list()[0].next, firstDue + 10 * 60_000);
  assert.deepEqual(f.tick(), { runs: [], missed: [] });
});
