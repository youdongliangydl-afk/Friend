import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';

type Input = Extract<ToWorker, { type: 'send' }>;
type Snapshot = { taskId: string; sessionId: string; status: string; runId?: string; [key: string]: any };

const day1 = +new Date(2026, 11, 24, 8, 0, 0);
const day1Nine = +new Date(2026, 11, 24, 9, 0, 0);
const day2Eight = +new Date(2026, 11, 25, 8, 0, 0);
const day2Nine = +new Date(2026, 11, 25, 9, 0, 0);
const day2Ten = +new Date(2026, 11, 25, 10, 0, 0);
const day3Nine = +new Date(2026, 11, 26, 9, 0, 0);
const EVENT_PREFIX = '[Friend 任务事件] ';
const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 250));

function localDay(time: number) {
  const d = new Date(time);
  const two = (part: number) => String(part).padStart(2, '0');
  return [d.getFullYear(), two(d.getMonth() + 1), two(d.getDate())].join('-');
}

// Replace only the worker process boundary. Host admission, SQLite persistence,
// Manager dispatch, wake batching and schedule claims run for real.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-doro-longrun-')));
  const settings: Settings = {
    permission: 'ask',
    defaultMode: 'followUp',
    desktop: { assistantEnabled: true },
    webProvider: 'duckduckgo',
    webConfigured: false,
    profiles: [{ id: 'p', model: 'model', active: true, locked: false, baseUrl: 'https://test.invalid' }],
  };
  let clock = day1;
  const now = () => clock;
  const closes: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of closes.reverse()) await close();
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
    const schedules = new PiSchedule(host.catalog.db, now);
    const manager = new Manager(host, schedules, undefined, now);
    host.extension = manager;
    const ownerId = manager.ensure();

    function runner() {
      return {
        outgoing: [] as Input[],
        ready: false,
        revision: 0,
        messages: [] as unknown[],
        pending: new Map(),
        callbacks: new Map(),
        questionTimers: new Map(),
        remotes: new Map(),
        tools: [] as string[],
        // release() only needs a child whose exit is already complete.
        child: {
          exitCode: 0,
          signalCode: null,
          connected: false,
          once() {},
          on() {},
          off() {},
          kill() {},
          send() {},
        },
      };
    }
    const consumed = new Set<string>();
    const runners = new Map<string, ReturnType<typeof runner>>();
    const worker = (s: StoredSession) => {
      if (!runners.has(s.id)) runners.set(s.id, runner());
      return runners.get(s.id)!;
    };
    Reflect.set(host, 'live', runners);
    Reflect.set(host, 'open', worker);
    const receive = (s: StoredSession, event: FromWorker) =>
      Reflect.get(host, 'receive').call(host, s, worker(s), event);

    const session = (id: string) => host.catalog.get(id);
    const assistant = () => session(ownerId);
    const task = (id: string) => manager.list().find((item) => item.id === id) as any;
    const pendingFor = (s: StoredSession) => worker(s).outgoing.filter((input) => !consumed.has(input.id));
    const pendingInput = (s: StoredSession) => {
      const input = pendingFor(s).at(-1);
      if (!input) throw Error('该会话没有待送出的输入：' + s.title);
      return input;
    };
    const call = (s: StoredSession, name: string, args: Record<string, unknown> = {}) =>
      manager.call(s, name, args, new AbortController().signal);

    function started(s: StoredSession, input = pendingInput(s)) {
      consumed.add(input.id);
      receive(s, { type: 'started' });
      receive(s, {
        type: 'message',
        message: { role: 'user', id: input.id, entryId: input.id, at: clock, text: input.text },
      });
      receive(s, { type: 'ack', id: input.id, status: 'consumed', entryId: input.id });
    }

    function finish(s: StoredSession, text: string) {
      const dir = host.catalog.dir(s.id);
      mkdirSync(dir, { recursive: true });
      if (!s.piSessionId) s.piSessionId = 'pi-' + s.id;
      if (!s.file) s.file = join(dir, 'test_' + s.piSessionId + '.jsonl');
      const file = s.file!;
      const timestamp = new Date(clock).toISOString();
      const rows: any[] = existsSync(file)
        ? readFileSync(file, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
      if (!rows.length) {
        rows.push({ type: 'session', version: 3, id: s.piSessionId, timestamp, cwd: s.workspace });
        rows.push({
          type: 'message',
          id: 'input',
          parentId: null,
          timestamp,
          message: { role: 'user', content: 'original', timestamp: clock },
        });
      }
      const parentId = rows.filter((row) => row.type === 'message').at(-1)?.id ?? null;
      const id = 'reply-' + randomUUID();
      rows.push({
        type: 'message',
        id,
        parentId,
        timestamp,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stopReason: 'stop',
          timestamp: clock,
        },
      });
      writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      receive(s, {
        type: 'message',
        message: { role: 'assistant', text, id, entryId: id, at: clock, finalAnswer: true },
      });
      receive(s, { type: 'settled', aborted: false });
    }

    const sendUser = (text: string) => {
      const s = assistant();
      host.send({ type: 'send', id: s.id, text, mode: 'followUp' });
      const input = pendingInput(s);
      started(s, input);
      return input;
    };
    const startTask = (sessionId: string) => {
      const s = session(sessionId);
      const input = pendingInput(s);
      started(s, input);
      return input;
    };
    const finishTask = (sessionId: string, text: string) => finish(session(sessionId), text);
    const settled = (sessionId: string) => receive(session(sessionId), { type: 'settled', aborted: false });
    const parseEvents = (input: Input) => JSON.parse(input.text.slice(EVENT_PREFIX.length)) as any[];
    const route = (options: { recovery?: 'startup' | 'resume' } = {}) => {
      const result = schedules.tick({ busy: manager.busy, ...options });
      for (const run of result.runs) manager.due(run);
      for (const miss of result.missed) manager.miss(miss);
      return result;
    };
    const createDaily = async (quote: string, title = '日报', goal = '整理日报') =>
      (await call(assistant(), 'task_schedule_new', {
        title,
        goal,
        schedule: { kind: 'daily', time: '09:00' },
        scheduleQuote: quote,
      })) as Snapshot;
    // A dispatched review wake is handled by the manager's background turn.
    const review = async (taskId: string, summary: string) => {
      await wait();
      const s = assistant();
      const input = pendingInput(s);
      started(s, input);
      const inspected = (await call(s, 'task_inspect', { taskId })) as Snapshot;
      await call(s, 'task_review', { taskId, runId: inspected.runId, verdict: 'done', summary });
      finish(s, '已核验');
      return inspected;
    };

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      manager.close();
      await host.close();
    };
    closes.push(close);

    return {
      host,
      manager,
      schedules,
      settings,
      open,
      close,
      now,
      setClock: (time: number) => {
        clock = time;
      },
      day: localDay,
      session,
      assistant,
      task,
      call,
      started,
      finish,
      sendUser,
      startTask,
      finishTask,
      settled,
      pendingFor,
      pendingInput,
      parseEvents,
      route,
      createDaily,
      review,
      wait,
    };
  }
  return { ...open(), open };
}

