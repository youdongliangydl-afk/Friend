import type { UsageEvent } from './provider-usage';
import type { Session } from './shared';
import { freshBalance } from './subscription';

type Limit = { request: string; profile: string; until: number };

// A generic 429 can mean a temporary rate limit. Only a current, zero
// subscription window on that very response justifies a payment decision.
export class PersonalQuota {
  private readonly limits = new WeakMap<Session, Limit>();

  record(s: Session, request: string | undefined, event: UsageEvent, now = Date.now()) {
    if (s.kind !== 'assistant' || event.source !== 'agent' || !request || event.requestId !== request) return;
    this.limits.delete(s);
    if (!s.profileId || event.phase !== 'finish' || event.httpStatus !== 429) return;
    const balance = freshBalance(event.balance, now);
    if (!balance || !Number.isSafeInteger(balance.sampledAt) || balance.sampledAt < event.startedAt) return;
    const until = Math.max(...[balance.five, balance.week].map(window =>
      window?.remaining === 0 ? Math.min(window.resetAt ?? Infinity, balance.sampledAt + 300_000) : 0));
    if (until > now) this.limits.set(s, { request, profile: s.profileId, until });
  }

  current(s: Session, request: string | undefined, now = Date.now()) {
    const limit = this.limits.get(s);
    if (limit && limit.request === request && limit.profile === s.profileId &&
        !s.archived && s.status === 'failed' && limit.until > now) return limit.until;
  }
}
