import { active, type StoredSession } from './catalog';
import type { PiHost } from './host';
import type { Action, Session } from './shared';

// The desktop owns the clock. Pi owns each continuation and its whole retry loop.
export class QuotaQueue {
  private running?: string;
  constructor(
    private readonly host: PiHost,
    private readonly check: (s: Session) => void,
    private readonly now: () => number = Date.now,
  ) {}
  private pending() {
    return Array.from(this.host.catalog.sessions.values()).filter((s) => s.quota && !s.archived);
  }
  private save(s: StoredSession) {
    this.host.catalog.save(s);
    this.host.changed(s.id);
  }
  disable() {
    for (const s of this.pending()) this.host.cancelQuota(s.id, '已关闭额度重置后自动继续。');
  }
  private busy() {
    const s = this.running && this.host.catalog.sessions.get(this.running);
    if (s && active(s)) return true;
    this.running = undefined;
    return false;
  }
  private start(s: StoredSession) {
    this.check(s);
    this.host.resumeQuota(s.id);
    this.running = s.id;
  }
  handle(a: Extract<Action, { type: 'quota' | 'quotaConfirm' }>) {
    if (a.type === 'quota') {
      const session = this.host.catalog.get(a.id);
      this.check(session);
      if (a.op === 'cancel') return this.host.cancelQuota(a.id);
      if (a.op !== 'resume' || !session.quota || session.quota.state === 'confirm')
        throw Error('请确认当前等待记录。');
      if (this.busy()) throw Error('正在继续上一条会话，请稍候。');
      return this.start(session);
    }
    if (!Array.isArray(a.ids) || !a.ids.length || !this.host.quotaEnabled)
      throw Error('请核对待继续的会话。');
    const pending = [...new Set(a.ids)].map((id) => {
      const s = this.host.catalog.get(id);
      this.check(s);
      if (s.quota?.state !== 'confirm' || s.archived) throw Error('待确认的会话已变化。');
      return s;
    });
    for (const s of pending) {
      s.quota!.state = 'waiting';
      this.save(s);
    }
  }
  tick(startup = false) {
    if (this.busy()) return;
    const items = this.pending();
    if (!items.length) return;
    if (!this.host.quotaEnabled) return this.disable();
    if (startup && items.length > 1) {
      for (const s of items) {
        if (s.quota!.state !== 'waiting') continue;
        s.quota!.state = 'confirm';
        this.save(s);
      }
      return;
    }
    const now = this.now();
    const next = items
      .filter((s) => s.quota!.state === 'waiting' && s.quota!.resetAt <= now)
      .sort((a, b) => a.quota!.queuedAt - b.quota!.queuedAt)[0];
    if (!next) return;
    try {
      this.start(next);
    } catch (error) {
      if (!next.quota) return;
      next.quota.state = 'blocked';
      next.quota.reason =
        error instanceof Error && error.message.includes('解锁')
          ? '请先解锁原模型，再点击继续。'
          : '请检查模型、项目和待办后手动继续。';
      this.save(next);
    }
  }
}
