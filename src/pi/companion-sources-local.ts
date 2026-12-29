import { lstatSync, opendirSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { extractOfficeText } from '../desktop/office-text';
import type { StoredSession } from './catalog';
import type { SourceSample } from './companion-contract';
import { previewPdfDelivery } from './delivery-pdf';
import type { PiHost } from './host';
import { sourceDigest, sourceText, type CheckSource } from './companion-sources-process';

const textFile = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.log', '.json', '.yaml', '.yml', '.rst']);
const officeFile = new Set(['.docx', '.xlsx', '.pptx']);
const blockedName = /^(?:\.|node_modules$|credentials?(?:[._-]|$)|secrets?(?:[._-]|$)|id_(?:dsa|ecdsa|ed25519|rsa)(?:[._-]|$))/i;
const maxEntries = 1000;
const maxSamples = 10;
const maxAttempts = 18;

function inside(root: string, child: string) {
  const suffix = relative(root, child);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

export function sourceDirectory(path: string, dataRoot: string): BigIntStats {
  try {
    const entry = lstatSync(path, { bigint: true });
    if (inside(dataRoot, path) || !entry.isDirectory() || realpathSync.native(path) !== path)
      throw Error('invalid directory');
    return entry;
  } catch {
    throw Error('这个目录不可用、已移除或读取权限已变化，请重新选择。');
  }
}

export function sourceDirectoryIdentity(entry: BigIntStats): string {
  return [entry.dev, entry.ino, entry.birthtimeNs].join(':');
}

type FileCandidate = { path: string; relativePath: string; extension: string; stat: BigIntStats; limit: number };

function scanDirectory(root: string, dataRoot: string, rootDevice: bigint, check: CheckSource, work: boolean): FileCandidate[] {
  const queue = [root];
  const found: FileCandidate[] = [];
  let remaining = maxEntries;
  for (let index = 0; index < queue.length && remaining > 0; index++) {
    check();
    const dir = queue[index];
    let opened;
    try {
      const stat = lstatSync(dir, { bigint: true });
      if (!stat.isDirectory() || stat.dev !== rootDevice || realpathSync.native(dir) !== dir) continue;
      opened = opendirSync(dir);
    } catch {
      if (dir === root) throw Error('无法读取获准目录，请核对目录的本机访问权限。');
      continue;
    }
    try {
      for (let item = opened.readSync(); item && remaining > 0; item = opened.readSync()) {
        remaining--;
        if (blockedName.test(item.name) || /[\u0000-\u001f\u007f]/u.test(item.name) || item.isSymbolicLink()) continue;
        const path = join(dir, item.name);
        if (inside(dataRoot, path)) continue;
        if (item.isDirectory()) {
          queue.push(path);
          continue;
        }
        if (!item.isFile()) continue;
        const extension = extname(item.name).toLowerCase();
        if (work && ['.log', '.json', '.yaml', '.yml'].includes(extension)) continue;
        const limit = textFile.has(extension) ? 256 * 1024
          : officeFile.has(extension) || extension === '.pdf' ? 4 * 1024 * 1024 : 0;
        if (!limit) continue;
        try {
          const stat = lstatSync(path, { bigint: true });
          if (stat.isFile() && stat.dev === rootDevice && stat.nlink === 1n && stat.size > 0n && stat.size <= limit)
            found.push({ path, relativePath: relative(root, path), extension, stat, limit });
        } catch { /* An individual entry may disappear while its directory is being read. */ }
      }
    } finally {
      opened.closeSync();
    }
    check();
  }
  return found.sort((a, b) => Number(b.stat.mtimeNs - a.stat.mtimeNs) || a.relativePath.localeCompare(b.relativePath));
}

function sameFile(path: string, original: BigIntStats) {
  const current = lstatSync(path, { bigint: true });
  return current.isFile() && current.nlink === 1n && current.dev === original.dev && current.ino === original.ino &&
    current.size === original.size && current.mtimeNs === original.mtimeNs && current.ctimeNs === original.ctimeNs;
}

async function fileText(candidate: FileCandidate, bytes: Buffer): Promise<string> {
  if (candidate.extension === '.pdf') {
    const { pages } = await previewPdfDelivery(bytes);
    return pages.map((page) => page.text).join('\n\n');
  }
  if (officeFile.has(candidate.extension)) return extractOfficeText(candidate.extension, bytes, true).text;
  if (bytes.includes(0)) return '';
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// File identity belongs to the local one-turn preview, never to a persisted sample or the renderer.
const fileChecks = new WeakMap<SourceSample, () => boolean>();

export function fileCurrent(sample: SourceSample) {
  return fileChecks.get(sample);
}

export async function readCompanionFiles(
  root: string, dataRoot: string, identity: BigIntStats, check: CheckSource, signal: AbortSignal,
  kind: 'files' | 'work' = 'files',
): Promise<SourceSample[]> {
  const current = () => {
    check();
    if (sourceDirectoryIdentity(sourceDirectory(root, dataRoot)) !== sourceDirectoryIdentity(identity))
      throw Error('获准目录已被替换，请重新选择。');
  };
  current();
  const candidates = scanDirectory(root, dataRoot, identity.dev, current, kind === 'work');
  const workspace = new WorkspaceFiles(root, { canonicalRoot: true });
  const samples: SourceSample[] = [];
  let skipped = 0;
  let remainingBytes = 12 * 1024 * 1024;
  for (const candidate of candidates.slice(0, maxAttempts)) {
    // Let a pending pause or scope edit take effect between synchronous filesystem reads.
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    current();
    if (candidate.stat.size > remainingBytes) continue;
    remainingBytes -= Number(candidate.stat.size);
    let text: string;
    try {
      if (!sameFile(candidate.path, candidate.stat)) continue;
      const bytes = workspace.readPreviewBytes(candidate.relativePath, candidate.limit);
      current();
      text = sourceText(await fileText(candidate, bytes), 6_000);
      if (!sameFile(candidate.path, candidate.stat)) continue;
    } catch {
      current();
      skipped++;
      continue;
    }
    current();
    if (!text) continue;
    const sample: SourceSample = {
      kind, key: sourceDigest(kind === 'work' ? 'work-file' : 'files', root, candidate.relativePath),
      ...(kind === 'work' && { scene: 'work' }),
      title: sourceText(candidate.relativePath, 180) || '本地文件', text, at: Number(candidate.stat.mtimeMs),
      categories: ['apps', 'chat'],
    };
    fileChecks.set(sample, () => {
      try {
        return realpathSync.native(candidate.path) === candidate.path && sameFile(candidate.path, candidate.stat);
      } catch {
        return false;
      }
    });
    samples.push(sample);
    if (samples.length === maxSamples) break;
  }
  current();
  if (!samples.length && skipped) throw Error('无法提取获准目录内的资料正文，请检查文件权限、编码或文档状态。');
  return samples;
}

function ordinaryWork(s: StoredSession) {
  return s.kind === 'chat' && !s.archived && !s.temporary && !s.privateAssignmentHistory &&
    !s.parentId && !s.isChild && !s.taskId && !s.projectDiagnosis && !s.managed && !s.delegationRoot;
}

export function companionWorkSessions(host: PiHost, workspace: string, visible?: (id: string) => boolean) {
  return [...host.catalog.sessions.values()].filter((s) =>
    s.workspace === workspace && ordinaryWork(s) && (visible?.(s.id) ?? true),
  );
}

export function readCompanionWork(
  host: PiHost, workspace: string, sessions: StoredSession[], check: CheckSource,
): SourceSample[] {
  const states: Record<StoredSession['status'], string> = {
    idle: '空闲', starting: '准备运行', running: '运行中', waiting: '等待处理', interrupted: '已中断', failed: '执行失败',
  };
  return sessions.sort((a, b) => b.updated - a.updated).slice(0, maxSamples).map((session): SourceSample => {
    check();
    const failure = host.catalog.effects.pending(session.id)
      .find((item) => item.target === 'run_shell' && host.catalog.effects.completedBuild(session, item.id));
    const label = 'Work 项目 · ' + sourceText(basename(workspace), 140);
    const error = sourceText(session.error, 1200);
    return {
      kind: 'work', key: sourceDigest('work', workspace, session.id), title: sourceText(session.title, 160) || label,
      text: [label, '会话状态 · ' + states[session.status], failure && '已有明确记录的构建错误，等待复核。', error]
        .filter(Boolean).join('\n'),
      at: failure?.at ?? session.updated, categories: ['apps'], scene: 'work',
      ...(failure && { priority:'important', validUntil:failure.at + 86_400_000 }),
    };
  });
}
