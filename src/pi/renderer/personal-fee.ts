import type { Session } from '../shared';
import { recipientAccount, recipientService, type RecipientSettings } from './personal-recipient';

export function personalFeeNotice(s: Session, settings: RecipientSettings, now = Date.now()) {
  const accounts = settings.modelAccounts;
  if (s.kind !== 'assistant' || s.archived || !s.profileId || s.quota || !accounts ||
      accounts.loading || accounts.locked || !['failed', 'idle'].includes(s.status)) return;
  const profile = settings.profiles.find(p => p.id === s.profileId && p.model === s.model && p.accountId);
  if (!profile || profile.unlocking) return;
  const account = accounts.services.find(a => a.accountId === profile.accountId &&
    a.profiles.some(p => p.id === profile.id && p.model === s.model && !p.denied));
  if (!account || !['active', 'limited'].includes(account.state)) return;
  const chat = account.method === 'chatgpt' && s.status === 'failed' && (s.personalQuotaUntil ?? 0) > now;
  // Only the official plan catalogue produces these explicit period names.
  // The generic 429 message also lives in exhausted but is ambiguous.
  const reason = account.method === 'mmx' && profile.locked && account.plan?.exhausted[s.model];
  if (!chat && (!reason || !/^(?:(?:5 小时|当前时段)(?:及本周)?|本周)额度已用尽$/u.test(reason))) return;
  const options = accounts.services.filter(a => a.method === 'key' && a.state === 'active' &&
    a.profiles.some(p => !p.denied && settings.profiles.some(config =>
      config.id === p.id && config.model === p.model && config.accountId === a.accountId &&
      !config.locked && !config.unlocking)));
  return {
    provider: recipientService(account), reason: reason || '当前套餐额度已用尽',
    options: options.map(a => ({ service: recipientService(a), label: recipientAccount(a) })),
  };
}
