import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { commandSupport, CONFIG_LIMIT, EXTENSION_NAME, type WorkExtensionEntry } from '../pi/work-extensions-files';

const MAX_PLUGINS = 8;
const MAX_ENTRIES = 32;
const MAX_PROMPT_BYTES = 16 * 1024;
const MAX_HOOK_CONTEXT_BYTES = 16 * 1024;

type Outcome = { status: 'success' | 'error'; text: string };
type HookSource = { plugin: string; name: string; enabled: boolean };
type BeforeHook = HookSource & {
  event: 'beforeRun';
  action: 'deny' | 'addContext';
  inputContains?: string;
  text: string;
};
type AfterHook = HookSource & {
  event: 'afterRun';
  action: 'notice';
  status?: Outcome['status'];
  resultContains?: string;
  text: string;
};

export type LocalWorkHook = BeforeHook | AfterHook;

export class LocalWorkHookBlocked extends Error {
  constructor(plugin: string, hook: string, reason: string) {
    super(`[Work hook ${plugin}/${hook}] 已阻止运行。 ${reason}`);
    this.name = 'LocalWorkHookBlocked';
  }
}

export interface LoadedLocalWorkPlugins {
  entries: WorkExtensionEntry[];
  prompts: { entry: WorkExtensionEntry; body: string }[];
  hooks: LocalWorkHook[];
}

function invalid(field: string, expected: string): never {
  throw new Error(`${field} ${expected}`);
}

function fields(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field, '应为对象。');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !allowed.includes(key))) invalid(field, '含不支持的字段。');
  return record;
}

function name(value: unknown, field: string): string {
  if (typeof value !== 'string' || !EXTENSION_NAME.test(value)) invalid(field, '应为 1–64 位字母、数字、连字符或下划线，并以字母或数字开头。');
  return value;
}

function enabled(value: unknown, field: string): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') invalid(field, '应为布尔值。');
  return value;
}

function list(value: unknown, field: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) invalid(field, `应为最多 ${MAX_ENTRIES} 项的数组。`);
  return value;
}

function requiredText(value: unknown, field: string, maxBytes: number, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maxBytes) {
    invalid(field, `应为 ${maxBytes} 字节以内的非空文本。`);
  }
  const terminalText = multiline ? value.replace(/[\n\r\t]/gu, '') : value;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(terminalText)) invalid(field, '含不支持的控制字符。');
  return value;
}

function optionalText(value: unknown, field: string, maxBytes: number): string | undefined {
  return value === undefined ? undefined : requiredText(value, field, maxBytes);
}

function trackName(seen: Set<string>, value: string, field: string) {
  const key = value.toLowerCase();
  if (seen.has(key)) invalid(field, '与另一项重名。');
  seen.add(key);
}

function readManifest(filename: string) {
  const absolute = resolve(filename);
  try {
    const parent = realpathSync.native(dirname(absolute));
    const file = new WorkspaceFiles(parent, { canonicalRoot: true }).readText(basename(absolute), CONFIG_LIMIT);
    return { path: join(parent, file.path), revision: file.hash, text: file.content };
  } catch {
    throw new Error('无法读取 UTF-8 普通文件，或文件超出容量上限。');
  }
}

function projectDirectory(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value)) invalid('projectRoot', '应为项目的绝对目录。');
  try {
    const directory = realpathSync.native(value);
    if (lstatSync(directory).isDirectory()) return directory;
  } catch {
    // Keep parsing diagnostics independent of private manifest contents.
  }
  return invalid('projectRoot', '应为存在的项目目录。');
}

function hook(value: unknown, plugin: string, field: string): LocalWorkHook {
  // Validate a narrow schema per action so a misspelled policy cannot silently become a no-op.
  const record = fields(value, field, ['name', 'enabled', 'event', 'action', 'inputContains', 'status', 'resultContains', 'text']);
  const base = { plugin, name: name(record.name, `${field}.name`), enabled: enabled(record.enabled, `${field}.enabled`) };
  if (record.event === 'beforeRun' && (record.action === 'deny' || record.action === 'addContext')) {
    if (record.status !== undefined || record.resultContains !== undefined) invalid(field, '含仅适用于 afterRun 的条件。');
    const inputContains = optionalText(record.inputContains, `${field}.inputContains`, 512);
    const text = requiredText(record.text, `${field}.text`, 2048, record.action === 'addContext');
    return { ...base, event: record.event, action: record.action, inputContains, text };
  }
  if (record.event === 'afterRun' && record.action === 'notice') {
    if (record.inputContains !== undefined) invalid(field, '含仅适用于 beforeRun 的条件。');
    const status = record.status;
    if (status !== undefined && status !== 'success' && status !== 'error') invalid(`${field}.status`, '应为 success 或 error。');
    const resultContains = optionalText(record.resultContains, `${field}.resultContains`, 512);
    const text = requiredText(record.text, `${field}.text`, 512);
    return { ...base, event: record.event, action: record.action, status, resultContains, text };
  }
  return invalid(field, '包含不支持的事件或动作。');
}

