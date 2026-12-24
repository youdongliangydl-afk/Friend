import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CalendarState } from './doro-calendar';

const HOUR = 60 * 60 * 1000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

interface WatchRow {
  hash: string;
  lastAt: number | null;
  day: string;
}

const localDay = (date: Date) =>
  [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');

// Durable baseline per owner. Only a digest, the last suggestion time and the local day are persisted.
export class CalendarWatch {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_doro_watch(
      owner TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      last_at INTEGER,
      day TEXT NOT NULL
    ) STRICT`);
  }

  clear(owner: string): void {
    if (typeof owner !== 'string' || !owner) return;
    this.db.prepare('DELETE FROM pi_doro_watch WHERE owner=?').run(owner);
  }

  observe(owner: string, state: CalendarState, now: number, onChange?: () => void): boolean {
    try {
      if (typeof owner !== 'string' || !owner) return false;
      if (typeof now !== 'number' || !Number.isFinite(now)) return false;
      const date = new Date(now);
      const stamp = date.getTime();
      if (!Number.isFinite(stamp)) return false;
      if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
      if (typeof state.connected !== 'boolean') return false;

      // Disconnecting forgets the baseline so a later reconnect starts clean.
      if (!state.connected) {
        this.db.prepare('DELETE FROM pi_doro_watch WHERE owner=?').run(owner);
        return false;
      }
      // A warning means the source could not be read; keep the previous baseline untouched.
      if (state.warning !== undefined) {
        if (typeof state.warning !== 'string' || state.warning.length > 0) return false;
      }
      if (!Array.isArray(state.events)) return false;

      const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
      const dayEnd = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
      if (!Number.isFinite(dayStart) || !Number.isFinite(dayEnd) || dayEnd <= dayStart) return false;

      const events: [string, number, number, number][] = [];
      for (const event of state.events) {
        if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
        const { title, start, end, allDay } = event;
        if (
          typeof title !== 'string' ||
          typeof start !== 'number' ||
          typeof end !== 'number' ||
          typeof allDay !== 'boolean' ||
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          end < start
        )
          return false;
        // Keep all-day and multi-day events that overlap today; ignore zero-length events outside today.
        if (start < dayEnd && (end > dayStart || (end === start && start >= dayStart)))
          events.push([title, start, end, allDay ? 1 : 0]);
      }
      // Canonical order so a mere reordering of the source never looks like a change.
      events.sort(
        (a, b) => a[1] - b[1] || a[2] - b[2] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) || a[3] - b[3],
      );
      const hash = createHash('sha256').update(JSON.stringify(events)).digest('hex');
      const day = localDay(date);

      const row = this.db.prepare('SELECT hash,last_at,day FROM pi_doro_watch WHERE owner=?').get(owner) as
        | Record<string, unknown>
        | undefined;
      let stored: WatchRow | undefined;
      if (
        row &&
        typeof row.hash === 'string' &&
        /^[0-9a-f]{64}$/.test(row.hash) &&
        typeof row.day === 'string' &&
        DAY.test(row.day) &&
        (row.last_at === null || (typeof row.last_at === 'number' && Number.isFinite(row.last_at)))
      ) {
        stored = { hash: row.hash, lastAt: row.last_at as number | null, day: row.day };
      }

      // First valid sample, a new local day or a reconnect only establishes a baseline.
      if (!stored || stored.day !== day) {
        this.db
          .prepare(
            `INSERT INTO pi_doro_watch(owner,hash,last_at,day) VALUES (?,?,?,?)
          ON CONFLICT(owner) DO UPDATE SET hash=excluded.hash,last_at=excluded.last_at,day=excluded.day`,
          )
          .run(owner, hash, stored ? stored.lastAt : null, day);
        return false;
      }

      // At most one suggestion per hour; changes during the cooldown stay compared to the stored baseline.
      if (stored.lastAt !== null && stamp - stored.lastAt < HOUR) return false;
      if (stored.hash === hash) return false;

      this.db.exec('SAVEPOINT calendar_change');
      try {
        this.db
          .prepare('UPDATE pi_doro_watch SET hash=?,last_at=?,day=? WHERE owner=?')
          .run(hash, stamp, day, owner);
        onChange?.();
        this.db.exec('RELEASE calendar_change');
        return true;
      } catch (err) {
        this.db.exec('ROLLBACK TO calendar_change; RELEASE calendar_change');
        throw err;
      }
    } catch {
      return false;
    }
  }
}
