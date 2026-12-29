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
  if (p.thinkingMode === 'disable-thinking' || p.thinkingMode === 'thinking-disabled' || p.disableThinking)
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
// Hue angles in OKLCH, ordered from cool blue to warm vermilion. Distribute
// the actual configured levels across the scale without changing wire values.
const effortHues = [264, 235, 184, 139, 85, 54, 30] as const;
export function effortHue(index: number, count: number) {
  if (count < 2 || index < 0 || index >= count) return undefined;
  const position = index * (effortHues.length - 1) / (count - 1);
  const left = Math.floor(position);
  const start = effortHues[left], end = effortHues[left + 1] ?? start;
  return start + (end - start) * (position - left);
}

export function effortPreview(profile: Profile, choice?: string, trial?: number) {
  const levels = thinkingChoices(profile);
  const effective = choice || defaultValue(profile);
  const stale = !!choice && !levels.includes(choice);
  const index = Math.max(0, levels.indexOf(effective ?? ''));
  const value = trial !== undefined && levels[trial] ? trial : index;
  const preview = levels[value];
  const title = stale ? '档位已失效' : preview ? levelLabel(profile, preview) : '服务商默认';
  const hue = usesLevels(profile) && !stale ? effortHue(value, levels.length) : undefined;
  return { levels, effective, stale, index, value, title, hue };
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
    const words = [modelProvider(profile), providerLabel(profile), profile.provider, profile.api,
      profile.model, displayName(profile, aliases)].join(' ').toLowerCase();
    if (!terms.every((term) => words.includes(term))) continue;
    const key = modelGroupKey(profile);
    const group = groups.get(key) ?? [];
    group.push(profile);
    groups.set(key, group);
  }
  return groups;
}

const recentModelsKey = 'friend-pi-recent-models';
export const recentGroup = '当前和最近使用';

export function recentModels(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(recentModelsKey) || '[]');
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string').slice(0, 3) : [];
  } catch {
    return [];
  }
}

// Only remember successful choices. Never persist endpoint URLs, aliases or draft contents.
export function rememberModel(profile: Profile, previous?: Profile) {
  try {
    const ids = [profile.id, ...(previous ? [previous.id] : []), ...recentModels()];
    localStorage.setItem(recentModelsKey, JSON.stringify([...new Set(ids)].slice(0, 3)));
  } catch {
    // Private storage can be unavailable. The underlying selection already succeeded.
  }
}

export function prioritizedModels(groups: Map<string, Profile[]>, current?: string,
  primary?: string, recent = recentModels()) {
  const visible = new Map([...groups.values()].flat().map(profile => [profile.id, profile]));
  const pinned = [...new Set([current, primary, ...recent])]
    .map(id => id && visible.get(id))
    .filter((profile): profile is Profile => !!profile)
    .slice(0, current && primary && current !== primary ? 4 : 3);
  const next = new Map<string, Profile[]>();
  if (pinned.length) next.set(recentGroup, pinned);
  for (const [key, items] of groups) {
    const rest = items.filter(item => !pinned.includes(item));
    if (rest.length) next.set(key, rest);
  }
  return next;
}