test('两条每日任务与临时任务并行执行，并各自作为独立批次请求核验', async (t) => {
  const f = fixture(t);
  const turn = f.sendUser('每天九点整理A；每天九点整理B；现在处理临时任务');
  const A = await f.createDaily('每天九点整理A', '日报A', '整理A数据');
  const B = await f.createDaily('每天九点整理B', '日报B', '整理B数据');
  const temp = (await f.call(f.assistant(), 'task_create', {
    title: '临时任务',
    goal: '立即处理临时任务',
  })) as Snapshot;
  assert.equal(A.status, 'scheduled');
  assert.equal(B.status, 'scheduled');
  assert.equal(temp.status, 'running');
  f.startTask(temp.sessionId);
  f.finish(f.assistant(), '已安排，立即任务已启动');

  f.setClock(day1Nine);
  const tick = f.route();
  assert.equal(tick.missed.length, 0);
  assert.deepEqual(tick.runs.map((run) => run.taskId).sort(), [A.taskId, B.taskId].sort());
  for (const run of tick.runs) {
    assert.equal(run.scheduledAt, day1Nine);
    assert.equal(run.kind, 'scheduled');
  }
  const runByTask = new Map(tick.runs.map((run) => [run.taskId, run]));
  f.startTask(A.sessionId);
  f.startTask(B.sessionId);

  // All three sessions are active at once; finish them in the same turn batch.
  f.finishTask(A.sessionId, '日报A完成');
  f.finishTask(B.sessionId, '日报B完成');
  f.finishTask(temp.sessionId, '临时任务完成');
  await f.wait();

  const pending = f.pendingFor(f.assistant());
  assert.equal(pending.length, 1);
  const events = f.parseEvents(pending[0]);
  assert.equal(events.length, 3);
  const byTask = new Map(events.map((event) => [event.taskId, event]));
  for (const item of [A, B, temp]) {
    const event = byTask.get(item.taskId);
    assert.ok(event);
    assert.equal(event.status, 'review');
    assert.equal(event.eventKind, 'review');
    assert.equal(event.batchReadyForReview, true);
    assert.equal(event.executionDate, f.day(day1Nine));
  }
  // Scheduled runs start their own delegation; the immediate task keeps the user request batch.
  assert.equal(byTask.get(temp.taskId).delegationId, turn.id);
  for (const item of [A, B]) {
    const run = runByTask.get(item.taskId)!;
    const event = byTask.get(item.taskId);
    assert.equal(event.runId, run.id);
    assert.equal(event.delegationId, run.id);
    assert.equal(f.schedules.describe(item.taskId)?.activeRun?.id, run.id);
  }
  assert.equal(new Set(events.map((event) => event.delegationId)).size, 3);
  assert.equal(f.schedules.next(A.taskId), day2Nine);
  assert.equal(f.schedules.next(temp.taskId), undefined);
});

