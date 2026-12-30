import { serviceCompany, services } from '../model-services';
import { thinkingChoices } from '../session-thinking';
import type { Profile } from '../shared';
import {
  displayName,
  modelGroupKey,
  modelMenuVisible,
  modelProvider,
  providerLabel,
} from './profile-labels';

export const flags: Record<string, string> = { enabled: '开启', disabled: '关闭', provider: '服务商默认' };
export function usesLevels(p: Profile) {
  return p.thinkingMode === 'reasoning-effort' || (!p.thinkingMode && !!p.reasoningEffort);
}
export function defaultValue(p: Profile) {
  if (usesLevels(p)) return p.reasoningEffort;
  if (p.thinkingMode === 'enable-thinking' || p.thinkingMode === 'thinking-enabled') return 'enabled';
  if (p.thinkingMode === 'disable-thinking' || p.thinkingMode === 'thinking-disabled' ||
    (!p.thinkingMode && p.disableThinking))
    return 'disabled';
}
export function strength(p: Profile, choice?: string) {
  const value = choice || defaultValue(p);
  return !value ? '' : usesLevels(p) ? levelLabel(p, value) : (flags[value] ?? value);
}
export function levelLabel(profile: Profile, value?: string) {
  if (!value) return 'Default';
  if (!usesLevels(profile)) return flags[value] || value;
  return value[0].toUpperCase() + value.slice(1);
}
export function effortPreview(profile: Profile, choice?: string, trial?: number) {
  const levels = thinkingChoices(profile);
  const effective = choice || defaultValue(profile);
  const stale = !!choice && !levels.includes(choice);
  const index = levels.indexOf(effective ?? '');
  const preview = trial !== undefined ? levels[trial] : levels[index];
  const value = trial !== undefined && preview ? trial : Math.max(0, index);
  const title = stale ? '档位已失效' : preview ? levelLabel(profile, preview) : '服务商默认';
  return { levels, effective, stale, index, value, title };
}

export function pickerHost(profile: Profile) {
  return URL.parse(profile.baseUrl)?.host ?? '';
}

export function pickerServiceLabel(profile: Profile) {
  const label = providerLabel(profile);
  if (/^ark(?: connector)?$/i.test(label) || label === '火山方舟') return 'Ark';
  if (label.includes('://')) return URL.parse(label)?.host ?? pickerHost(profile);
  if (label !== modelProvider(profile)) return label;
  const company = serviceCompany(profile.provider, profile.baseUrl);
  if (company === 'ark') return 'Ark';
  return services.find(service => service.id === company)?.name ?? pickerHost(profile);
}

export function modelNameWithService(name: string, service: string) {
  const foldedName = name.toLowerCase();
  const foldedService = service.toLowerCase();
  return service && foldedName !== foldedService && !foldedName.startsWith(foldedService + '-')
    ? name + ' · ' + service : name;
}

export function modelRowName(profile: Profile, aliases: Record<string, string>) {
  return modelNameWithService(displayName(profile, aliases), pickerServiceLabel(profile));
}

// Input order already includes the user's saved ordering within each provider.
export function matchingModels(
  profiles: Profile[], aliases: Record<string, string>, hidden: ReadonlySet<string>,
  current: string | undefined, query: string,
) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const groups = new Map<string, Profile[]>();
  for (const profile of profiles) {
    if (!modelMenuVisible(profile, hidden, current)) continue;
    const words = [modelProvider(profile), providerLabel(profile), pickerServiceLabel(profile), profile.provider, profile.api,
      profile.model, displayName(profile, aliases)].join(' ').toLowerCase();
    if (!terms.every((term) => words.includes(term))) continue;
    const key = modelGroupKey(profile);
    const group = groups.get(key) ?? [];
    group.push(profile);
    groups.set(key, group);
  }
  return groups;
}
