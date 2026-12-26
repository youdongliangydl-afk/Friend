import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  describeSchedule,
  MAX_INTERVAL_MINUTES,
  MAX_TASK_HISTORY,
  MIN_INTERVAL_MINUTES,
  nextRunAt,
  validSchedule,
} from '../scheduler/schedule';

export type ScheduleSpec =
  | { kind: 'daily' | 'weekdays'; time: string }
  | { kind: 'weekly'; time: string; weekday: number }
  | { kind: 'weekly'; time: string; weekdays: number[] }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'once'; at: number };

// The model supplies a schedule in the machine's local timezone. No prose is parsed.
const MAX_DATE = 8_640_000_000_000_000;
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
export const scheduleSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'interval', 'once'] },
    time: {
      type: 'string',
      pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
      description: 'Local machine time HH:MM; required for daily, weekdays, weekly.',
    },
    weekday: {
      type: 'integer',
      minimum: 0,
      maximum: 6,
      description: 'Weekly on one day; Sunday=0, Saturday=6.',
    },
    weekdays: {
      type: 'array',
      minItems: 1,
      maxItems: 7,
      uniqueItems: true,
      items: { type: 'integer', minimum: 0, maximum: 6 },
      description: 'Weekly on multiple days; specify either weekday or weekdays.',
    },
    everyMinutes: {
      type: 'integer',
      minimum: MIN_INTERVAL_MINUTES,
      maximum: MAX_INTERVAL_MINUTES,
      description: 'Required for interval.',
    },
    at: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_DATE,
      description: 'Required for once; Unix epoch milliseconds.',
    },
  },
};

export function validScheduleSpec(value: unknown): value is ScheduleSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  const keys = Object.keys(spec);
  if (spec.kind === 'weekly' && Array.isArray(spec.weekdays)) {
    const days: unknown[] = spec.weekdays;
    return (
      keys.every((k) => ['kind', 'time', 'weekdays'].includes(k)) &&
      days.length > 0 &&
      days.length <= 7 &&
      new Set(days).size === days.length &&
      days.every((day) => validSchedule({ kind: 'weekly', time: spec.time, weekday: day }))
    );
  }
  if (!validSchedule(spec)) return false;
  switch (spec.kind) {
    case 'daily':
    case 'weekdays':
      return keys.every((k) => ['kind', 'time'].includes(k));
    case 'weekly':
      return keys.every((k) => ['kind', 'time', 'weekday'].includes(k));
    case 'interval':
      return keys.every((k) => ['kind', 'everyMinutes'].includes(k));
    case 'once':
      return keys.every((k) => ['kind', 'at'].includes(k)) && spec.at! <= MAX_DATE;
  }
}

function nextOccurrence(spec: ScheduleSpec, from: number): number | undefined {
  if (spec.kind === 'weekly' && 'weekdays' in spec) {
    const times = spec.weekdays.map((weekday) =>
      nextRunAt({ kind: 'weekly', time: spec.time, weekday }, from),
    );
    const earliest = Math.min(...times.filter((time): time is number => time !== undefined));
    return Number.isFinite(earliest) ? earliest : undefined;
  }
  const next = nextRunAt(spec, from);
  return next !== undefined && Number.isSafeInteger(next) && next <= MAX_DATE ? next : undefined;
}

function description(spec: ScheduleSpec): string {
  if (spec.kind === 'weekly' && 'weekdays' in spec) {
    return (
      '每' +
      [...spec.weekdays]
        .sort((a, b) => a - b)
        .map((day) => weekdays[day])
        .join('、') +
      ' ' +
      spec.time
    );
  }
  return describeSchedule(spec);
}

export interface ScheduleRun {
  id: string;
  taskId: string;
  scheduledAt: number;
  startedAt: number;
  kind: 'scheduled' | 'manual' | 'folder' | 'calendar' | 'feishu' | 'wechat';
}

export type ScheduleMissReason = 'startup' | 'resume' | 'late' | 'busy' | 'interrupted';
export interface ScheduleMiss {
  id: string;
  taskId: string;
  scheduledAt: number;
  lastScheduledAt: number;
  count: number;
  reason: ScheduleMissReason;
  recordedAt: number;
}