test('重复唤醒去重并在两次尝试后停止，重复的完成事件不会重新排队或改写执行记录', async (t) => {
  const f = fixture(t);
  f.sendUser('每天九点整理日报');
  const task = await f.createDaily('每天九点整理日报');
  f.finish(f.assistant(), '已安排');

  f.setClock(day1Nine);
  const [run] = f.route().runs;
  f.startTask(task.sessionId);
  f.finishTask(task.sessionId, '日报完成');
  await f.wait();

  let pending = f.pendingFor(f.assistant());
  assert.equal(pending.length, 1);
  const first = f.parseEvents(pending[0]);
  assert.equal(first.length, 1);
  assert.equal(first[0].taskId, task.taskId);
  assert.equal(first[0].eventKind, 'review');
  assert.match(first[0].reason, /核对|验收/);

  // The manager receives the wake but does not review; one bounded retry is allowed.
  f.started(f.assistant(), pending[0]);
  f.finish(f.assistant(), '稍后核验');
  await f.wait();
  pending = f.pendingFor(f.assistant());
  assert.equal(pending.length, 1);
  const second = f.parseEvents(pending[0]);
  assert.equal(second[0].taskId, task.taskId);
  assert.equal(second[0].reason, first[0].reason);

  f.started(f.assistant(), pending[0]);
  f.finish(f.assistant(), '仍稍后核验');
  await f.wait();
  assert.equal(f.pendingFor(f.assistant()).length, 0);

  // A duplicate settled event for the same run neither wakes again nor settles the claim.
  f.settled(task.sessionId);
  await f.wait();
  assert.equal(f.pendingFor(f.assistant()).length, 0);
  assert.equal(f.task(task.taskId).status, 'review');
  assert.equal(f.task(task.taskId).reviewInterrupted, true);
  assert.equal(f.schedules.describe(task.taskId)?.activeRun?.id, run.id);
});

