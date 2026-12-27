import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { validDraftAttachmentPath } from './draft-attachments';
import { safeReadTargetPath } from './shared';

// A basename can identify only one source and one missing slot. On a
// case-insensitive volume names differing only by case can alias each other.
export function distinctSupplyNames(paths: readonly string[]) {
  return new Set(paths.map(path => basename(path).normalize('NFC').toLowerCase())).size === paths.length;
}

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(path).normalize('NFC') !== path.normalize('NFC'))
    throw Error('请选择真实的普通文件，不能通过链接补件。');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function supplyInputs(workspace: string, names: readonly string[], sources: readonly string[],
  selected: (file: string) => boolean, current: () => boolean): void {
  if (!names.length || names.length > 8 || names.length !== sources.length || !sources.every(validDraftAttachmentPath))
    throw Error('请选齐所需的本地文件，每次最多 8 份。');
  if (!distinctSupplyNames(names) || !distinctSupplyNames(sources))
    throw Error('有多份同名资料，无法唯一匹配。请先核对原项目中的文件位置。');
  const stamps = new Map<string, string>();
  const check = () => {
    if (!current()) throw Error('补件请求已变化，请重新核对。');
    if (!sources.every(selected)) throw Error('附件已变化或未获授权，请重新选择。');
    for (const [path, stamp] of stamps)
      if (fileStamp(path) !== stamp) throw Error('附件已变化，请重新选择。');
  };
  check();
  let total = 0;
  const entries = names.map(path => {
    if (!safeReadTargetPath(path) || path.includes('\\') || path.split('/').some(s => !s || s.startsWith('.')))
      throw Error('请在原项目中核对文件位置。');
    const matches = sources.filter(source => basename(source).normalize('NFC') === basename(path).normalize('NFC'));
    const source = matches[0];
    if (matches.length !== 1) throw Error('文件名需要与缺少的资料一一对应。');
    stamps.set(source, fileStamp(source));
    const bytes = new WorkspaceFiles(dirname(source), { canonicalRoot:true }).readPreviewBytes(basename(source));
    total += bytes.length;
    if (total > 32 * 1024 * 1024) throw Error('补件总量超过 32 MiB，请在原项目中补齐。');
    return { path, bytes };
  });
  new WorkspaceFiles(workspace, { canonicalRoot:true }).createInputs(entries, check);
}
