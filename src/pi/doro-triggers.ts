import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WatchBinding, WatchChange, WatchChoice, WatchSource } from './doro-mac-types';
import type { PiSchedule, ScheduleRun } from './schedule';

const HOUR = 60 * 60_000;
const SOURCES: readonly WatchSource[] = ['folder', 'feishu', 'wechat'];
interface Link {
  task: string;
  stamp: string;
  pending: number | null;
  last_run: number | null;
}
export interface TriggerHost {
  schedules: PiSchedule;
  candidates: (id?: string) => (Omit<WatchChoice, 'stamp'> & { scope: unknown })[];
  busy: (id: string) => boolean;
  launch: (run: ScheduleRun) => void;
}

// Consent belongs to the exact source and the exact task the user previewed. The queue is
// one coalescing slot per source: no event titles, filenames or arbitrary prompts are stored.
export class DoroTriggers {
  constructor(
    private db: DatabaseSync,
    private host: TriggerHost,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_doro_triggers(
      owner TEXT NOT NULL, source TEXT NOT NULL, task TEXT NOT NULL, stamp TEXT NOT NULL,
      pending INTEGER, last_run INTEGER, PRIMARY KEY(owner,source), UNIQUE(owner,task)
    ) STRICT`);
    // Removed calendar source: old links must not hide candidates, display or execute.
    db.prepare(`DELETE FROM pi_doro_triggers WHERE source NOT IN (${SOURCES.map(() => '?').join(',')})`).run(
      ...SOURCES,
    );
  }
  private allowed(source: unknown): source is WatchSource {
    return typeof source === 'string' && (SOURCES as readonly string[]).includes(source);
  }
  private row(owner: string, source: WatchSource) {
    return this.db.prepare('SELECT * FROM pi_doro_triggers WHERE owner=? AND source=?').get(owner, source) as
      | Link
      | undefined;
  }
  private choices(owner: string, source: WatchSource, identity: string, id?: string): WatchChoice[] {
    const linked = new Set(
      this.db
        .prepare(
          `SELECT task FROM pi_doro_triggers
        WHERE owner=? AND source<>? AND source IN (${SOURCES.map(() => '?').join(',')})`,
        )
        .all(owner, source, ...SOURCES)
        .map((row) => row.task),
    );
    return this.host
      .candidates(id)
      .filter((t) => !linked.has(t.taskId))
      .map(({ scope, ...task }) => ({
        ...task,
        stamp: createHash('sha256')
          .update(JSON.stringify([owner, source, identity, scope, task]))
          .digest('hex'),
      }));
  }
  view(owner: string, source: WatchSource, identity: string): WatchBinding {
    if (!this.allowed(source)) {
      this.clear(owner, source);
      return { choices: [] };
    }
    const choices = this.choices(owner, source, identity);
    const row = this.row(owner, source);
    const linked =
      row && choices.some((c) => c.taskId === row.task && c.stamp === row.stamp)
        ? { taskId: row.task, queuedAt: row.pending ?? undefined, lastRun: row.last_run ?? undefined }
        : undefined;
    if (row && !linked) this.clear(owner, source);
    return { choices, linked };
  }
  clear(owner: string, source: WatchSource) {
    this.db.prepare('DELETE FROM pi_doro_triggers WHERE owner=? AND source=?').run(owner, source);
  }
  revoke(task: string) {
    this.db.prepare('DELETE FROM pi_doro_triggers WHERE task=?').run(task);
  }
  discardPending(owner: string) {
    this.db.prepare('UPDATE pi_doro_triggers SET pending=NULL WHERE owner=?').run(owner);
  }
  bind(owner: string, link: WatchChange, identity?: string) {
    if (!link || !this.allowed(link.source)) throw Error('请选择有效的变化来源。');
    if (link.taskId === null) return this.clear(owner, link.source);
    if (
      !identity ||
      typeof link.taskId !== 'string' ||
      !link.taskId ||
      !this.choices(owner, link.source, identity, link.taskId).some(
        (c) => c.taskId === link.taskId && c.stamp === link.stamp,
      )
    )
      throw Error('来源或周期任务已变化，请刷新设置后重新确认。');
    const existing = this.row(owner, link.source);
    if (existing?.stamp === link.stamp) return;
    this.db
      .prepare(
        `INSERT INTO pi_doro_triggers(owner,source,task,stamp) VALUES(?,?,?,?)
      ON CONFLICT(owner,source) DO UPDATE SET task=excluded.task,stamp=excluded.stamp,pending=NULL`,
      )
      .run(owner, link.source, link.taskId, link.stamp);
  }
  // Called inside the source's baseline transaction so a restart cannot consume a change
  // without recording its pending work. Repeated observations collapse into one run.
  observe(owner: string, source: WatchSource, at: number) {
    if (!this.allowed(source)) return;
    this.db
      .prepare('UPDATE pi_doro_triggers SET pending=COALESCE(pending,?) WHERE owner=? AND source=?')
      .run(at, owner, source);
  }
  // Only called after a fresh successful read. Claim and dequeue in the same transaction;
  // once claimed, a crash is an interrupted run, never permission to replay side effects.
  drain(owner: string, source: WatchSource, identity: string, now: number) {
    if (!this.allowed(source)) {
      this.clear(owner, source);
      return;
    }
    const pending = this.row(owner, source);
    if (!pending) return;
    const choice = this.choices(owner, source, identity, pending.task)[0];
    if (choice?.stamp !== pending.stamp) return this.clear(owner, source);
    if (
      pending.pending === null ||
      (pending.last_run !== null && now - pending.last_run < HOUR) ||
      this.host.busy(pending.task)
    )
      return;
    let run: ScheduleRun | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.row(owner, source);
      if (
        row &&
        row.stamp === pending.stamp &&
        row.pending === pending.pending &&
        row.last_run === pending.last_run
      ) {
        run = this.host.schedules.triggered(row.task, source, pending.pending);
        if (run)
          this.db
            .prepare('UPDATE pi_doro_triggers SET pending=NULL,last_run=? WHERE owner=? AND source=?')
            .run(run.startedAt, owner, source);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (run) this.host.launch(run);
  }
}