test('重启回收中断的计划执行并记录错过，手动补跑成功后结清记录并保持原日程', async (t) => {
  const f = fixture(t);
  f.sendUser('每天九点整理日报');
  const task = await f.createDaily('每天九点整理日报');
  f.finish(f.assistant(), '已安排');

  f.setClock(day1Nine);
  const [run] = f.route().runs;
  f.startTask(task.sessionId);
  assert.equal(f.schedules.describe(task.taskId)?.activeRun?.id, run.id);
  await f.close();

  const r = f.open();
  r.setClock(+new Date(2026, 11, 24, 9, 5, 0));
  assert.equal(r.task(task.taskId).status, 'stopped');
  assert.equal(r.schedules.history(task.taskId).find((item) => item.id === run.id)?.status, 'running');

  const startup = r.route({ recovery: 'startup' });
  assert.equal(startup.runs.length, 0);
  assert.equal(startup.missed.length, 1);
  const miss = startup.missed[0];
  assert.equal(miss.taskId, task.taskId);
  assert.equal(miss.reason, 'interrupted');
  assert.equal(r.schedules.history(task.taskId).find((item) => item.id === run.id)?.status, 'interrupted');
  let missRow = r.schedules.missHistory(task.taskId)[0];
  assert.equal(missRow.reason, 'interrupted');
  assert.equal(missRow.resolvedAt, undefined);
  let listed = r.task(task.taskId);
  assert.equal(listed.status, 'stopped');
  assert.ok(listed.runs.some((item: any) => item.status === 'missed' && item.missedCount === 1));

  r.sendUser('请补跑错过的日报');
  await r.call(r.assistant(), 'task_run_once', { taskId: task.taskId });
  const manual = r.schedules.describe(task.taskId)!;
  assert.equal(manual.activeRun?.kind, 'manual');
  assert.equal(manual.activeRun?.scheduledAt, miss.scheduledAt);
  const manualRunId = manual.activeRun!.id;
  assert.equal(r.schedules.missHistory(task.taskId)[0].resolvedAt, undefined);
  const retryInput = r.startTask(task.sessionId);
  assert.match(retryInput.text, /请按原任务补做一次/);
  assert.match(retryInput.text, /整理日报/);
  assert.match(String(retryInput.context), /手动补跑/);
  r.finish(r.assistant(), '已安排补跑');

  r.finishTask(task.sessionId, '补跑完成');
  await r.review(task.taskId, '补跑完成，无新增文件');
  missRow = r.schedules.missHistory(task.taskId)[0];
  assert.equal(missRow.resolvedAt, r.now());
  assert.equal(r.schedules.describe(task.taskId)?.activeRun, undefined);
  assert.equal(r.schedules.history(task.taskId).find((item) => item.id === manualRunId)?.status, 'success');
  assert.equal(r.schedules.next(task.taskId), day2Nine);
  listed = r.task(task.taskId);
  assert.equal(listed.status, 'done');
  assert.equal(listed.executionDate, r.day(r.now()));
});

test('隔天追问开启新的执行日并保留前日记录，不改变既有的每日日程', async (t) => {
  const f = fixture(t);
  f.sendUser('每天九点整理日报');
  const task = await f.createDaily('每天九点整理日报');
  f.finish(f.assistant(), '已安排');
  f.setClock(day1Nine);
  f.route();
  f.startTask(task.sessionId);
  f.finishTask(task.sessionId, '第一天日报完成');
  await f.review(task.taskId, '第一天日报核对完成');
  assert.equal(f.task(task.taskId).status, 'done');
  assert.equal(f.task(task.taskId).executionDate, f.day(day1));
  assert.equal(f.schedules.next(task.taskId), day2Nine);

  f.setClock(day2Ten);
  f.sendUser('昨天的日报已收到，今天补充一份');
  const before = (await f.call(f.assistant(), 'task_list', {})) as any;
  const previous = before.tasks.find((item: any) => item.taskId === task.taskId);
  assert.equal(previous.executionDate, f.day(day1));
  assert.equal(previous.attemptedToday, false);
  assert.equal(previous.successfulToday, false);
  assert.equal(previous.lastSuccess.executionDate, f.day(day1));

  const continued = (await f.call(f.assistant(), 'task_continue', {
    taskId: task.taskId,
    text: '补充今天的数据',
  })) as Snapshot;
  assert.equal(continued.status, 'running');
  assert.equal(continued.executionDate, f.day(day2Ten));
  assert.equal(continued.attemptedToday, true);
  assert.equal(continued.successfulToday, false);
  const input = f.startTask(task.sessionId);
  assert.match(input.text, /补充今天的数据/);
  assert.match(String(input.context), new RegExp('实际执行日期（本地）为 ' + f.day(day2Ten)));
  f.finishTask(task.sessionId, '第二天补充完成');

  const inspected = (await f.call(f.assistant(), 'task_inspect', { taskId: task.taskId })) as Snapshot;
  await f.call(f.assistant(), 'task_review', {
    taskId: task.taskId,
    runId: inspected.runId,
    verdict: 'done',
    summary: '第二天补充已核验',
  });
  const after = (await f.call(f.assistant(), 'task_list', {})) as any;
  const current = after.tasks.find((item: any) => item.taskId === task.taskId);
  assert.equal(current.status, 'done');
  assert.equal(current.executionDate, f.day(day2Ten));
  assert.equal(current.attemptedToday, true);
  assert.equal(current.successfulToday, true);
  assert.equal(current.lastSuccess.runId, inspected.runId);
  assert.equal(current.lastSuccess.executionDate, f.day(day2Ten));
  assert.equal(f.schedules.next(task.taskId), day2Nine);
  const detail = (await f.call(f.assistant(), 'task_inspect', { taskId: task.taskId })) as any;
  assert.deepEqual(
    detail.runs.filter((item: any) => item.status === 'done').map((item: any) => item.executionDate),
    [f.day(day2Ten), f.day(day1)],
  );
  f.finish(f.assistant(), '已补充');
});

