import type { AccountInfo } from '../account-contract';
import type { ProfileOption } from '../companion-contract';
import type { Settings } from '../shared';

export type RecipientSettings = Pick<Settings, 'profiles' | 'modelAccounts'>;

// Only the direct connection is the recipient. A model alias or company
// inferred from a model's name can point at a different provider.
export function recipientService(account: AccountInfo) {
  const host = URL.parse(account.baseUrl)?.host;
  return account.provider === 'custom' || account.company.startsWith('custom:')
    ? host || '自定义服务' : account.label || host || '未命名服务';
}

export function recipientAccount(account: AccountInfo) {
  if (account.method === 'mmx') return [account.region, '订阅账号'].filter(Boolean).join(' · ');
  if (account.method === 'chatgpt') return account.identity || '订阅账号';
  return '按量付费账号' + (account.identity.match(/•{4}[^\s]{0,4}$/u)?.[0] ?? '');
}

export function materialRecipient(option?: ProfileOption, settings?: RecipientSettings): string | undefined {
  if (!option) return;
  if (!settings) return option.label;
  const profile = settings.profiles.find(p => p.id === option.id);
  if (!profile || profile.locked || profile.unlocking) return;
  if (!profile.accountId) return option.label;
  const accounts = settings.modelAccounts;
  if (!accounts || accounts.loading || accounts.locked) return;
  const account = accounts.services.find(a => a.accountId === profile.accountId &&
    a.profiles.some(p => p.id === profile.id && p.model === profile.model && !p.denied));
  if (!account || !['active', 'limited', 'offline'].includes(account.state)) return;
  return [recipientService(account), recipientAccount(account), profile.model].join(' · ');
}