export interface ScheduleState {
  taskId: string;
  spec: ScheduleSpec;
  description: string;
  paused: boolean;
  nextRunAt?: number;
  activeRun?: ScheduleRun;
  missed: ScheduleMiss[];
}

export interface ScheduleTickOptions {
  recovery?: 'startup' | 'resume';
  busy?: (taskId: string) => boolean;
}

export interface ScheduleTickResult {
  runs: ScheduleRun[];
  missed: ScheduleMiss[];
}

export type ScheduleRunStatus = 'success' | 'failed' | 'interrupted';
export type ScheduleHistoryRun = ScheduleRun & { status: ScheduleRunStatus | 'running'; finishedAt?: number };
export type ScheduleMissHistory = ScheduleMiss & { resolvedAt?: number };

type ScheduleRow = { task_id: string; spec: string; paused: number; next_run: number | null };
type RunRow = {
  id: string;
  task_id: string;
  scheduled_at: number;
  started_at: number;
  kind: ScheduleRun['kind'];
  status: ScheduleRunStatus | null;
  finished_at: number | null;
};
type MissRow = {
  id: string;
  task_id: string;
  scheduled_at: number;
  last_scheduled_at: number;
  count: number;
  reason: ScheduleMissReason;
  recorded_at: number;
  resolved_at: number | null;
};

function runFrom(row: RunRow): ScheduleRun {
  return {
    id: row.id,
    taskId: row.task_id,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at,
    kind: row.kind,
  };
}
function missFrom(row: MissRow): ScheduleMiss {
  return {
    id: row.id,
    taskId: row.task_id,
    scheduledAt: row.scheduled_at,
    lastScheduledAt: row.last_scheduled_at,
    count: row.count,
    reason: row.reason,
    recordedAt: row.recorded_at,
  };
}

// Timers can fire slightly late even while the computer is awake.
const TIMER_GRACE_MS = 60_000;

function elapsedOccurrences(spec: ScheduleSpec, first: number, now: number) {
  if (spec.kind === 'interval') {
    const interval = spec.everyMinutes * 60_000;
    const count = Math.floor((now - first) / interval) + 1;
    const last = first + (count - 1) * interval;
    return { last, count, next: nextOccurrence(spec, last) };
  }
  let last = first;
  let count = 1;
  let next = nextOccurrence(spec, last);
  while (next !== undefined && next <= now) {
    last = next;
    count++;
    next = nextOccurrence(spec, last);
  }
  return { last, count, next };
}

