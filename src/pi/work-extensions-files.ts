import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { directoryEntries } from '../tools/workspace-directory';

export type WorkExtensionScope = 'work' | 'local';
export type WorkExtensionKind = 'skill' | 'command' | 'role' | 'mcp' | 'hook' | 'plugin';
export type WorkExtensionSupport = 'prompt' | 'declarative' | 'config-preview' | 'inspect-only' | 'disabled' | 'invalid';

export interface WorkExtensionEntry {
  id: string;
  name: string;
  kind: WorkExtensionKind;
  scope: WorkExtensionScope;
  path: string;
  support: WorkExtensionSupport;
  detail?: string;
  revision?: string;
}

export interface WorkExtensionIssue {
  scope: WorkExtensionScope;
  path: string;
  detail: string;
}

export interface WorkExtensionCatalog {
  entries: WorkExtensionEntry[];
  issues: WorkExtensionIssue[];
}

export const CONFIG_LIMIT = 128 * 1024;
export const EXTENSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const DIRECTORY_LIMIT = 128;

export function commandSupport(body: string): Pick<WorkExtensionEntry, 'support' | 'detail'> {
  return /!\s*`/u.test(body)
    ? { support: 'inspect-only', detail: '包含 Shell 插值。可预览原文。' }
    : { support: 'prompt' };
}

export function objectRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export class WorkExtensionFiles {
  readonly scope: WorkExtensionScope;
  readonly root: string;
  private readonly files: WorkspaceFiles;

  constructor(scope: WorkExtensionScope, directory: string, private readonly issues: WorkExtensionIssue[]) {
    this.scope = scope;
    this.root = realpathSync.native(resolve(directory));
    if (!lstatSync(this.root).isDirectory()) throw new Error('请选择有效目录。');
    this.files = new WorkspaceFiles(this.root, { canonicalRoot: true });
  }

  issue(path: string, detail: string) {
    this.issues.push({ scope: this.scope, path, detail });
  }

  /** Only callers with known extension paths may read. No diagnostics quote file contents. */
  read(path: string, limit = CONFIG_LIMIT) {
    try {
      return this.files.readText(path, limit);
    } catch (error) {
      if (!missing(error)) this.issue(path, '无法读取受控范围内的 UTF-8 普通文件，或文件超出容量上限。');
    }
  }

  json(path: string) {
    const file = this.read(path);
    if (!file) return;
    try {
      const parsed = objectRecord(JSON.parse(file.content.replace(/^\uFEFF/u, '')));
      if (parsed) return parsed;
    } catch {
      // Do not expose parser errors, which may quote private settings.
    }
    this.issue(path, 'JSON 配置格式无效。');
  }

  async directory(path: string, maxEntries = DIRECTORY_LIMIT) {
    try {
      if (!lstatSync(join(this.root, path), { throwIfNoEntry: false })) return [];
      const result = await directoryEntries(this.root, path, { maxEntries });
      if (result.truncated) {
        this.issue(path, '目录条目超过发现上限，已跳过此目录。');
        return [];
      }
      return result.entries.filter(({ name, path, kind }) => EXTENSION_NAME.test(kind === 'file'
        ? name.replace(/\.(md|toml|json)$/u, '') : name) && !path.includes('\\'));
    } catch {
      this.issue(path, '无法读取受控范围内的目录。');
      return [];
    }
  }
}
