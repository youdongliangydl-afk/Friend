import type { ModelApi, Profile } from '../shared';
export const aliasStorageKey = 'friend-pi-model-aliases';
export const hiddenModelsStorageKey = 'friend-pi-hidden-models';
export const modelOrderStorageKey = 'friend-pi-model-order';
export const profileLabelsEvent = 'friend:profile-labels';
export const aliasKey = (profile: Profile) => JSON.stringify([profile.id, profile.model, profile.baseUrl]);
export function readAliases(): Record<string, string> {
  try {
    const map = JSON.parse(localStorage.getItem(aliasStorageKey) || '{}');
    return Object.fromEntries(
      Object.entries(map ?? {}).filter(([, value]) => typeof value === 'string'),
    ) as Record<string, string>;
  } catch {
    return {};
  }
}
export function saveAlias(profile: Profile, alias: string) {
  const map = readAliases();
  if (alias.trim()) map[aliasKey(profile)] = alias.trim();
  else delete map[aliasKey(profile)];
  localStorage.setItem(aliasStorageKey, JSON.stringify(map));
  window.dispatchEvent(new Event(profileLabelsEvent));
}
export function displayName(profile: Profile, aliases: Record<string, string>, short = false) {
  return (
    aliases[aliasKey(profile)] || profile.modelLabel ||
    (short && profile.model.startsWith('ep-')
      ? profile.active
        ? '默认模型'
        : modelProvider(profile)
      : profile.model)
  );
}
export function readHiddenModels(): Set<string> {
  try {
    const keys = JSON.parse(localStorage.getItem(hiddenModelsStorageKey) || '[]');
    return new Set(Array.isArray(keys) ? keys.filter((value) => typeof value === 'string') : []);
  } catch {
    return new Set();
  }
}
export function canHideModel(profile: Profile) {
  return !profile.active && profile.id !== 'environment';
}
export function modelMenuVisible(profile: Profile, hidden: ReadonlySet<string>, current?: string) {
  return !canHideModel(profile) || profile.id === current || !hidden.has(aliasKey(profile));
}
export function saveModelMenuVisibility(profile: Profile, visible: boolean) {
  const hidden = readHiddenModels();
  if (visible) hidden.delete(aliasKey(profile));
  else if (canHideModel(profile)) hidden.add(aliasKey(profile));
  localStorage.setItem(hiddenModelsStorageKey, JSON.stringify([...hidden]));
  window.dispatchEvent(new Event(profileLabelsEvent));
}
export const providerTemplates: { provider: string; label: string; baseUrl: string; api: ModelApi }[] = [
  { provider: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses' },
  {
    provider: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    api: 'anthropic-messages',
  },
  {
    provider: 'google',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    api: 'google-generative-ai',
  },
  { provider: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', api: 'openai-completions' },
  {
    provider: 'minimax-cn',
    label: 'MiniMax 国内',
    baseUrl: 'https://api.minimax.cn/anthropic',
    api: 'anthropic-messages',
  },
  {
    provider: 'moonshot-cn',
    label: 'Moonshot 国内',
    baseUrl: 'https://api.moonshot.cn/v1',
    api: 'openai-completions',
  },
  {
    provider: 'zhipu',
    label: '智谱（标准 API）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    api: 'openai-completions',
  },
];
export const genericProvider = 'openai-compatible';
export const providerOf = (profile: Profile) => profile.provider || genericProvider;
export function providerLabel(profile: Profile) {
  if (profile.providerName?.trim()) return profile.providerName.trim();
  const template = providerTemplates.find((item) => item.provider === providerOf(profile));
  if (template) return template.label;
  if (providerOf(profile) !== genericProvider) return providerOf(profile);
  try {
    return new URL(profile.baseUrl).host;
  } catch {
    return genericProvider;
  }
}

type ModelOrder = Record<string, string[]>;
export const modelGroupKey = (profile: Profile) =>
  JSON.stringify([providerOf(profile), profile.baseUrl, profile.api ?? 'openai-completions', ...(profile.accountId?[profile.accountId]:[])]);
export function readModelOrder(): ModelOrder {
  try {
    const map = JSON.parse(localStorage.getItem(modelOrderStorageKey) || '{}');
    return Object.fromEntries(
      Object.entries(map ?? {})
        .filter(([, value]) => Array.isArray(value))
        .map(([key, value]) => [
          key,
          (value as unknown[]).filter((item): item is string => typeof item === 'string'),
        ]),
    );
  } catch {
    return {};
  }
}
export function groupModelProfiles(profiles: Profile[], order: ModelOrder) {
  const groups = new Map<string, Profile[]>();
  for (const profile of profiles) {
    const key = modelGroupKey(profile);
    const group = groups.get(key) ?? [];
    group.push(profile);
    groups.set(key, group);
  }
  return Array.from(groups, ([key, group]): [string, Profile[]] => {
    const ordered = order[key] ?? [];
    const rank = new Map(ordered.map((value, index) => [value, index]));
    group.sort(
      (a, b) => (rank.get(aliasKey(a)) ?? ordered.length) - (rank.get(aliasKey(b)) ?? ordered.length),
    );
    return [key, group];
  });
}
export function saveModelOrder(profiles: Profile[], sourceId: string, targetId: string) {
  const order = readModelOrder();
  const group = groupModelProfiles(profiles, order).find(([, items]) =>
    items.some((item) => item.id === sourceId),
  );
  if (!group || sourceId === targetId) return false;
  const [key, items] = group;
  const from = items.findIndex((item) => item.id === sourceId);
  const to = items.findIndex((item) => item.id === targetId);
  if (to < 0) return false;
  items.splice(to, 0, ...items.splice(from, 1));
  order[key] = items.map(aliasKey);
  localStorage.setItem(modelOrderStorageKey, JSON.stringify(order));
  window.dispatchEvent(new Event(profileLabelsEvent));
  return true;
}
export function modelReasoning(profile?: Profile) {
  if (!profile) return '';
  switch (profile.thinkingMode) {
    case 'thinking-enabled':
    case 'enable-thinking':
      return '思考';
    case 'reasoning-effort':
      return profile.reasoningEffort || '';
    case 'thinking-disabled':
    case 'disable-thinking':
      return '关闭思考';
    default:
      return profile.disableThinking ? '关闭思考' : '';
  }
}
export function modelProvider(profile: Profile) {
  try {
    return new URL(profile.baseUrl).host;
  } catch {
    return profile.baseUrl;
  }
}
export const choiceNames: Record<string, string> = {
  enabled: '开启思考',
  disabled: '关闭思考',
  provider: '服务商默认',
};
