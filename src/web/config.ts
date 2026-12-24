import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WebSearchProvider, WebSettings } from './types';

const PROVIDERS: readonly WebSearchProvider[] = ['duckduckgo', 'tavily', 'brave'];

export function webSettingsPath(dataDir: string): string {
  return join(dataDir, 'web-settings.json');
}

function validProvider(value: unknown): value is WebSearchProvider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

/** 读取联网设置；文件缺失或损坏时回退到无需 Key 的 DuckDuckGo。 */
export function readWebSettings(dataDir: string): WebSettings {
  const file = webSettingsPath(dataDir);
  if (!existsSync(file)) return { provider: 'duckduckgo' };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const provider = validProvider(parsed.provider) ? parsed.provider : 'duckduckgo';
    const apiKey = typeof parsed.apiKey === 'string' && parsed.apiKey.trim() && parsed.apiKey.length <= 512 ? parsed.apiKey.trim() : undefined;
    return { provider, ...(apiKey && { apiKey }) };
  } catch {
    return { provider: 'duckduckgo' };
  }
}

export interface WebSettingsInput { provider: unknown; apiKey?: unknown }

/** 保存联网设置：apiKey 留空时沿用同 provider 的已保存 Key；切换到无需 Key 的 provider 会清空 Key。 */
export function saveWebSettings(dataDir: string, input: WebSettingsInput): WebSettings {
  if (!validProvider(input.provider)) throw new Error('不支持的搜索服务');
  if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== 'string') throw new Error('API Key 必须是字符串');
  const existing = readWebSettings(dataDir);
  const typed = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (typed.length > 512 || /[\r\n\0]/.test(typed)) throw new Error('API Key 不合法');
  let apiKey: string | undefined;
  if (input.provider === 'duckduckgo') apiKey = undefined;
  else apiKey = typed || (existing.provider === input.provider ? existing.apiKey : undefined);
  if (input.provider !== 'duckduckgo' && !apiKey) throw new Error('该搜索服务需要填写 API Key');
  const settings: WebSettings = { provider: input.provider, ...(apiKey && { apiKey }) };
  const file = webSettingsPath(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.tmp-' + process.pid;
  writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, file);
  return settings;
}

export function publicWebSettings(settings: WebSettings) {
  return { provider: settings.provider, hasKey: Boolean(settings.apiKey) };
}
