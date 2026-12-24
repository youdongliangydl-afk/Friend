import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatSignal, ChatSource } from './doro-mac-types';

export const chatSources = ['feishu', 'wechat'] as const;
export type ChatIncrease = { source: ChatSource; observedAt: number };
interface Row {
  grant_id: string;
  increased: number | null;
  pending: number | null;
  last_brief: number | null;
}

// Counts are session-local. After a restart, unreadable label or long sleep, the first
// sample establishes a baseline. A missing app or disabled badge is not a zero reading.
export class ChatSignals {
  private readonly samples = new Map<ChatSource, { grant: string; at: number; count?: number }>();
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_chat_signals (
      owner TEXT NOT NULL, source TEXT NOT NULL, grant_id TEXT NOT NULL,
      increased INTEGER, pending INTEGER, last_brief INTEGER, PRIMARY KEY(owner,source)
    ) STRICT`);
  }
  private row(owner: string, source: ChatSource) {
    return this.db.prepare('SELECT * FROM pi_chat_signals WHERE owner=? AND source=?')
      .get(owner, source) as Row | undefined;
  }
  grant(owner: string, source: ChatSource) { return this.row(owner, source)?.grant_id; }
  configure(owner: string, source: ChatSource, enabled: boolean) {
    if (enabled) {
      this.db.prepare('INSERT OR IGNORE INTO pi_chat_signals(owner,source,grant_id) VALUES(?,?,?)')
        .run(owner, source, randomUUID());
    } else {
      this.db.prepare('DELETE FROM pi_chat_signals WHERE owner=? AND source=?').run(owner,source);
      this.samples.delete(source);
    }
  }
  pause(owner: string) {
    this.samples.clear();
    this.db.prepare('UPDATE pi_chat_signals SET pending=NULL WHERE owner=?').run(owner);
  }
  view(owner: string, source: ChatSource): ChatSignal {
    const row = this.row(owner, source);
    if (!row) return { enabled:false, state:'off' };
    const sample = this.samples.get(source);
    const current = sample?.grant === row.grant_id ? sample : undefined;
    return {
      enabled:true, state: !current ? 'waiting' : current.count === undefined ? 'unavailable' : 'sampled',
      observedAt: current?.at, lastIncrease:row.increased ?? undefined,
    };
  }
  observe(owner: string, source: ChatSource, value: unknown, at: number, changed: () => void) {
    const grant = this.grant(owner,source);
    if (!grant) return false;
    const previous = this.samples.get(source);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 999999) {
      this.samples.set(source, {grant,at});
      return false;
    }
    if (previous?.grant === grant && previous.count !== undefined &&
        at > previous.at && at - previous.at <= 180_000 && value > previous.count) {
      this.db.exec('SAVEPOINT badge_increase');
      try {
        this.db.prepare('UPDATE pi_chat_signals SET increased=?, pending=? WHERE grant_id=?')
          .run(at,at,grant);
        changed();
        this.db.exec('RELEASE badge_increase');
      } catch (error) {
        this.db.exec('ROLLBACK TO badge_increase; RELEASE badge_increase');
        throw error;
      }
    }
    this.samples.set(source,{grant,at,count:value});
    return true;
  }
  claim(owner: string, sources: ChatSource[], now: number): ChatIncrease[] {
    const items: ChatIncrease[] = [];
    for (const source of sources) {
      const row = this.row(owner, source);
      if (!row || row.pending === null ||
          (row.last_brief !== null && now - row.last_brief < 3_600_000)) continue;
      this.db.prepare('UPDATE pi_chat_signals SET pending=NULL, last_brief=? WHERE grant_id=?')
        .run(now,row.grant_id);
      items.push({source, observedAt:row.pending});
    }
    return items;
  }
}
