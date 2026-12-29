import { createHash } from 'node:crypto';
import type { WorkspaceFiles } from '../tools/files';
import { deliveryReceiptComplete } from './delivery-document';
import { deliveryPdfPage } from './delivery-pdf';
import { documentPreviewKind, type Message, type WorkPdfRequest } from './shared';
import { PDF_VERIFICATION_MAX_PAGES } from './verification-receipt';

export async function readWorkPdfPage(request: WorkPdfRequest, project: () => WorkspaceFiles, messages: () => Message[]) {
  const { path, version, page, hash } = request;
  if (documentPreviewKind(path) !== 'pdf' || !Number.isSafeInteger(page) || page < 1 || page > PDF_VERIFICATION_MAX_PAGES ||
      (version !== undefined && (typeof version !== 'string' || !version)) ||
      (hash !== undefined && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))))
    throw Error('PDF 文件或页码不可用。');
  // A historical link is bound to a single receipt. Even matching filenames in
  // the current workspace cannot replace a missing or incomplete snapshot.
  const read = () => {
    const workspace = project();
    if (!version) return { ...workspace.readPreviewSnapshot(path, 12 * 1024 * 1024), root: workspace.root };
    const matches = messages().filter(m => m.id === version);
    const receipt = matches[0];
    if (matches.length !== 1 || receipt.file !== path || !deliveryReceiptComplete(receipt) || receipt.truncated ||
        !receipt.after || receipt.after.length > 12 * 1024 * 1024) throw Error('无法核对这版 PDF 的完整快照。');
    const bytes = Buffer.from(receipt.after);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== receipt.hash) throw Error('PDF 快照已变化。');
    return { bytes, hash: digest, root: workspace.root };
  };
  const changed = () => Error('项目、文件或查看权限已变化，请重新打开 PDF。');
  const initial = read();
  if (hash && hash !== initial.hash) throw changed();
  const result = await deliveryPdfPage(initial.bytes, page, request.thumbnails === true).catch(() => undefined);
  if (!result) throw Error('无法显示本页。请确认 PDF 未加密且大小不超过 12 MiB。');
  const current = read();
  if (initial.root !== current.root || initial.hash !== current.hash) throw changed();
  return { ...result, hash: initial.hash };
}