/** Only the paths explicitly passed by the user are loaded. No manifest field is used as a code or resource loader. */
export function loadLocalWorkPlugins(manifestPaths: readonly string[], projectRoot: string): LoadedLocalWorkPlugins {
  const loaded: LoadedLocalWorkPlugins = { entries: [], prompts: [], hooks: [] };
  if (!manifestPaths.length) return loaded;
  if (manifestPaths.length > MAX_PLUGINS) throw new Error(`每次最多启用 ${MAX_PLUGINS} 个 Work 本机插件。`);

  const canonicalProject = projectDirectory(resolve(projectRoot));
  const plugins = new Set<string>();
  const promptNames = { command: new Set<string>(), role: new Set<string>() };
  for (const filename of manifestPaths) {
    try {
      const manifest = readManifest(filename);
      let parsed: unknown;
      try {
        parsed = JSON.parse(manifest.text.replace(/^\uFEFF/u, ''));
      } catch {
        throw new Error('JSON 格式无效。');
      }
      const record = fields(parsed, '清单', ['version', 'name', 'projectRoot', 'enabled', 'commands', 'roles', 'hooks']);
      if (record.version !== 1) invalid('version', '应为 1。');
      const plugin = name(record.name, 'name');
      trackName(plugins, plugin, 'name');
      if (projectDirectory(record.projectRoot) !== canonicalProject) invalid('projectRoot', '与当前 Work 项目不匹配。');

      const active = enabled(record.enabled, 'enabled');
      const base = { scope: 'local', path: manifest.path, revision: manifest.revision } as const;
      const pluginId = `local/plugin/${plugin}`;
      loaded.entries.push({ ...base, id: pluginId, kind: 'plugin', name: plugin, support: active ? 'declarative' : 'disabled' });
      if (!active) continue;

      for (const [key, kind] of [['commands', 'command'], ['roles', 'role']] as const) {
        for (const [index, raw] of list(record[key], key).entries()) {
          const field = `${key}[${index}]`;
          const item = fields(raw, field, ['name', 'body', 'description']);
          const itemName = name(item.name, `${field}.name`);
          trackName(promptNames[kind], itemName, `${field}.name`);
          const body = requiredText(item.body, `${field}.body`, MAX_PROMPT_BYTES, true);
          const detail = optionalText(item.description, `${field}.description`, 512);
          const entry: WorkExtensionEntry = { ...base, id: `${pluginId}/${kind}/${itemName}`, kind, name: itemName,
            support: 'prompt', detail, ...(kind === 'command' && commandSupport(body)) };
          loaded.entries.push(entry);
          loaded.prompts.push({ entry, body });
        }
      }

      const hookNames = new Set<string>();
      for (const [index, raw] of list(record.hooks, 'hooks').entries()) {
        const policy = hook(raw, plugin, `hooks[${index}]`);
        trackName(hookNames, policy.name, `hooks[${index}].name`);
        loaded.hooks.push(policy);
        loaded.entries.push({
          ...base, id: `${pluginId}/hook/${policy.name}`, name: policy.name, kind: 'hook',
          support: policy.enabled ? 'declarative' : 'disabled', detail: `${policy.event} / ${policy.action}`,
        });
      }
    } catch (error) {
      throw new Error(`Work 本机插件 ${JSON.stringify(filename)} 加载失败。 ${error instanceof Error ? error.message : '配置无效。'}`);
    }
  }
  return loaded;
}

export function runLocalBeforeHooks(hooks: readonly LocalWorkHook[], prompt: string, originalInput = prompt): string {
  const context: string[] = [];
  let totalBytes = 0;
  for (const hook of hooks) {
    if (!hook.enabled || hook.event !== 'beforeRun') continue;
    if (hook.inputContains !== undefined && !originalInput.includes(hook.inputContains)) continue;
    if (hook.action === 'deny') throw new LocalWorkHookBlocked(hook.plugin, hook.name, hook.text);
    const section = `[Work 插件 ${hook.plugin}/${hook.name} 的项目约定]\n${hook.text}`;
    totalBytes += Buffer.byteLength(section) + 2;
    context.push(section);
  }
  if (totalBytes > MAX_HOOK_CONTEXT_BYTES) throw new Error('Work 本机插件追加的项目约定超出 16 KiB。');
  return context.length ? [...context, prompt].join('\n\n') : prompt;
}

export function runLocalAfterHooks(hooks: readonly LocalWorkHook[], outcome: Outcome): string[] {
  const messages: string[] = [];
  for (const hook of hooks) {
    if (!hook.enabled || hook.event !== 'afterRun') continue;
    if (hook.status !== undefined && hook.status !== outcome.status) continue;
    if (hook.resultContains !== undefined && !outcome.text.includes(hook.resultContains)) continue;
    messages.push(`[Work hook ${hook.plugin}/${hook.name}] ${hook.text}`);
  }
  return messages;
}
