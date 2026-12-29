import { validateShortcutBindings, type ShortcutBindings } from './shortcuts';
import { composerKeys, enterChords, validComposerKeys, type ComposerKeys } from './composer-keys';
import { isCompactionThreshold, type CompactionThreshold } from './compaction-timing';
import { normalizeModelProxy } from './model-proxy-url';
import { defaultQuestionWaitSeconds, validQuestionWait } from './question-policy';

// Only the supplied values are persisted. Old profiles inherit future compatible defaults.
export const messageSizes = [16, 14, 15, 17, 18, 19, 20] as const;
export const messageLeadings = [1.7, 1.4, 1.5, 1.6, 1.8, 1.9, 2] as const;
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
  keepAlive: [true, false],
  closeExplained: [false, true],
  keepAwake: [false, true],
  theme: ['light', 'system', 'dark'],
  lightPalette: ['air', 'pine', 'iris', 'neutral', 'sand', 'jade', 'blue', 'custom'],
  darkPalette: ['night', 'neutral', 'sand', 'jade', 'blue', 'custom'],
  messageSize: messageSizes,
  messageLeading: messageLeadings,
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
  compactionThreshold: 'auto' as CompactionThreshold,
  modelProxy: '',
};
export type CustomColors = {
  foregroundColor: string;
  backgroundColor: string;
  accentColor: string;
  accent: (typeof choices.accent)[number];
};
const appearanceDefaults = {
  lightColors: null as CustomColors | null,
  darkColors: null as CustomColors | null,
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
    questionWaitSeconds: number;
    shortcuts: ShortcutBindings;
    composerKeys?: ComposerKeys;
    /** @deprecated Accepted only when reading old preferences. Ignored and never persisted. */
    programmaticTools?: boolean;
    /** @deprecated Read old profiles as 75% or Auto. Never save the old switch. */
    earlyAutoCompaction?: boolean;
  };
const outdatedDesktopKeys = new Set(['notifications', 'progressNotifications', 'programmaticTools']);
export const desktopDefaults = {
  ...Object.fromEntries(Object.entries(choices).map(([key, values]) => [key, values[0]])),
  ...appearanceDefaults,
  ...modelDefaults,
  questionWaitSeconds: defaultQuestionWaitSeconds,
  shortcuts: {},
} as DesktopPreferences;
const colorKeys = ['accentColor', 'foregroundColor', 'backgroundColor'];
export const validAppearanceColor = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || /^#[0-9a-f]{6}$/i.test(value));
const appearanceKeys = [
  'theme',
  'lightPalette',
  'darkPalette',
  'lightColors',
  'darkColors',
  'messageSize',
  'messageLeading',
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
export function luminance(color: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}
// Preserve the owner's color values, correcting only the rendered text.
export function readableInk(prefs: Pick<DesktopPreferences, 'backgroundColor' | 'foregroundColor'>, dark: boolean) {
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
  const patch = desktopPatch(value.appearance);
  // An imported v1 color scheme predates the two slots. Do not let a current
  // preset mask an imported palette or import unrelated desktop settings.
  if (!patch.lightPalette && !patch.darkPalette &&
      ['accent', ...colorKeys].some(key => Object.hasOwn(patch, key))) {
    const style = hasCustomColors(patch) ? 'custom' : 'blue';
    return { ...patch, lightPalette: style, darkPalette: style, lightColors: null, darkColors: null };
  }
  return patch;
}
function hasCustomColors(prefs: Partial<DesktopPreferences>) {
  return !!(prefs.accentColor || prefs.foregroundColor || prefs.backgroundColor ||
    (prefs.accent && prefs.accent !== 'neutral'));
}

export function customColors(prefs: DesktopPreferences, dark: boolean): CustomColors {
  const { accent, foregroundColor, backgroundColor, accentColor } = prefs;
  return (dark ? prefs.darkColors : prefs.lightColors) ?? { accent, foregroundColor, backgroundColor, accentColor };
}

export function editColors(prefs: DesktopPreferences, dark: boolean, field: keyof Omit<CustomColors, 'accent'>, value: string): Partial<DesktopPreferences> {
  const light = customColors(prefs, false), night = customColors(prefs, true);
  const next = { ...(dark ? night : light), [field]: value };
  if (field === 'accentColor') next.accent = 'neutral';
  // Keep the last edited colors in the legacy fields, and snapshot the
  // opposite slot before any of those fields are changed.
  return { ...next, lightColors: dark ? light : next, darkColors: dark ? next : night,
    lightPalette: dark ? prefs.lightPalette : 'custom', darkPalette: dark ? 'custom' : prefs.darkPalette };
}
export function desktopPatch(input: unknown): Partial<DesktopPreferences> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('桌面偏好无效');
  let modelProxy: string | undefined;
  let questionMode: DesktopPreferences['questionMode'] | undefined;
  let legacyQuestionRestriction = false;
  for (const [key, value] of Object.entries(input)) {
    if (outdatedDesktopKeys.has(key)) continue;
    if (key === 'earlyAutoCompaction' && typeof value === 'boolean') continue;
    if (key === 'compactionThreshold') {
      if (!isCompactionThreshold(value)) throw Error('自动压缩阈值需为 Auto 或 1 至 100 的整数');
      continue;
    }
    if (key === 'modelProxy') {
      modelProxy = normalizeModelProxy(value);
      continue;
    }
    if (key === 'questionWaitSeconds') {
      if (!validQuestionWait(value)) throw Error('等待时间应为 1 至 3600 秒的整数');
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
    if (key === 'composerKeys' && validComposerKeys(value)) continue;
    if (key === 'shortcuts' && validateShortcutBindings(value)) continue;
    if (key === 'lightColors' || key === 'darkColors') {
      if (value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4 ||
        !Object.hasOwn(value, 'accent') || !choices.accent.includes(value.accent) ||
        !colorKeys.every(k => Object.hasOwn(value, k) && validAppearanceColor(value[k])))
        throw Error('自定义配色无效');
      continue;
    }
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
    if (key === 'earlyAutoCompaction') {
      if (!Object.hasOwn(input, 'compactionThreshold')) result.compactionThreshold = value ? 75 : 'auto';
      continue;
    }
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
    if (key === 'earlyAutoCompaction') {
      desktop.compactionThreshold ??= value === true ? 75 : 'auto';
      continue;
    }
    if (!outdatedDesktopKeys.has(key)) (desktop as Record<string, unknown>)[key] = value;
  }
  if (legacyRestriction && desktop.questionMode === 'auto') desktop.questionMode = 'ask';
  if ('questionWaitSeconds' in desktop && !validQuestionWait(desktop.questionWaitSeconds)) {
    delete desktop.questionWaitSeconds;
    desktop.questionMode = 'ask';
  }
  // A saved custom scheme remains active until the owner chooses another
  // style for that time of day. Reading a profile never rewrites its file.
  if (hasCustomColors(desktop)) {
    desktop.lightPalette ??= 'custom';
    desktop.darkPalette ??= 'custom';
  }
  // Previous versions omitted theme for the default system setting, including
  // when an owner explicitly saved one or both per-period palettes.
  if (!desktop.theme && (desktop.lightPalette || desktop.darkPalette)) desktop.theme = 'system';
  return {
    ...desktopDefaults,
    ...desktop,
  };
}
export function sendShortcut(settings?: { desktop?: Partial<DesktopPreferences> }) {
  return enterChords[composerKeys(settings).send];
}
