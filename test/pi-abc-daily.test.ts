import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { assignmentTracking } from '../src/pi/manager';
import { PiSchedule, type ScheduleMiss, type ScheduleRun } from '../src/pi/schedule';

const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime();
const dateOf = (at: number) => {
  const d = new Date(at);
  const two = (part: number) => String(part).padStart(2, '0');
  return [d.getFullYear(), two(d.getMonth() + 1), two(d.getDate())].join('-');
};

type TrackingTask = Parameters<typeof assignmentTracking>[0];
type TrackingRun = TrackingTask['runs'][number];

const task = (id: string, runs: TrackingRun[], extra: Partial<TrackingTask> = {}): TrackingTask => ({
  id,
  matterId: id,
  delegationId: id,
  title: id,
  status: 'scheduled',
  takeover: false,
  summary: '',
  runs,
  ...extra,
});
const run = (id: string, at: number, status: string, extra: Partial<TrackingRun> = {}): TrackingRun => ({
  id,
  at,
  status,
  summary: '',
  sessionId: 'session',
  ...extra,
});
const claimed = (claim: ScheduleRun, status: string) =>
  run(claim.id, claim.startedAt, status, {
    executionDate: dateOf(claim.startedAt),
    kind: claim.kind,
    scheduledAt: claim.scheduledAt,
  });
const missed = (miss: ScheduleMiss) =>
  run(miss.id, miss.scheduledAt, 'missed', { kind: 'scheduled', missedCount: miss.count });

