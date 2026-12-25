import type { ChatIncrease } from './doro-chat-signals';
import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { sessionMode } from './session-thinking';
import type { PiHost } from './host';
import { doroDay } from './doro-day';
import type { Task } from './shared';

export interface BriefView {
  status: 'idle' | 'running' | 'ready' | 'failed';
  date?: string;
  text?: string;
  at?: number;
  tasks: { id: string; title: string }[];
}
const localDate = (at: number) => {
  const d = new Date(at);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
};
// Only explicit event subscriptions can initiate an activity summary.
export class BriefStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_activity_summary(
      owner TEXT PRIMARY KEY, status TEXT NOT NULL, at INTEGER NOT NULL, text TEXT,
      tasks TEXT NOT NULL DEFAULT '[]') STRICT;
      UPDATE pi_activity_summary SET status='failed' WHERE status='running';`);
  }
  view(owner: string): BriefView {
    const row = this.db.prepare('SELECT * FROM pi_activity_summary WHERE owner=?').get(owner);
    if (!row) return { status: 'idle', tasks: [] };
    return {
      status: row.status as BriefView['status'],
      date: localDate(Number(row.at)),
      at: Number(row.at),
      text: row.text ? String(row.text) : undefined,
      tasks: JSON.parse(String(row.tasks)),
    };
  }
  start(owner: string, now: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO pi_activity_summary(owner,status,at) VALUES (?,'running',?)")
      .run(owner, now);
  }
  finish(owner: string, claim: number, at: number, text?: string, tasks: BriefView['tasks'] = []) {
    this.db
      .prepare(
        "UPDATE pi_activity_summary SET status=?,at=?,text=?,tasks=? WHERE owner=? AND at=? AND status='running'",
      )
      .run(text ? 'ready' : 'failed', at, text ?? null, JSON.stringify(tasks), owner, claim);
  }
  clear(owner: string) {
    this.db.prepare('DELETE FROM pi_activity_summary WHERE owner=?').run(owner);
  }
}

export class DoroBriefService {
  readonly store: BriefStore;
  private current?: { owner: string; start: number; worker?: Worker };
  get running() {
    return !!this.current;
  }
  constructor(
    private host: PiHost,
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
  start(owner: string, arrival?: { count: number; types: string[] }, signals?: ChatIncrease[]) {
    if (this.current || !this.allowed(owner) || (!arrival && !signals?.length)) return;
    const start = this.now();
    this.store.start(owner, start);
    const job = { owner, start, arrival, signals };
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
  }) {
    const { owner, start } = job;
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
    const input = JSON.stringify({
      date: localDate(start),
      now: new Date(start).toLocaleString('zh-CN'),
      counts: day.counts,
      ...(job.arrival && { folderChanges: job.arrival }),
      ...(job.signals?.length && {
        badgeIncreases: job.signals.map((s) => ({
          app: s.source === 'feishu' ? '飞书' : '微信',
          at: new Date(s.observedAt).toLocaleString('zh-CN'),
        })),
      }),
      items: items.map(({ id: _id, ...v }) => v),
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
