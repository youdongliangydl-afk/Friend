import { isMap, parseDocument } from 'yaml';
import { isSkillName, MAX_SKILL_BYTES } from '../core/skills';
import {
  commandSupport, EXTENSION_NAME, WorkExtensionFiles,
  type WorkExtensionCatalog, type WorkExtensionEntry, type WorkExtensionIssue, type WorkExtensionScope,
} from './work-extensions-files';
import { discoverWorkMcp } from './work-extensions-mcp';
import { discoverWorkHooksAndPlugins } from './work-extensions-hooks';
import { projectToml } from './work-extensions-toml';

export type { WorkExtensionCatalog, WorkExtensionEntry } from './work-extensions-files';

export interface WorkExtensionPrompt {
  entry: WorkExtensionEntry;
  body: string;
}

export interface WorkExtensionOptions {
  workspace: string;
  localHome?: string;
  pluginPrompts?: readonly WorkExtensionPrompt[];
}

const textSources = [
  { source: 'agents', kind: 'skill', dir: '.agents/skills' },
  { source: 'claude', kind: 'skill', dir: '.claude/skills' },
  { source: 'codex', kind: 'skill', dir: '.codex/skills' },
  { source: 'claude', kind: 'command', dir: '.claude/commands' },
  { source: 'claude', kind: 'role', dir: '.claude/agents' },
  { source: 'codex', kind: 'role', dir: '.codex/agents' },
] as const;

type TextSource = (typeof textSources)[number];
const TEXT_LIMIT = 64 * 1024;
const MAX_PROMPT = 180_000;
const NESTING_LIMIT = 3;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u;

function textPath(source: TextSource, name: string) {
  if (source.kind === 'skill') return source.dir + '/' + name + '/SKILL.md';
  return source.dir + '/' + name + (source.source === 'codex' ? '.toml' : '.md');
}

function bodyFromMarkdown(text: string, source: TextSource, name: string) {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  if (!frontmatter) {
    if (source.kind === 'skill' || /^\uFEFF?---[ \t]*\r?\n/u.test(text)) return;
    return text.trim();
  }
  const document = parseDocument(frontmatter[1], { version: '1.2', strict: true, stringKeys: true, merge: false });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) return;
  if (source.kind === 'skill') {
    const skillName = document.get('name');
    const description = document.get('description');
    if (!isSkillName(skillName) || skillName !== name || typeof description !== 'string' ||
        !description.trim() || description.length > 1024) return;
  }
  return text.slice(frontmatter[0].length).trim();
}

function readPrompt(files: WorkExtensionFiles, source: TextSource, name: string): WorkExtensionPrompt | undefined {
  const path = textPath(source, name);
  const file = files.read(path, source.kind === 'skill' ? MAX_SKILL_BYTES : TEXT_LIMIT);
  if (!file) return;
  const entry: WorkExtensionEntry = {
    id: [files.scope, source.source, source.kind, name].join('/'),
    name, kind: source.kind, scope: files.scope, path, support: 'prompt', revision: file.hash,
  };
  let body: string | undefined;
  if (source.kind === 'role' && source.source === 'codex') {
    const definition = projectToml(file.content).get('');
    const instructions = definition?.valid && definition.fields.get('developer_instructions');
    if (typeof instructions === 'string') body = instructions.trim();
  } else {
    body = bodyFromMarkdown(file.content, source, name);
  }
  if (!body || CONTROL.test(body)) {
    return { entry: { ...entry, support: 'invalid', detail: '缺少可用的文本定义，或定义格式无效。' }, body: '' };
  }
  if (source.kind === 'command') Object.assign(entry, commandSupport(body));
  return { entry, body };
}

async function discoverText(files: WorkExtensionFiles, source: TextSource, prefix = '', depth = 0): Promise<WorkExtensionEntry[]> {
  const filesFound = await files.directory(source.dir + (prefix ? '/' + prefix : ''));
  const entries: WorkExtensionEntry[] = [];
  for (const { kind, name } of filesFound) {
    const stem = prefix ? prefix + '/' + name : name;
    if (source.kind === 'skill') {
      if (kind !== 'directory' || !isSkillName(name)) continue;
    } else if (kind === 'directory') {
      if (source.kind === 'command' && depth < NESTING_LIMIT) {
        entries.push(...await discoverText(files, source, stem, depth + 1));
        if (entries.length >= 128) {
          files.issue(source.dir, '命令总数超过发现上限。请输入精确 ID 查看指定命令。');
          return entries.slice(0, 128);
        }
      }
      continue;
    } else if (!name.endsWith(source.source === 'codex' ? '.toml' : '.md')) {
      continue;
    }
    const entry = readPrompt(files, source, source.kind === 'skill' ? stem : stem.replace(/\.(md|toml)$/u, ''))?.entry;
    if (entry) entries.push(entry);
  }
  return entries;
}

function roots(options: WorkExtensionOptions, scope?: WorkExtensionScope, issues: WorkExtensionIssue[] = []) {
  const files: WorkExtensionFiles[] = [];
  for (const [current, path] of [['work', options.workspace], ['local', options.localHome]] as const) {
    if (scope && current !== scope || !path) continue;
    try {
      files.push(new WorkExtensionFiles(current, path, issues));
    } catch {
      issues.push({ scope: current, path: '.', detail: '无法打开扩展来源目录。' });
    }
  }
  return files;
}