test('接管期间不唤醒、下一期计划记为错过；交还有新成果后才请求核验', async (t) => {
  const f = fixture(t);
  f.sendUser('每天九点整理日报');
  const task = await f.createDaily('每天九点整理日报');
  f.finish(f.assistant(), '已安排');
  f.setClock(day1Nine);
  const [run] = f.route().runs;
  f.startTask(task.sessionId);
  f.finishTask(task.sessionId, '第一天日报完成');
  await f.review(task.taskId, '第一天日报核对完成');
  assert.equal(f.task(task.taskId).status, 'done');

  f.setClock(day2Eight);
  f.manager.control({ type: 'task', taskId: task.taskId, op: 'takeover' });
  assert.equal(f.task(task.taskId).takeover, true);
  assert.equal(f.session(task.sessionId).takeover, true);

  // The user continues the session manually while taken over.
  const taskSession = f.session(task.sessionId);
  f.host.send({ type: 'send', id: taskSession.id, text: '用户接管后补充', mode: 'followUp' });
  const takeoverInput = f.pendingInput(taskSession);
  f.started(taskSession, takeoverInput);
  f.finish(taskSession, '用户接管期间补充完成');
  await f.wait();
  assert.equal(f.pendingFor(f.assistant()).length, 0);
  let listed = f.task(task.taskId);
  assert.equal(listed.status, 'done');
  assert.equal(listed.takeover, true);
  assert.match(listed.summary, /用户接管期间补充完成/);

  f.setClock(day2Nine);
  const tick = f.route();
  assert.equal(tick.runs.length, 0);
  assert.equal(tick.missed.length, 1);
  assert.equal(tick.missed[0].taskId, task.taskId);
  assert.equal(tick.missed[0].reason, 'busy');
  assert.equal(f.pendingFor(f.session(task.sessionId)).length, 0);
  assert.equal(f.pendingFor(f.assistant()).length, 0);
  const missed = f.schedules.missHistory(task.taskId)[0];
  assert.equal(missed.reason, 'busy');
  assert.equal(missed.resolvedAt, undefined);
  listed = f.task(task.taskId);
  assert.equal(listed.takeover, true);
  assert.ok(listed.runs.some((item: any) => item.status === 'missed'));
  assert.equal(f.schedules.next(task.taskId), day3Nine);

  f.setClock(day2Ten);
  f.manager.control({ type: 'task', taskId: task.taskId, op: 'return' });
  listed = f.task(task.taskId);
  assert.equal(listed.takeover, false);
  assert.equal(listed.status, 'review');
  assert.match(listed.summary, /接管期间的新成果/);
  await f.wait();
  const pending = f.pendingFor(f.assistant());
  assert.equal(pending.length, 1);
  const events = f.parseEvents(pending[0]);
  const event = events.find((item: any) => item.taskId === task.taskId);
  assert.ok(event);
  assert.equal(event.taskId, task.taskId);
  assert.equal(event.runId, run.id);
  assert.equal(event.status, 'review');
  assert.equal(event.eventKind, 'review');
  assert.equal(event.takeover, false);
  assert.match(event.reason, /交还/);
  // Returning does not silently execute the missed occurrence.
  assert.equal(f.schedules.missHistory(task.taskId)[0].resolvedAt, undefined);
});
