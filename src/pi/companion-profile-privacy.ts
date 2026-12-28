import type { CompanionPrefs } from './companion-contract';
import type { TextMemoryBook } from './text-memory-book';

const profileFields = ['name', 'role', 'recentGoal'] as const;
const labels = {
  name: ['称呼', '姓名', '名字', '昵称', '我叫什么', 'name', 'nickname'],
  role: ['身份', '职业', '职位', '工作背景', 'role', 'occupation', 'job title'],
  recentGoal: ['近期目标', '最近目标', '当前目标', '近期计划', 'recent goal'],
  focus: ['重点关注', '关注方向', 'focus areas'],
} as const;
const profileLabels = ['个人资料', '个人信息', 'personal information', 'personal profile'];
type ProfileField = keyof typeof labels;

function populated(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function labelKey(value: string) {
  return value.normalize('NFKC').trim().toLowerCase()
    .replace(/^(?:我的|本人的|自己的|用户的)/u, '').replace(/\s+/gu, '');
}

function profilePatch(prefs: Partial<CompanionPrefs>, book: TextMemoryBook): Partial<CompanionPrefs> {
  const fields = profileFields.filter((field) => populated(prefs[field]));
  const focus = Array.isArray(prefs.focus) ? prefs.focus : [];
  if (!fields.length && !focus.length) return {};

  const activeTopics = new Set(book.forbiddenRules().filter(({ releasedAt }) => releasedAt === undefined)
    .map(({ topic }) => labelKey(topic)));
  if (!activeTopics.size) return {};
  const named = (label: string) => activeTopics.has(labelKey(label));
  const wholeProfile = profileLabels.some((label) => named(label) || book.blocked(label));
  const forbidden = (field: ProfileField, value: string) =>
    wholeProfile || book.blocked(value) ||
    labels[field].some((label) => named(label) || named(label + value) || book.blocked(label + ' ' + value));

  const changes: Partial<CompanionPrefs> = {};
  for (const field of fields) {
    if (forbidden(field, prefs[field]!)) changes[field] = '';
  }
  const remaining = focus.filter((value) => !populated(value) || !forbidden('focus', value));
  if (remaining.length !== focus.length) changes.focus = remaining;
  return changes;
}

/** Clear matching values from the profile without changing other preferences. */
export function protectedProfile(prefs: CompanionPrefs, book: TextMemoryBook): Partial<CompanionPrefs> {
  return profilePatch(prefs, book);
}

export function assertProfileUpdate(patch: Partial<CompanionPrefs>, book: TextMemoryBook): void {
  if (patch && Object.keys(profilePatch(patch, book)).length)
    throw Error('这项个人资料已设为以后不记。');
}
