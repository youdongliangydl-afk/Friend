import type { ChatIncrease } from './doro-chat-signals';
import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { sessionMode } from './session-thinking';
import type { PiHost } from './host';
import type { DoroCalendar } from './doro-calendar';
import { doroDay } from './doro-day';
import type { Task } from './shared';

export interface BriefView {
  enabled: boolean;
  time: string;
  status: 'idle' | 'running' | 'ready' | 'failed';
  date?: string;
  text?: string;
  at?: number;
  tasks: { id: string; title: string }[];
}
export type BriefAction = { ownerId: string } & (
  | { action: 'save'; enabled: boolean; time: string }
  | { action: 'run' }
);
const localDate = (at: number) => {
  const d = new Date(at);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};
const minute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

// A durable claim prevents duplicate inference after suspend, renderer reload, crash or a repeated local hour.
export class BriefStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_doro_brief(
      owner TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,time TEXT NOT NULL DEFAULT '08:30',
      day TEXT,status TEXT NOT NULL DEFAULT 'idle',at INTEGER,text TEXT,tasks TEXT NOT NULL DEFAULT '[]') STRICT;
      UPDATE pi_doro_brief SET status='failed' WHERE status='running';`);
  }
  view(owner: string): BriefView {
    const row = this.db.prepare('SELECT * FROM pi_doro_brief WHERE owner=?').get(owner);
    if (!row) return { enabled: false, time: '08:30', status: 'idle', tasks: [] };
    return {
      enabled: !!row.enabled,
      time: String(row.time),
      status: row.status as BriefView['status'],
      date: row.day ? String(row.day) : undefined,
      at: row.at ? Number(row.at) : undefined,
      text: row.text ? String(row.text) : undefined,
      tasks: JSON.parse(String(row.tasks)),
    };
  }
  save(owner: string, time: string, enabled: boolean) {
    if (typeof enabled !== 'boolean' || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw Error('请选择有效的简报时间。');
    this.db
      .prepare(
        `INSERT INTO pi_doro_brief(owner,enabled,time) VALUES (?,?,?)
      ON CONFLICT(owner) DO UPDATE SET enabled=excluded.enabled,time=excluded.time`,
      )
      .run(owner, +enabled, time);
  }
  claim(owner: string, now: number, manual = false, watch = false) {
    const existing = this.view(owner);
    const day = localDate(now);
    const date = new Date(now);
    if (existing.status === 'running') return false;
    if (
      !manual &&
      (!existing.enabled ||
        existing.date === day ||
        date.getHours() * 60 + date.getMinutes() < minute(existing.time))
    )
      return false;
    this.db
      .prepare(
        `INSERT INTO pi_doro_brief(owner,day,status,at) VALUES (?,?,'running',?)
      ON CONFLICT(owner) DO UPDATE SET day=excluded.day,at=excluded.at,status='running',text=NULL,tasks='[]'`,
      )
      .run(owner, watch ? (existing.date ?? null) : day, now);
    return true;
  }
  finish(owner: string, claim: number, at: number, text?: string, tasks: BriefView['tasks'] = []) {
    this.db
      .prepare(
        "UPDATE pi_doro_brief SET status=?,at=?,text=?,tasks=? WHERE owner=? AND at=? AND status='running'",
      )
      .run(text ? 'ready' : 'failed', at, text ?? null, JSON.stringify(tasks), owner, claim);
  }
  clear(owner: string) {
    this.db.prepare('DELETE FROM pi_doro_brief WHERE owner=?').run(owner);
  }
}

export class DoroBriefService {
  inboxDue?: (owner:string)=>unknown;
  readonly store: BriefStore;
  private current?: { owner: string; start: number; worker?: Worker; watch?: boolean };
  get running() {
    return !!this.current;
  }
  cancelWatch() {
    if (this.current?.watch) this.cancel();
  }
  constructor(
    private host: PiHost,
    private calendar: DoroCalendar,
    private list: () => Task[],
    private allowed: (owner: string) => boolean,
    private now: () => number,
  ) {
    this.store = new BriefStore(host.catalog.db);
  }
  cancel() {
    const job = this.current;
    if (!job) return;
    this.current = undefined;
    void job.worker?.terminate();
    this.store.finish(job.owner, job.start, this.now());
  }
  change(a: BriefAction) {
    if (!a || !a.ownerId || !this.allowed(a.ownerId)) throw Error('请重新打开 Doro助理。');
    if (a.action === 'save') {
      this.store.save(a.ownerId, a.time, a.enabled);
      if (!a.enabled) this.cancel();
      this.host.notify();
    } else if (a.action === 'run') this.start(a.ownerId, true);
    else throw Error('未知的简报操作。');
  }
  start(owner: string, manual = false, watch = false, arrival?: { count: number; types: string[] }, signals?: ChatIncrease[]) {
    if (this.current || !this.allowed(owner)) return;
    const start = this.now();
    if (!this.store.claim(owner, start, manual, watch)) return;
    const job = { owner, start, watch, arrival, signals };
    this.current = job;
    this.host.notify();
    void this.generate(job)
      .catch(() => {
        if (this.current === job) this.store.finish(owner, start, this.now());
      })
      .finally(() => {
        if (this.current === job) {
          this.current = undefined;
          this.host.notify();
        }
      });
  }
  private async generate(job: {
    owner: string;
    start: number;
    worker?: Worker;
    arrival?: { count: number; types: string[] };
    signals?: ChatIncrease[];
    watch?: boolean;
  }) {
    const { owner, start } = job;
    const calendar = await this.calendar.read(owner, start);
    if (this.current !== job || !this.allowed(owner)) throw Error();
    const session = this.host.catalog.get(owner);
    const binding = session.profileId;
    const profile = this.host.config
      .get()
      .profiles.find((p) => (session.profileId ? p.id === session.profileId : p.active));
    if (
      !profile ||
      profile.locked ||
      profile.unlocking ||
      session.archived ||
      (session.model && session.model !== profile.model)
    )
      throw Error();
    const config = sessionMode(this.host.config.model(profile.id), session.thinkingChoice);
    if (config.model !== profile.model) throw Error();
    const day = doroDay(this.list(), start);
    const items = day.rows.slice(0, 32);
    const end = new Date(start);
    end.setHours(24, 0, 0, 0);
    const events = calendar.events.filter((e) => e.start < +end);
    const input = JSON.stringify({
      date: localDate(start),
      now: new Date(start).toLocaleString('zh-CN'),
      counts: day.counts,
      ...(job.arrival && { folderChanges: job.arrival }),
      ...(job.signals?.length && { badgeIncreases: job.signals.map(s => ({
        app: s.source === 'feishu' ? '飞书' : '微信', at: new Date(s.observedAt).toLocaleString('zh-CN'),
      })) }),
      ...(!job.watch && { messageFollowUps: this.inboxDue?.(owner) }),
      ...(!job.watch && { possibleFollowUps: this.host.textMemory?.followUps(owner,
        session.delegationRoot ?? session.workspace,start) }),
      items: items.map(({ id: _id, ...v }) => v),
      calendar: {
        connected: calendar.connected,
        warning: calendar.warning,
        count: events.length,
        events: events.slice(0, 32).map((e) => ({
          title: e.title,
          from: new Date(e.start).toLocaleString('zh-CN'),
          until: new Date(e.end).toLocaleString('zh-CN'),
          allDay: e.allDay,
        })),
      },
    });
    if (config.apiKey && input.includes(config.apiKey)) throw Error();
    const worker = (job.worker = new Worker(this.host.workerPath, {
      workerData: { doroBrief: true, input, config },
    }));
    let answer: string;
    try {
      answer = await new Promise<string>((ok, fail) => {
        const timer = setTimeout(() => fail(Error()), 90000);
        worker.once('exit', () => {
          clearTimeout(timer);
          fail(Error());
        });
        worker.once('message', (m) => (typeof m?.text === 'string' && m.text ? ok(m.text) : fail(Error())));
        worker.once('error', fail);
      });
    } finally {
      await worker.terminate();
    }
    if (this.current !== job || !this.allowed(owner) || this.host.catalog.get(owner).profileId !== binding)
      throw Error();
    this.store.finish(
      owner,
      start,
      this.now(),
      answer,
      items.slice(0, 6).map(({ id, title }) => ({ id, title })),
    );
  }
}
