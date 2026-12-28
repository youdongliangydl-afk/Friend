import { modelRestoring, reviewAdmissionFailure } from './review-interruption';
import { active, type StoredSession } from './catalog';
import type { PiHost } from './host';
import type { RecoveryCoordinator } from './recovery-coordinator';
import type { Action, Session } from './shared';

export function quotaModelGuidance(reason: string) {
  if (reason === modelRestoring) return '原模型正在恢复，请稍后点击继续。';
  if (reason === '请先解锁原模型，再点击继续。' || reviewAdmissionFailure(reason) === 'configuration')
    return '原模型暂不可用，请在模型设置中检查配置或重新测试后继续。';
}

// The desktop owns the clock. Pi owns each continuation and its whole retry loop.
export class QuotaQueue {
  private running?: string;
  constructor(
    private readonly host: PiHost,
    private readonly check: (s: Session) => void,
    private readonly now: () => number = Date.now,
    private readonly recovery?: RecoveryCoordinator,
  ) {}
  private pending() {
    return Array.from(this.host.catalog.sessions.values()).filter((s) => s.quota && !s.archived);
  }
  private binding(s: StoredSession) {
    return this.recovery!.binding(s, [
      s.quota?.state, s.quota?.queuedAt, s.quota?.resetAt, s.quotaScope?.entryId,
      s.quotaScope?.userRequestId, s.quotaScope?.processing,
    ]);
  }
  token(id: string) {
    const s = this.host.catalog.sessions.get(id);
    return s?.quota && this.recovery?.decision(id, s.quota, this.binding(s));
  }
  private verify(s: StoredSession, token?: string) {
    this.check(s);
    if (!s.quota || s.archived) throw Error('额度等待记录已变化，请重新查看。');
    this.recovery?.verify(s.quota, this.binding(s), token);
  }
  private transition(items: StoredSession[], state: 'confirm' | 'waiting') {
    this.host.catalog.transitionQuotas(items, state);
    for (const s of items) this.host.changed(s.id);
  }
  // Freeze the original cohort before exposing any cancel/stop actions.
  prepareStartup(items = this.pending()) {
    if (items.length > 1) this.transition(items.filter((s) => s.quota?.state === 'waiting'), 'confirm');
  }
  disable() {
    // PiHost consumes the durable wait before posting it to a cold worker.
    const buffered = this.running && this.host.catalog.sessions.get(this.running);
    if (buffered) this.recovery?.invalidateDispatch(buffered);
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
    this.recovery?.arm(s);
    this.host.resumeQuota(s.id);
    this.running = s.id;
  }
  handle(a: Extract<Action, { type: 'quota' | 'quotaConfirm' }>) {
    if (a.type === 'quota') {
      const session = this.host.catalog.get(a.id);
      this.verify(session, a.token);
      if (a.op === 'cancel') return this.host.cancelQuota(a.id);
      if (a.op !== 'resume' || !session.quota || session.quota.state === 'confirm')
        throw Error('请确认当前等待记录。');
      if (this.busy()) throw Error('正在继续上一条会话，请稍候。');
      return this.start(session);
    }
    this.recovery?.requireReady();
    if (!Array.isArray(a.ids) || !a.ids.length || !this.host.quotaEnabled ||
        new Set(a.ids).size !== a.ids.length ||
        (this.recovery && (!Array.isArray(a.tokens) || a.tokens.length !== a.ids.length)))
      throw Error('请核对待继续的会话。');
    const pending = Array.from(a.ids, (id, index) => {
      const s = this.host.catalog.get(id);
      this.verify(s, a.tokens?.[index]);
      if (s.quota?.state !== 'confirm') throw Error('待确认的会话已变化。');
      return s;
    });
    this.transition(pending, 'waiting');
  }
  tick(startup = false) {
    if (this.busy()) return;
    const items = this.pending();
    if (!items.length) return;
    if (!this.host.quotaEnabled) return this.disable();
    if (startup && items.length > 1) return this.prepareStartup(items);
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
      next.quota.reason = (error instanceof Error && quotaModelGuidance(error.message)) ||
        '请检查模型、项目和待办后手动继续。';
      this.host.catalog.save(next);
      this.host.changed(next.id);
    }
  }
}
