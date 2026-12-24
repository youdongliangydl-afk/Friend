import { Worker } from 'node:worker_threads';
import { basename, extname, join } from 'node:path';
import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export interface CalendarState {
  connected: boolean;
  fileName?: string;
  checkedAt?: number;
  warning?: string;
  events: { title: string; start: number; end: number; allDay: boolean }[];
}
export type CalendarAction = { ownerId: string; action: 'read' | 'choose' | 'disconnect' };

async function inspectCalendar(file: string, now: number) {
  if (extname(file).toLowerCase() !== '.ics' || (await realpath(file)) !== file) throw Error();
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let source: string;
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.size < 1 || before.size > 2 * 1024 * 1024) throw Error();
    const buffer = Buffer.alloc(before.size);
    const read = await fd.read(buffer, 0, buffer.length, 0);
    const after = await fd.stat();
    if (read.bytesRead !== buffer.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw Error();
    source = buffer.toString('utf8').replace(/^\uFEFF/, '');
  } finally {
    await fd.close();
  }
  const worker = new Worker(
    typeof __filename === 'string' && __filename.endsWith('.cjs')
      ? join(__dirname, 'doro-calendar-worker.mjs')
      : new URL('./doro-calendar-worker.ts', import.meta.url),
    { workerData: { source, now }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 } },
  );
  try {
    const parsed = await new Promise<Pick<CalendarState, 'events' | 'warning'>>((ok, fail) => {
      const timeout = setTimeout(() => fail(Error()), 4000);
      worker.once('exit', () => {
        clearTimeout(timeout);
        fail(Error());
      });
      worker.once('error', fail);
      worker.once('message', (value) => (value ? ok(value) : fail(Error())));
    });
    return { connected: true, checkedAt: now, fileName: basename(file), ...parsed };
  } finally {
    await worker.terminate();
  }
}

// The manager can read a selected source. Only the desktop file picker can create a grant.
export class DoroCalendar {
  private revision = 0;
  private pending?: { key: string; result: Promise<CalendarState> };
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS pi_doro_calendar(owner TEXT PRIMARY KEY,file TEXT NOT NULL) STRICT');
  }
  grant(owner: string) {
    const row = this.db.prepare('SELECT rowid,file FROM pi_doro_calendar WHERE owner=?').get(owner);
    return row && JSON.stringify([row.rowid, row.file]);
  }
  connected(owner: string) {
    return !!this.db.prepare('SELECT 1 FROM pi_doro_calendar WHERE owner=?').get(owner);
  }
  clear(owner: string) {
    this.revision++;
    this.pending = undefined;
    this.db.prepare('DELETE FROM pi_doro_calendar WHERE owner=?').run(owner);
  }
  async choose(owner: string, file: string, now: number, current: () => boolean) {
    const token = ++this.revision;
    this.pending = undefined;
    const result = await inspectCalendar(file, now).catch(() => {
      throw Error('无法读取日历，请选择有效的 .ics 文件（不超过 2 MB）。');
    });
    if (token !== this.revision || !current()) throw Error('助理设置已更改，请重新选择。');
    this.revision++;
    this.db.prepare('INSERT OR REPLACE INTO pi_doro_calendar(owner,file) VALUES (?,?)').run(owner, file);
    return result;
  }
  async read(owner: string, now: number): Promise<CalendarState> {
    const token = this.revision;
    const file = this.db.prepare('SELECT file FROM pi_doro_calendar WHERE owner=?').get(owner)?.file;
    if (typeof file !== 'string') return { connected: false, events: [] };
    const key = JSON.stringify([owner, token, file]);
    if (this.pending?.key === key) return this.pending.result;
    const result = inspectCalendar(file, now)
      .catch(() => ({
        connected: true,
        fileName: basename(file),
        events: [],
        warning: '日历不可用，请检查文件或重新连接。',
      }))
      .then((v) => (token === this.revision ? v : { connected: false, events: [] }))
      .finally(() => {
        if (this.pending?.key === key) this.pending = undefined;
      });
    this.pending = { key, result };
    return result;
  }
}
