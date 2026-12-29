import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
export { canArchiveStorageSession } from './shared';

export const storageCategories = ['conversations', 'cache', 'files', 'browser', 'other'] as const;
export type StorageCategory = (typeof storageCategories)[number];

export interface StorageReport {
  calculatedAt: number;
  durationMs: number;
  totalBytes: number;
  categories: Record<StorageCategory, number>;
  details: Record<StorageCategory, { name: string; bytes: number; count: number }[]>;
  previewBytes?: number;
  sessionBytes: Record<string, number>;
  fileCount: number;
  skippedLinks: number;
  skippedSpecial: number;
  errorCount: number;
  errors: string[];
}

function categoryOf(path: string[]): StorageCategory {
  const [top, child] = path;
  if (top === 'pi-sessions') return 'conversations';
  if (top === 'staging' || top === 'captures') return 'cache';
  if (top === 'workspaces' || top === 'matters') return 'files';
  if (top === 'chromium' || (top === 'pi-settings' && child === 'browser-settings.json')) return 'browser';
  return 'other';
}

function detailName([top, child]: string[]) {
  if (top === 'pi-sessions') return '会话目录';
  if (top === 'staging') return '附件暂存';
  if (top === 'captures') return '截图与粘贴内容';
  if (top === 'workspaces') return '临时工作区';
  if (top === 'matters') return '事项资料';
  if (top === 'chromium') return '应用浏览环境';
  if (top === 'pi-settings') return child === 'browser-settings.json' ? '浏览器偏好' : '应用设置';
  if (/\.sqlite(?:-wal|-shm)?$/.test(top)) return '数据库与日志';
  return '其他应用文件';
}

/** Sum apparent file lengths under the canonical app root. No transcript/file contents
 * are opened. Symlinks, mounted volumes and special files are excluded. A report is
 * a point-in-time estimate because Chromium and Pi may still be writing. */
export async function scanStorage(root: string): Promise<StorageReport> {
  const started = Date.now();
  root = resolve(root);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || (await realpath(root)) !== root) throw Error('应用数据目录无效');
  const categories: StorageReport['categories'] = {
    conversations: 0,
    cache: 0,
    files: 0,
    browser: 0,
    other: 0,
  };
  const details: StorageReport['details'] = { conversations:[], cache:[], files:[], browser:[], other:[] };
  const sessionBytes: StorageReport['sessionBytes'] = {};
  const errors: string[] = [];
  let fileCount = 0,
    skippedLinks = 0,
    skippedSpecial = 0,
    errorCount = 0;
  const error = (path: string[], value: unknown) => {
    errorCount++;
    if (errors.length < 5) {
      const code = (value as NodeJS.ErrnoException | undefined)?.code || '无法读取';
      errors.push(`${path.join('/') || '应用数据目录'} (${code})`);
    }
  };
  const pending: string[][] = [[]];
  while (pending.length) {
    const parts = pending.pop()!;
    const directory = join(root, ...parts);
    try {
      const stat = await lstat(directory);
      if (stat.isSymbolicLink()) {
        skippedLinks++;
        continue;
      }
      if (!stat.isDirectory() || stat.dev !== rootStat.dev) {
        skippedSpecial++;
        continue;
      }
      // Recheck directories before opening them, including ancestors of the entry.
      if ((await realpath(directory)) !== directory) {
        skippedLinks++;
        continue;
      }
      const entries = await opendir(directory);
      for await (const entry of entries) {
        const path = [...parts, entry.name];
        try {
          const absolute = join(root, ...path);
          if (entry.isSymbolicLink()) {
            skippedLinks++;
            continue;
          }
          const info = await lstat(absolute);
          if (info.isSymbolicLink()) {
            skippedLinks++;
          } else if (info.dev !== rootStat.dev) {
            skippedSpecial++;
          } else if (info.isDirectory()) {
            pending.push(path);
          } else if (info.isFile()) {
            // Do not count an entry if an ancestor was exchanged for a link mid-scan.
            if ((await realpath(absolute)) !== absolute) {
              skippedLinks++;
              continue;
            }
            const category = categoryOf(path);
            categories[category] += info.size;
            const name = detailName(path);
            let item = details[category].find(entry => entry.name === name);
            if (!item) {
              item = { name, bytes:0, count:0 };
              details[category].push(item);
            }
            item.bytes += info.size;
            item.count++;
            fileCount++;
            const id = path[1];
            if (path[0] === 'pi-sessions' && path.length > 2 && /^[0-9a-f-]{36}$/i.test(id))
              sessionBytes[id] = (sessionBytes[id] || 0) + info.size;
          } else {
            skippedSpecial++;
          }
        } catch (value) {
          error(path, value);
        }
      }
    } catch (value) {
      error(parts, value);
    }
  }
  for (const list of Object.values(details)) list.sort((a,b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const calculatedAt = Date.now();
  return {
    calculatedAt,
    durationMs: calculatedAt - started,
    totalBytes: Object.values(categories).reduce((sum, bytes) => sum + bytes, 0),
    categories,
    details,
    sessionBytes,
    fileCount,
    skippedLinks,
    skippedSpecial,
    errorCount,
    errors,
  };
}

// Only the application's HTTP cache is reconstructible. Never use the filesystem
// report to guess which files in a live Chromium profile may be removed.
export class PreviewCache {
  private cleaning = false;
  constructor(private readonly cache: {
    getCacheSize(): Promise<number>;
    clearCache(): Promise<void>;
  }) {}

  async measure() {
    const bytes = await this.cache.getCacheSize();
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error('无法统计网页预览缓存。');
    return bytes;
  }

  async clear(expected: number) {
    if (this.cleaning) throw Error('正在清理网页预览缓存。');
    if (!Number.isSafeInteger(expected) || expected <= 0) throw Error('请重新统计网页预览缓存。');
    this.cleaning = true;
    try {
      if (await this.measure() !== expected) throw Error('缓存占用已变化，请重新统计后确认。');
      await this.cache.clearCache();
    } finally {
      this.cleaning = false;
    }
  }
}
