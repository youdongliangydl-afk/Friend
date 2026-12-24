import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BrowserPreferences {
  agentEnabled: boolean;
  linkMode: 'preview' | 'internal' | 'system';
}
export interface BrowserClearOptions {
  cache: boolean;
  cookies: boolean;
}
export interface BrowserSettingsState {
  preferences: BrowserPreferences;
}
export const browserDefaults: BrowserPreferences = {
  agentEnabled: true,
  linkMode: 'preview',
};

const choices = {
  agentEnabled: [true, false],
  linkMode: ['preview', 'internal', 'system'],
} as const;

/** Main-process boundary for untrusted renderer input; rejects without side effects. */
export function validateBrowserClearOptions(input: unknown): BrowserClearOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('清理选项无效');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 2 || !['cache', 'cookies'].every((key) => Object.hasOwn(input, key)))
    throw Error('清理选项无效');
  const value = input as Record<string, unknown>;
  if (typeof value.cache !== 'boolean' || typeof value.cookies !== 'boolean') throw Error('清理选项无效');
  if (!value.cache && !value.cookies) throw Error('清理选项无效：请至少选择一类要清理的数据');
  return { cache: value.cache, cookies: value.cookies };
}

function patchPreferences(input: unknown): Partial<BrowserPreferences> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('浏览器设置无效');
  for (const [key, value] of Object.entries(input)) {
    if (
      !Object.hasOwn(choices, key) ||
      !(choices[key as keyof typeof choices] as readonly unknown[]).includes(value)
    )
      throw Error('浏览器设置选项无效');
  }
  return { ...input };
}

export function createBrowserSettings(root: string) {
  const dir = join(root, 'pi-settings');
  const file = join(dir, 'browser-settings.json');
  let state: BrowserSettingsState = { preferences: { ...browserDefaults } };
  // Keep any existing file content, such as history saved by older versions, intact so
  // upgrades never silently discard user data. New visits are never recorded.
  let legacy: Record<string, unknown> = {};
  try {
    const input = JSON.parse(readFileSync(file, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
    const { preferences, ...rest } = input as Record<string, unknown>;
    // Earlier versions also saved history-related preferences; ignore those keys.
    if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw Error();
    let clean: object = {};
    for (const [key, value] of Object.entries(preferences))
      if (Object.hasOwn(choices, key)) clean = { ...clean, [key]: value };
    state.preferences = { ...browserDefaults, ...patchPreferences(clean) };
    legacy = rest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('无法读取浏览器设置');
  }

  function save(next: BrowserSettingsState) {
    const temp = `${file}.${randomUUID()}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ ...legacy, ...next }) + '\n', {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temp, file);
    } catch {
      rmSync(temp, { force: true });
      throw Error('无法保存浏览器设置');
    }
    state = next;
  }

  function get(): BrowserSettingsState {
    return structuredClone(state);
  }
  function update(patch: Partial<BrowserPreferences>) {
    save({ preferences: { ...state.preferences, ...patchPreferences(patch) } });
    return get();
  }
  return { get, update, agentEnabled: () => state.preferences.agentEnabled };
}
export type BrowserSettingsStore = ReturnType<typeof createBrowserSettings>;
