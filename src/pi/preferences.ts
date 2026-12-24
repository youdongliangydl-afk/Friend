import { validateShortcutBindings, type ShortcutBindings } from './shortcuts';
import { normalizeModelProxy } from './model-proxy-url';

// Only the supplied values are persisted. Old profiles inherit future compatible defaults.
const choices = {
  displayMode: ['development', 'daily'],
  startupView: ['last', 'assistant', 'new'],
  assistantEnabled: [true, false],
  generativeUI: [true, false],
  autoResumeQuota: [true, false],
  advisorEnabled: [true, false],
  academicSearch: [true, false],
  advisorMode: ['demand', 'steps', 'timer'],
  collapseOnAssistant: [true, false],
  showAssistantTasks: [false, true],
  menuBar: [false, true],
  keepAwake: [false, true],
  theme: ['system', 'light', 'dark'],
  fontSize: [14, 13, 15, 16],
  bodyFont: ['system', 'native', 'avenir', 'charter', 'serif', 'sans'],
  codeSize: [13, 12, 14, 15, 16],
  codeFont: ['system', 'native', 'jetbrains', 'menlo', 'mono', 'courier'],
  uiWeight: [400, 500, 600, 700],
  codeWeight: [400, 500, 600, 700],
  chatWidth: ['standard', 'wide', 'full'],
  accent: ['neutral', 'forest', 'blue', 'violet'],
  sendKey: ['enter', 'modEnter'],
  handoffEnabled: [true, false],
  plainTextInput: [false, true],
  expandTools: [false, true],
  showContext: [true, false],
  showUsage: [true, false],
  wrapFiles: [true, false],
  separateFiles: [true, false],
  restoreWorkbench: [true, false],
  markdownPreview: [true, false],
  childDepth: [1, 2, 3],
  teamEnabled: [false, true],
  childLimit: [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16],
  questionMode: ['ask', 'auto'],
  nextSentence: [true, false],
  nextStepCard: [true, false],
  groupChildren: [true, false],
  examples: [true, false],
  shortcutsEnabled: [true, false],
  earlyAutoCompaction: [false, true],
} as const;
const reviewLimits = {
  advisorSteps: [1, 100],
  advisorSeconds: [10, 3600],
  advisorTimeoutSeconds: [5, 3600],
} as const;
const modelDefaults = {
  advisorProfileId: '',
  advisorSteps: 5,
  advisorSeconds: 120,
  advisorTimeoutSeconds: 300,
  compressionProfileId: '',
  modelProxy: '',
};
const appearanceDefaults = {
  widthPosition: 0,
  accentColor: '',
  foregroundColor: '',
  backgroundColor: '',
  contrast: 50,
};
export type DesktopPreferences = {
  -readonly [K in keyof typeof choices]: (typeof choices)[K][number];
} & typeof appearanceDefaults &
  typeof modelDefaults & {
    shortcuts: ShortcutBindings;
    /** @deprecated Accepted only when reading old preferences. Ignored and never persisted. */
    programmaticTools?: boolean;
  };