test('cross-day multi-task snapshot separates yesterday results, not-due, failure, done and missed catch-up', () => {
  const day1 = (hour: number, minute = 0) => local(2026, 11, 16, hour, minute);
  const day2 = (hour: number, minute = 0) => local(2026, 11, 17, hour, minute);
  const db = new DatabaseSync(':memory:');
  const state = { now: day1(8) };
  const schedule = new PiSchedule(db, () => state.now);
  const facts = (id: string, runs: TrackingRun[], extra: Partial<TrackingTask> = {}) =>
    assignmentTracking(task(id, runs, extra), {
      today: dateOf(state.now),
      now: state.now,
      rule: schedule.describe(id),
      uncertain: false,
      agentMode: 'standard',
    });
  try {
    schedule.set('A', { kind: 'daily', time: '09:00' });
    schedule.set('E', { kind: 'daily', time: '09:10' });
    schedule.set('G', { kind: 'daily', time: '09:20' });

    // Day 1: A succeeds, E fails, G's occurrence is missed and stays pending.
    state.now = day1(9);
    const aClaim = schedule.tick().runs[0];
    assert.equal(aClaim.taskId, 'A');
    assert.equal(schedule.finish(aClaim.id, 'success'), true);
    state.now = day1(9, 10);
    const eClaim = schedule.tick().runs[0];
    assert.equal(eClaim.taskId, 'E');
    assert.equal(schedule.finish(eClaim.id, 'failed'), true);
    state.now = day1(9, 25);
    const [gMiss] = schedule.tick().missed;
    assert.equal(gMiss.taskId, 'G');
    assert.equal(gMiss.reason, 'late');
    assert.equal(gMiss.count, 1);

    // Day 2 schedules are configured the day before, so they are not yet due at 08:00.
    state.now = day1(12);
    for (const [id, time] of [
      ['B', '09:05'],
      ['C', '09:10'],
      ['D', '09:15'],
    ] as const)
      schedule.set(id, { kind: 'daily', time });

    const aRuns = [claimed(aClaim, 'done')];
    const eRuns = [claimed(eClaim, 'failed')];
    const gRuns = [missed(gMiss)];
    state.now = day2(8);
    const beforeDue = {
      A: facts('A', aRuns, { status: 'done' }),
      E: facts('E', eRuns, { status: 'failed' }),
      G: facts('G', gRuns, { status: 'missed' }),
      B: facts('B', []),
      C: facts('C', []),
      D: facts('D', []),
    };
    assert.equal(beforeDue.A.dayState, 'not_due');
    assert.equal(beforeDue.A.nextState, 'today');
    assert.equal(beforeDue.A.successfulToday, false);
    assert.equal(beforeDue.A.attemptedToday, false);
    assert.equal(beforeDue.A.executionDate, '2026-11-16');
    assert.equal(beforeDue.A.lastSuccess?.day, 'yesterday');
    assert.equal(beforeDue.A.lastSuccess?.makeup, false);
    assert.equal(beforeDue.E.dayState, 'not_due');
    assert.equal(beforeDue.E.nextState, 'today');
    assert.equal(beforeDue.E.successfulToday, false);
    assert.equal(beforeDue.E.attemptedToday, false);
    assert.equal(beforeDue.E.lastSuccess, undefined);
    assert.equal(beforeDue.E.lastFailure?.day, 'yesterday');
    assert.equal(beforeDue.E.lastFailure?.executionDate, '2026-11-16');
    assert.equal(beforeDue.G.dayState, 'missed');
    assert.equal(beforeDue.G.successfulToday, false);
    assert.equal(beforeDue.G.pendingMiss?.scheduledDay, 'yesterday');
    assert.equal(beforeDue.G.pendingMiss?.makeupRunning, false);
    assert.equal(beforeDue.G.lastSuccess, undefined);
    for (const id of ['B', 'C', 'D'] as const) {
      assert.equal(beforeDue[id].dayState, 'not_due');
      assert.equal(beforeDue[id].nextState, 'today');
      assert.equal(beforeDue[id].attemptedToday, false);
      assert.equal(beforeDue[id].successfulToday, false);
    }

    // Pause yesterday's and G's schedules so only today's occurrences run.
    state.now = day2(8, 30);
    schedule.pause('A');
    schedule.pause('E');
    schedule.pause('G');

    state.now = day2(9, 5);
    const [bClaim] = schedule.tick().runs;
    assert.equal(bClaim.taskId, 'B');
    assert.equal(schedule.finish(bClaim.id, 'success'), true);
    state.now = day2(9, 10);
    const [cClaim] = schedule.tick().runs;
    assert.equal(cClaim.taskId, 'C');
    assert.equal(schedule.finish(cClaim.id, 'failed'), true);

    // D is due but busy, so its occurrence is recorded as missed and never double-claimed.
    state.now = day2(9, 15);
    const tick = schedule.tick({ busy: (id) => id === 'D' });
    assert.deepEqual(tick.runs, []);
    const [dMiss] = tick.missed;
    assert.equal(dMiss.taskId, 'D');
    assert.equal(dMiss.reason, 'busy');
    assert.deepEqual(schedule.tick(), { runs: [], missed: [] });
    assert.equal(schedule.describe('D')?.missed.length, 1);
    assert.equal(schedule.next('D'), local(2026, 11, 18, 9, 15));

    const bRuns = [claimed(bClaim, 'done')];
    const cRuns = [claimed(cClaim, 'failed')];
    const dMissRuns = [missed(dMiss)];
    assert.equal(facts('B', bRuns, { status: 'done' }).dayState, 'done');
    assert.equal(facts('B', bRuns, { status: 'done' }).successfulToday, true);
    assert.equal(facts('B', bRuns, { status: 'done' }).lastSuccess?.day, 'today');
    assert.equal(facts('B', bRuns, { status: 'done' }).nextState, 'tomorrow');
    const failedToday = facts('C', cRuns, { status: 'failed' });
    assert.equal(failedToday.dayState, 'failed');
    assert.equal(failedToday.successfulToday, false);
    assert.equal(failedToday.attemptedToday, true);
    assert.equal(failedToday.lastFailure?.day, 'today');
    assert.equal(failedToday.lastFailure?.executionDate, '2026-11-17');
    assert.equal(failedToday.lastSuccess, undefined);
    const missedToday = facts('D', dMissRuns, { status: 'missed' });
    assert.equal(missedToday.dayState, 'missed');
    assert.equal(missedToday.pendingMiss?.scheduledDay, 'today');
    assert.equal(missedToday.pendingMiss?.reason, 'busy');
    assert.equal(missedToday.pendingMiss?.count, 1);
    assert.equal(missedToday.pendingMiss?.makeupRunning, false);
    assert.equal(missedToday.nextState, 'tomorrow');

    // Manual catch-up reuses the missed claim point and keeps the next schedule intact.
    state.now = day2(9, 16);
    const catchUp = schedule.manual('D')!;
    assert.equal(catchUp.kind, 'manual');
    assert.equal(catchUp.scheduledAt, dMiss.lastScheduledAt);
    assert.equal(catchUp.startedAt, state.now);
    assert.equal(schedule.manual('D'), undefined);
    assert.deepEqual(schedule.tick(), { runs: [], missed: [] });
    const catchUpRuns = [
      run(catchUp.id, catchUp.startedAt, 'running', {
        executionDate: dateOf(catchUp.startedAt),
        kind: catchUp.kind,
        scheduledAt: catchUp.scheduledAt,
      }),
      ...dMissRuns,
    ];
    const catchingUp = facts('D', catchUpRuns, { status: 'running' });
    assert.equal(catchingUp.dayState, 'running');
    assert.equal(catchingUp.pendingMiss?.scheduledDay, 'today');
    assert.equal(catchingUp.pendingMiss?.makeupRunning, true);
    assert.equal(catchingUp.pendingMiss?.makeupRunId, catchUp.id);
    assert.equal(catchingUp.successfulToday, false);

    assert.equal(schedule.finish(catchUp.id, 'success'), true);
    assert.equal(schedule.finish(catchUp.id, 'success'), false);
    assert.equal(schedule.describe('D')?.missed.length, 0);
    assert.equal(schedule.next('D'), local(2026, 11, 18, 9, 15));
    const caughtUp = facts(
      'D',
      [
        run(catchUp.id, catchUp.startedAt, 'done', {
          executionDate: dateOf(catchUp.startedAt),
          kind: catchUp.kind,
          scheduledAt: catchUp.scheduledAt,
        }),
        ...dMissRuns,
      ],
      { status: 'done' },
    );
    assert.equal(caughtUp.dayState, 'done');
    assert.equal(caughtUp.successfulToday, true);
    assert.equal(caughtUp.lastSuccess?.day, 'today');
    assert.equal(caughtUp.lastSuccess?.kind, 'manual');
    assert.equal(caughtUp.lastSuccess?.makeup, true);
    assert.equal(caughtUp.lastSuccess?.scheduledAt !== undefined, true);
    assert.equal(caughtUp.pendingMiss, undefined);
    assert.equal(caughtUp.nextState, 'tomorrow');

    // Yesterday's paused failure is not reported as today's failure or completion.
    const failedYesterday = facts('E', eRuns, { status: 'failed' });
    assert.equal(failedYesterday.dayState, 'none');
    assert.equal(failedYesterday.nextState, 'none');
    assert.equal(failedYesterday.paused, true);
    assert.equal(failedYesterday.successfulToday, false);
    assert.equal(failedYesterday.lastFailure?.day, 'yesterday');
    const doneYesterday = facts('A', aRuns, { status: 'done' });
    assert.equal(doneYesterday.dayState, 'none');
    assert.equal(doneYesterday.successfulToday, false);
    assert.equal(doneYesterday.lastSuccess?.day, 'yesterday');
    assert.equal(facts('G', gRuns, { status: 'missed' }).pendingMiss?.scheduledDay, 'yesterday');
  } finally {
    db.close();
  }
});