/** Durable claims and missed occurrences. The caller owns all clocks and model dispatch. */
export class PiSchedule {
  // Recover only claims that predate this scheduler, even if startup is signalled twice.
  private readonly previousClaims: Set<string>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
    private readonly enabled: (taskId: string) => boolean = () => true,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_schedules(
        task_id TEXT PRIMARY KEY, spec TEXT NOT NULL, paused INTEGER NOT NULL,
        next_run INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_schedule_runs(
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, scheduled_at INTEGER NOT NULL,
        started_at INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT, finished_at INTEGER
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS pi_schedule_current_run ON pi_schedule_runs(task_id) WHERE status IS NULL;
      CREATE TABLE IF NOT EXISTS pi_schedule_misses(
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, scheduled_at INTEGER NOT NULL,
        last_scheduled_at INTEGER NOT NULL, count INTEGER NOT NULL, reason TEXT NOT NULL,
        recorded_at INTEGER NOT NULL, covered_by TEXT, resolved_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pi_schedule_pending_misses ON pi_schedule_misses(task_id, resolved_at);
    `);
    this.previousClaims = new Set(
      db
        .prepare('SELECT id FROM pi_schedule_runs WHERE status IS NULL')
        .all()
        .map((row) => String(row.id)),
    );
  }

  private atomic<T>(fn: () => T): T {
    // A caller may bind task content and its schedule in one catalog transaction.
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT pi_schedule_op' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE pi_schedule_op' : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO pi_schedule_op; RELEASE pi_schedule_op' : 'ROLLBACK');
      throw error;
    }
  }

  private row(taskId: string): ScheduleRow | undefined {
    return this.db.prepare('SELECT * FROM pi_schedules WHERE task_id=?').get(taskId) as
      | ScheduleRow
      | undefined;
  }

  private current(taskId: string): ScheduleRun | undefined {
    const row = this.db
      .prepare('SELECT * FROM pi_schedule_runs WHERE task_id=? AND status IS NULL')
      .get(taskId) as RunRow | undefined;
    return row && runFrom(row);
  }

  private state(row: ScheduleRow): ScheduleState {
    const spec = JSON.parse(row.spec) as ScheduleSpec;
    const missed = this.db
      .prepare(
        'SELECT * FROM pi_schedule_misses WHERE task_id=? AND resolved_at IS NULL ORDER BY recorded_at, rowid',
      )
      .all(row.task_id) as MissRow[];
    return {
      taskId: row.task_id,
      spec,
      description: description(spec),
      paused: !!row.paused,
      nextRunAt: row.paused ? undefined : (row.next_run ?? undefined),
      activeRun: this.current(row.task_id),
      missed: missed.map(missFrom),
    };
  }

  describe(taskId: string): ScheduleState | undefined {
    const row = this.row(taskId);
    return row && this.state(row);
  }

  list(): ScheduleState[] {
    return (this.db.prepare('SELECT * FROM pi_schedules ORDER BY task_id').all() as ScheduleRow[]).map(
      (row) => this.state(row),
    );
  }
  hasUpcoming() {
    return this.db
      .prepare('SELECT task_id FROM pi_schedules WHERE paused=0 AND next_run IS NOT NULL')
      .all()
      .some((row) => this.enabled(String(row.task_id)));
  }

  history(taskId: string): ScheduleHistoryRun[] {
    const rows = this.db
      .prepare('SELECT * FROM pi_schedule_runs WHERE task_id=? ORDER BY started_at DESC,rowid DESC LIMIT ?')
      .all(taskId, MAX_TASK_HISTORY) as RunRow[];
    return rows.map((row) => ({
      ...runFrom(row),
      status: row.status ?? 'running',
      finishedAt: row.finished_at ?? undefined,
    }));
  }

  missHistory(taskId: string): ScheduleMissHistory[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM pi_schedule_misses WHERE task_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT ?',
      )
      .all(taskId, MAX_TASK_HISTORY) as MissRow[];
    return rows.map((row) => ({ ...missFrom(row), resolvedAt: row.resolved_at ?? undefined }));
  }

  next(taskId: string): number | undefined {
    const row = this.row(taskId);
    return row && !row.paused ? (row.next_run ?? undefined) : undefined;
  }

  set(taskId: string, spec: unknown): ScheduleState {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('定时任务标识无效');
    if (!validScheduleSpec(spec)) throw new Error('定时计划参数无效');
    const next = nextOccurrence(spec, this.now());
    if (next === undefined) throw new Error('定时计划必须有未来的触发时间');
    return this.atomic(() => {
      this.db
        .prepare(
          `INSERT INTO pi_schedules(task_id,spec,paused,next_run) VALUES (?,?,0,?)
        ON CONFLICT(task_id) DO UPDATE SET spec=excluded.spec, paused=0, next_run=excluded.next_run`,
        )
        .run(taskId, JSON.stringify(spec), next);
      return this.describe(taskId)!;
    });
  }

  pause(taskId: string): ScheduleState | undefined {
    return this.atomic(() => {
      this.db.prepare('UPDATE pi_schedules SET paused=1, next_run=NULL WHERE task_id=?').run(taskId);
      return this.describe(taskId);
    });
  }

  resume(taskId: string): ScheduleState | undefined {
    return this.atomic(() => {
      const row = this.row(taskId);
      if (!row?.paused) return row && this.state(row);
      const spec = JSON.parse(row.spec) as ScheduleSpec;
      const next = nextOccurrence(spec, this.now());
      this.db
        .prepare('UPDATE pi_schedules SET paused=0, next_run=? WHERE task_id=?')
        .run(next ?? null, taskId);
      return this.describe(taskId);
    });
  }

  remove(taskId: string): boolean {
    return this.atomic(() => {
      const removed = this.db.prepare('DELETE FROM pi_schedules WHERE task_id=?').run(taskId).changes > 0;
      this.db.prepare('DELETE FROM pi_schedule_misses WHERE task_id=?').run(taskId);
      // Retain a claim until its current execution ends; re-adding a schedule cannot overlap it.
      this.db.prepare('DELETE FROM pi_schedule_runs WHERE task_id=? AND status IS NOT NULL').run(taskId);
      return removed;
    });
  }

  purge(taskId: string): void {
    this.atomic(() => {
      this.db.prepare('DELETE FROM pi_schedules WHERE task_id=?').run(taskId);
      this.db.prepare('DELETE FROM pi_schedule_misses WHERE task_id=?').run(taskId);
      this.db.prepare('DELETE FROM pi_schedule_runs WHERE task_id=?').run(taskId);
    });
  }

  clear(): void {
    this.atomic(() =>
      this.db.exec('DELETE FROM pi_schedules; DELETE FROM pi_schedule_misses; DELETE FROM pi_schedule_runs;'),
    );
  }

  private claim(
    taskId: string,
    scheduledAt: number,
    startedAt: number,
    kind: ScheduleRun['kind'],
  ): ScheduleRun {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO pi_schedule_runs(id,task_id,scheduled_at,started_at,kind) VALUES (?,?,?,?,?)')
      .run(id, taskId, scheduledAt, startedAt, kind);
    return { id, taskId, scheduledAt, startedAt, kind };
  }

  private recordMiss(
    taskId: string,
    first: number,
    last: number,
    count: number,
    reason: ScheduleMissReason,
    now: number,
  ): ScheduleMiss {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO pi_schedule_misses(id,task_id,scheduled_at,last_scheduled_at,count,reason,recorded_at)
      VALUES (?,?,?,?,?,?,?)`,
      )
      .run(id, taskId, first, last, count, reason, now);
    return { id, taskId, scheduledAt: first, lastScheduledAt: last, count, reason, recordedAt: now };
  }

  /** Skip expired slots after a scope is enabled, preserving its cadence and manual pause flags. */
  skipElapsed(matches: (taskId: string) => boolean) {
    const now = this.now();
    this.atomic(() => {
      const due = this.db
        .prepare('SELECT * FROM pi_schedules WHERE paused=0 AND next_run<=?')
        .all(now) as ScheduleRow[];
      const advance = this.db.prepare('UPDATE pi_schedules SET next_run=? WHERE task_id=?');
      for (const row of due) {
        if (!matches(row.task_id)) continue;
        const { next } = elapsedOccurrences(JSON.parse(row.spec), row.next_run!, now);
        advance.run(next ?? null, row.task_id);
      }
    });
  }

  tick(options: ScheduleTickOptions = {}): ScheduleTickResult {
    const now = this.now();
    const result = this.atomic(() => {
      const runs: ScheduleRun[] = [];
      const missed: ScheduleMiss[] = [];
      if (options.recovery === 'startup') {
        for (const id of this.previousClaims) {
          const row = this.db
            .prepare('SELECT * FROM pi_schedule_runs WHERE id=? AND status IS NULL')
            .get(id) as RunRow | undefined;
          if (row) {
            const miss = this.settle(row, 'interrupted', now);
            if (miss) missed.push(miss);
          }
        }
      }
      const due = this.db
        .prepare('SELECT * FROM pi_schedules WHERE paused=0 AND next_run<=? ORDER BY next_run,task_id')
        .all(now) as ScheduleRow[];
      for (const row of due) {
        const spec = JSON.parse(row.spec) as ScheduleSpec;
        const first = row.next_run!;
        const { last, count, next } = elapsedOccurrences(spec, first, now);
        const enabled = this.enabled(row.task_id);
        const busy = enabled && (!!this.current(row.task_id) || !!options.busy?.(row.task_id));
        const reason =
          options.recovery ?? (busy ? 'busy' : now - first > TIMER_GRACE_MS ? 'late' : undefined);
        this.db.prepare('UPDATE pi_schedules SET next_run=? WHERE task_id=?').run(next ?? null, row.task_id);
        // A disabled scope skips its occurrences without creating claims or missed-work alerts.
        if (!enabled) continue;
        if (reason) missed.push(this.recordMiss(row.task_id, first, last, count, reason, now));
        else runs.push(this.claim(row.task_id, first, now, 'scheduled'));
      }
      return { runs, missed };
    });
    return result;
  }

  // Extra runs share the single-flight claim but neither advance the clock nor pay off a missed slot.
  triggered(taskId: string, source: 'folder' | 'feishu' | 'wechat', observedAt: number): ScheduleRun | undefined {
    return this.atomic(() => {
      const row = this.row(taskId);
      const now = this.now();
      if (
        !row || row.paused || row.next_run === null || row.next_run <= now ||
        taskId.startsWith('chat:') || !this.enabled(taskId) || this.current(taskId) ||
        !Number.isSafeInteger(observedAt) || observedAt > now ||
        (source !== 'folder' && source !== 'feishu' && source !== 'wechat') || JSON.parse(row.spec).kind === 'once'
      ) return undefined;
      return this.claim(taskId, observedAt, now, source);
    });
  }

  manual(taskId: string, busy = false): ScheduleRun | undefined {
    return this.atomic(() => {
      if (!this.enabled(taskId) || !this.row(taskId) || busy || this.current(taskId)) return undefined;
      const now = this.now();
      const latest = this.db
        .prepare(
          'SELECT MAX(last_scheduled_at) AS at FROM pi_schedule_misses WHERE task_id=? AND resolved_at IS NULL',
        )
        .get(taskId);
      const run = this.claim(taskId, typeof latest?.at === 'number' ? latest.at : now, now, 'manual');
      this.db
        .prepare('UPDATE pi_schedule_misses SET covered_by=? WHERE task_id=? AND resolved_at IS NULL')
        .run(run.id, taskId);
      return run;
    });
  }

  latestMiss(taskId: string) {
    const row = this.db.prepare(
      `SELECT * FROM pi_schedule_misses WHERE task_id=? AND resolved_at IS NULL
       ORDER BY last_scheduled_at DESC,rowid DESC LIMIT 1`,
    ).get(taskId) as MissRow | undefined;
    return row && missFrom(row);
  }

  catchUp(taskId: string, busy = false, expectedMiss?: string): ScheduleRun | undefined {
    return this.atomic(() => {
      if (!this.enabled(taskId) || !this.row(taskId) || busy || this.current(taskId)) return undefined;
      const latest = this.latestMiss(taskId);
      if (!latest || (expectedMiss !== undefined && expectedMiss !== latest.id)) return undefined;
      const run = this.claim(taskId, latest.lastScheduledAt, this.now(), 'manual');
      this.db.prepare('UPDATE pi_schedule_misses SET covered_by=? WHERE id=?').run(run.id, latest.id);
      return run;
    });
  }

  private settle(row: RunRow, status: ScheduleRunStatus, now: number): ScheduleMiss | undefined {
    if (!this.row(row.task_id)) {
      this.db.prepare('DELETE FROM pi_schedule_runs WHERE id=?').run(row.id);
      return undefined;
    }
    this.db
      .prepare('UPDATE pi_schedule_runs SET status=?, finished_at=? WHERE id=?')
      .run(status, now, row.id);
    if (row.kind === 'manual') {
      this.db
        .prepare('UPDATE pi_schedule_misses SET covered_by=NULL, resolved_at=? WHERE covered_by=?')
        .run(status === 'success' ? now : null, row.id);
    } else if (row.kind === 'scheduled' && status === 'interrupted') {
      return this.recordMiss(row.task_id, row.scheduled_at, row.scheduled_at, 1, 'interrupted', now);
    }
  }

  finish(runId: string, status: ScheduleRunStatus): boolean {
    if (!['success', 'failed', 'interrupted'].includes(status)) throw new Error('定时执行结果无效');
    return this.atomic(() => {
      const row = this.db
        .prepare('SELECT * FROM pi_schedule_runs WHERE id=? AND status IS NULL')
        .get(runId) as RunRow | undefined;
      if (!row) return false;
      this.settle(row, status, this.now());
      return true;
    });
  }
}