const outdatedDesktopKeys = new Set(['notifications', 'progressNotifications', 'programmaticTools']);
export const desktopDefaults = {
  ...Object.fromEntries(Object.entries(choices).map(([key, values]) => [key, values[0]])),
  ...appearanceDefaults,
  ...modelDefaults,
  shortcuts: {},
} as DesktopPreferences;
const colorKeys = ['accentColor', 'foregroundColor', 'backgroundColor'];
export const validAppearanceColor = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || /^#[0-9a-f]{6}$/i.test(value));
const appearanceKeys = [
  'theme',
  'fontSize',
  'bodyFont',
  'codeFont',
  'codeSize',
  'uiWeight',
  'codeWeight',
  'chatWidth',
  'widthPosition',
  'accent',
  'accentColor',
  'foregroundColor',
  'backgroundColor',
  'contrast',
] as const;
export function appearanceValues(prefs: DesktopPreferences): Partial<DesktopPreferences> {
  return Object.fromEntries(appearanceKeys.map((key) => [key, prefs[key]]));
}
export function exportAppearance(prefs: DesktopPreferences): string {
  return JSON.stringify({ version: 1, appearance: appearanceValues(prefs) }, null, 2);
}
// Preserve a user's palette when switching light/dark themes. Correct only the rendered text.
export function readableInk(prefs: DesktopPreferences, dark: boolean) {
  const luminance = (color: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(color.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  };
  const paper = luminance(prefs.backgroundColor || (dark ? '#202020' : '#ffffff'));
  const ink = luminance(prefs.foregroundColor || (dark ? '#f2f2f2' : '#191919'));
  if ((Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05) < 3)
    return paper > 0.18 ? '#111111' : '#ffffff';
  return prefs.foregroundColor;
}
export function importAppearance(text: string): Partial<DesktopPreferences> {
  const value = JSON.parse(text);
  if (
    !value ||
    value.version !== 1 ||
    !value.appearance ||
    typeof value.appearance !== 'object' ||
    Array.isArray(value.appearance) ||
    !Object.keys(value.appearance).length ||
    Object.keys(value.appearance).some(
      (key) => !appearanceKeys.includes(key as (typeof appearanceKeys)[number]),
    )
  ) {
    throw Error('主题格式无效');
  }
  return desktopPatch(value.appearance);
}
export function desktopPatch(input: unknown): Partial<DesktopPreferences> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('桌面偏好无效');
  let modelProxy: string | undefined;
  let questionMode: DesktopPreferences['questionMode'] | undefined;
  let legacyQuestionRestriction = false;
  for (const [key, value] of Object.entries(input)) {
    if (outdatedDesktopKeys.has(key)) continue;
    if (key === 'modelProxy') {
      modelProxy = normalizeModelProxy(value);
      continue;
    }
    if (key === 'questionMode') {
      if (value === 'skip') questionMode = 'ask';
      else if (value === 'ask' || value === 'auto') questionMode = value;
      else throw Error('桌面偏好选项无效');
      continue;
    }
    if (key === 'questionGoal' || key === 'questionPlan') {
      if (value !== 'inherit' && value !== 'ask' && value !== 'skip' && value !== 'auto')
        throw Error('桌面偏好选项无效');
      if (value === 'ask' || value === 'skip') legacyQuestionRestriction = true;
      continue;
    }
    if (key === 'advisorProfileId' || key === 'compressionProfileId') {
      if (typeof value !== 'string' || value.length > 128 || /[\s\u0000-\u001f]/u.test(value))
        throw Error('模型标识无效');
      continue;
    }
    if (Object.hasOwn(reviewLimits, key)) {
      const [min, max] = reviewLimits[key as keyof typeof reviewLimits];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
        throw Error('顾问审阅间隔或超时超出范围');
      continue;
    }
    if (key === 'shortcuts' && validateShortcutBindings(value)) continue;
    if (colorKeys.includes(key) && validAppearanceColor(value)) continue;
    if (
      (key === 'widthPosition' || key === 'contrast') &&
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 100
    )
      continue;
    if (
      !Object.hasOwn(choices, key) ||
      !(choices[key as keyof typeof choices] as readonly unknown[]).includes(value)
    )
      throw Error('桌面偏好选项无效');
  }
  if (questionMode === 'auto' && legacyQuestionRestriction) questionMode = 'ask';
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'questionMode' || key === 'questionGoal' || key === 'questionPlan') continue;
    if (!outdatedDesktopKeys.has(key)) result[key] = value;
  }
  if (modelProxy !== undefined) result.modelProxy = modelProxy;
  if (questionMode !== undefined) result.questionMode = questionMode;
  return result as unknown as Partial<DesktopPreferences>;
}
export function desktopPrefs(settings?: { desktop?: Partial<DesktopPreferences> }): DesktopPreferences {
  const desktop: Partial<DesktopPreferences> = {};
  let legacyRestriction = false;
  for (const [key, value] of Object.entries(settings?.desktop ?? {})) {
    if (key === 'questionGoal' || key === 'questionPlan') {
      if (value === 'ask' || value === 'skip') legacyRestriction = true;
      continue;
    }
    if (key === 'questionMode') {
      desktop.questionMode = value === 'auto' ? 'auto' : 'ask';
      continue;
    }
    if (!outdatedDesktopKeys.has(key)) (desktop as Record<string, unknown>)[key] = value;
  }
  if (legacyRestriction && desktop.questionMode === 'auto') desktop.questionMode = 'ask';
  return {
    ...desktopDefaults,
    ...desktop,
  };
}
export function sendShortcut(settings?: { desktop?: Partial<DesktopPreferences> }) {
  return settings?.desktop?.sendKey === 'modEnter' ? '⌘ Enter' : 'Enter';
}
