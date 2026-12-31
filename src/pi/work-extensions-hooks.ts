import { EXTENSION_NAME, objectRecord, type WorkExtensionEntry, type WorkExtensionFiles } from './work-extensions-files';

const settings = [
  ['claude-settings', '.claude/settings.json'],
  ['claude-local-settings', '.claude/settings.local.json'],
  ['claude-hooks', '.claude/hooks.json'],
  ['codex-hooks', '.codex/hooks.json'],
] as const;

const manifests = [
  ['claude-plugin', '.claude-plugin/plugin.json'],
  ['codex-plugin', '.codex-plugin/plugin.json'],
  ['claude-marketplace', '.claude-plugin/marketplace.json'],
  ['agents-marketplace', '.agents/plugins/marketplace.json'],
] as const;

const hookDetail = '识别到 Hook 声明。原工具的 Hook 脚本和执行机制仅支持查看元信息。';
const pluginDetail = '识别到第三方插件清单。原工具的插件加载和市场安装仅支持查看元信息。';

function entry(files: WorkExtensionFiles, source: string, kind: 'hook' | 'plugin', path: string, name: string, detail: string): WorkExtensionEntry {
  return { id: [files.scope, source, kind, name].join('/'), name, kind, scope: files.scope, path, detail, support: 'inspect-only' };
}

function knownPluginName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/u.test(name);
}

function readSettings(files: WorkExtensionFiles, source: string, path: string): WorkExtensionEntry[] {
  const config = files.json(path);
  if (!config) return [];
  const hooks = objectRecord(config.hooks);
  const plugins = objectRecord(config.enabledPlugins);
  const entries: WorkExtensionEntry[] = [];
  if (hooks) for (const name of Object.keys(hooks).slice(0, 64)) {
    if (EXTENSION_NAME.test(name)) entries.push(entry(files, source, 'hook', path, name, hookDetail));
  }
  if (plugins) for (const [name, enabled] of Object.entries(plugins).slice(0, 64)) {
    if (knownPluginName(name)) {
      const item = entry(files, source, 'plugin', path, name, pluginDetail);
      entries.push(enabled === false ? { ...item, support: 'disabled', detail: '源配置已禁用此插件。' } : item);
    }
  }
  return entries;
}

function readManifest(files: WorkExtensionFiles, source: string, path: string, fallbackName = 'manifest') {
  const manifest = files.json(path);
  if (!manifest) return;
  const name = knownPluginName(manifest.name) ? manifest.name : fallbackName;
  return entry(files, source, 'plugin', path, name, pluginDetail);
}

export async function discoverWorkHooksAndPlugins(files: WorkExtensionFiles): Promise<WorkExtensionEntry[]> {
  const entries = settings.flatMap(([source, path]) => readSettings(files, source, path));
  for (const [source, path] of manifests) {
    const manifest = readManifest(files, source, path);
    if (manifest) entries.push(manifest);
  }
  return entries;
}
