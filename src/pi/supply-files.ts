import { realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { validDraftAttachmentPath } from './draft-attachments';
import { safeReadTargetPath } from './shared';

export function supplyInputs(workspace: string, names: readonly string[], sources: readonly string[],
  selected: (file: string) => boolean, current: () => boolean): void {
  if (!names.length || names.length > 8 || names.length !== sources.length || !sources.every(validDraftAttachmentPath))
    throw Error('请选齐所需的本地文件，每次最多 8 份。');
  const check = () => {
    if (!current()) throw Error('补件请求已变化，请重新核对。');
    if (!sources.every(selected)) throw Error('附件已变化或未获授权，请重新选择。');
  };
  check();
  const used = new Set<string>();
  let total = 0;
  const entries = names.map(path => {
    if (!safeReadTargetPath(path) || path.includes('\\') || path.split('/').some(s => !s || s.startsWith('.')))
      throw Error('请在原项目中核对文件位置。');
    const matches = sources.filter(source => basename(source).normalize('NFC') === basename(path).normalize('NFC'));
    const source = matches[0];
    if (matches.length !== 1 || used.has(source)) throw Error('文件名需要与缺少的资料一一对应。');
    used.add(source);
    if (realpathSync.native(source).normalize('NFC') !== source.normalize('NFC'))
      throw Error('请选择真实文件，不能通过符号链接补件。');
    const bytes = new WorkspaceFiles(dirname(source), { canonicalRoot:true }).readPreviewBytes(basename(source));
    total += bytes.length;
    if (total > 32 * 1024 * 1024) throw Error('补件总量超过 32 MiB，请在原项目中补齐。');
    return { path, bytes };
  });
  new WorkspaceFiles(workspace, { canonicalRoot:true }).createInputs(entries, check);
}