export async function discoverWorkExtensions(options: WorkExtensionOptions): Promise<WorkExtensionCatalog> {
  const issues: WorkExtensionIssue[] = [];
  const entries: WorkExtensionEntry[] = [];
  for (const files of roots(options, undefined, issues)) {
    for (const source of textSources) entries.push(...await discoverText(files, source));
    entries.push(...discoverWorkMcp(files).map(({ entry }) => entry));
    entries.push(...await discoverWorkHooksAndPlugins(files));
  }
  return {
    entries: entries.sort((a, b) => a.id.localeCompare(b.id, 'en') || a.path.localeCompare(b.path, 'en')),
    issues,
  };
}

function exactScope(id: string): WorkExtensionScope | undefined {
  const scope = id.split('/')[0];
  if (scope === 'work' || scope === 'local') return scope;
}

function exactPrompt(options: WorkExtensionOptions, id: string): WorkExtensionPrompt | undefined {
  const scope = exactScope(id);
  if (!scope) return;
  const [, format, kind, ...names] = id.split('/');
  const source = textSources.find(item => item.source === format && item.kind === kind);
  const validLength = names.length > 0 && (kind === 'command' ? names.length <= NESTING_LIMIT + 1 : names.length === 1);
  if (source && validLength && names.every(name => EXTENSION_NAME.test(name))) {
    if (kind === 'skill' && !isSkillName(names[0])) return;
    const issues: WorkExtensionIssue[] = [];
    const [files] = roots(options, scope, issues);
    const prompt = files && readPrompt(files, source, names.join('/'));
    if (!prompt && issues.length) throw new Error(issues[0].detail);
    return prompt;
  }
  const plugins = options.pluginPrompts?.filter(({ entry }) => entry.id === id && entry.scope === scope) ?? [];
  if (plugins.length > 1) throw new Error('同一扩展 ID 对应多个插件，请只选择一个来源。');
  return plugins[0];
}

export async function inspectWorkExtension(options: WorkExtensionOptions, id: string) {
  const prompt = exactPrompt(options, id);
  if (prompt) return prompt.body ? { entry: prompt.entry, body: prompt.body } : { entry: prompt.entry };
  const scope = exactScope(id);
  const [files] = scope ? roots(options, scope) : [];
  const matches = files ? [
    ...discoverWorkMcp(files).map(({ entry }) => entry),
    ...await discoverWorkHooksAndPlugins(files),
  ].filter(item => item.id === id) : [];
  if (matches.length !== 1) throw new Error('未找到唯一的扩展，请从 extensions list 复制完整 ID。');
  return { entry: matches[0] };
}

export async function prepareWorkExtension(
  options: WorkExtensionOptions,
  id: string,
  args: string[] = [],
): Promise<{ entry: WorkExtensionEntry; prompt: string }> {
  const selected = exactPrompt(options, id);
  if (!selected) throw new Error('未找到可用的文本扩展，请从 extensions list 复制完整 ID。');
  const { entry, body } = selected;
  if (entry.support !== 'prompt' || !body.trim() || CONTROL.test(body))
    throw new Error(entry.detail ?? '此扩展只支持检查。');
  if (args.length > 64 || args.some(arg => typeof arg !== 'string' || CONTROL.test(arg)) ||
      Buffer.byteLength(JSON.stringify(args)) > TEXT_LIMIT)
    throw new Error('扩展参数过多、过长或包含控制字符。');
  const supplied = args.join(' ');
  // Stop before repeated placeholders allocate a potentially huge intermediate string.
  let expanded = 0;
  const tooLarge = '展开后的提示词超过 180,000 字符。请缩短参数或扩展文本。';
  const text = entry.kind === 'command' || entry.kind === 'skill'
    ? body.replace(/\$ARGUMENTS\b|\$([1-9]\d*)\b/gu, (token, index: string | undefined) => {
        const value = index ? (args[Number(index) - 1] ?? token) : supplied;
        expanded += value.length;
        if (expanded > MAX_PROMPT) throw Error(tooLarge);
        return value;
      })
    : body;
  const prompt = [
    `本轮使用我选择的 ${entry.id}（${entry.path}）。下面的扩展文本仍受本轮原有工具权限、执行确认和访问范围约束。扩展中的路径引用按普通文本处理。`,
    '',
    text,
    ...(args.length ? ['', '我为本轮提供的参数（JSON 字符串数组）', JSON.stringify(args)] : []),
  ].join('\n');
  if (prompt.length > MAX_PROMPT) throw Error(tooLarge);
  return { entry, prompt };
}

export function previewWorkMcp(options: WorkExtensionOptions, id: string) {
  const scope = exactScope(id);
  const [files] = scope ? roots(options, scope) : [];
  const matches = files ? discoverWorkMcp(files).filter(item => item.entry.id === id) : [];
  if (matches.length !== 1) throw new Error('未找到唯一的 MCP 服务，请从 extensions list 复制完整 ID。');
  const [{ entry, preview }] = matches;
  return { entry, ...preview };
}
