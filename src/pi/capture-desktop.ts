import { clipboard, nativeImage, shell, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { MAX_MATERIAL_BYTES } from '../contracts';
import { longPasteDecision } from './long-paste';
import { plainTextAttachmentError } from '../desktop/composer-materials';
import type { WorkspaceFiles } from '../tools/files';
import type { PiHost } from './host';
import { isMaterialRef } from './durable-materials';
import type { DraftAttachmentStore } from './draft-attachments';
import { boundedRegion, validatePicture, type CaptureCache, type CaptureRegion } from './capture-cache';

async function systemRegion() {
  if (process.platform !== 'darwin') throw Error('系统区域截图仅适用于 macOS。');
  const folder = mkdtempSync(join(tmpdir(), 'friend-region-'));
  const path = join(folder, 'capture.png');
  try {
    try {
      // Interactive selection only. The user controls whether and what to capture.
      await promisify(execFile)('/usr/sbin/screencapture', ['-i', '-x', '-t', 'png', path], {
        timeout: 120000,
      });
    } catch (error) {
      const e = error as { code?: number; stderr?: string };
      if (e.code === 1 && !e.stderr?.trim()) return;
      throw Error('系统截图未完成。请检查录屏权限，或改用窗口区域截图。');
    }
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return;
    if (!file.isFile() || file.size > MAX_MATERIAL_BYTES) throw Error('截图超过 10 MiB，请缩小范围。');
    return readFileSync(path);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
type Register = (name: string, fn: (...args: any[]) => unknown) => void;
export function pastePicture(cache: CaptureCache, attachments: DraftAttachmentStore, id: string, data: Uint8Array, mime: string) {
  if (!(data instanceof Uint8Array) || data.length > MAX_MATERIAL_BYTES)
    throw Error('每张图片最多 10 MiB。');
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  validatePicture(bytes, mime);
  if ((mime === 'image/png' || mime === 'image/jpeg') && nativeImage.createFromBuffer(bytes).isEmpty())
    throw Error('无法识别这张图片。');
  const path = cache.add(id, bytes, mime, '粘贴图片');
  attachments.remember(id, [path]);
  return path;
}
export function registerCaptures(
  on: Register,
  cache: CaptureCache,
  draftAttachments: DraftAttachmentStore,
  main: () => BrowserWindow,
  host: PiHost,
  userSession: (id: string) => string,
  project: (id: string) => WorkspaceFiles,
  overlayDraftFiles?: (owner: string) => readonly string[],
) {
  function ready(id: string) {
    if (host.catalog.get(userSession(id)).archived) throw Error('请先恢复会话。');
  }
  function remember(id: string, path: string) {
    draftAttachments.remember(id,[path]);
    return path;
  }
  let selecting = false;
  on('captureRegion', async (id: string, area: CaptureRegion | 'system') => {
    ready(id);
    if (selecting) throw Error('请先完成当前截图。');
    const token = host.draftMaterials.scope(host.catalog.get(id),true);
    selecting = true;
    try {
      const window = main();
      const { width, height } = window.getContentBounds();
      const bytes =
        area === 'system'
          ? await systemRegion()
          : (await window.webContents.capturePage(boundedRegion(area, width, height))).toPNG();
      if (!bytes) return;
      ready(id);
      if (window.isDestroyed() || host.draftMaterials.scope(host.catalog.get(id)) !== token) return;
      const path = cache.add(id, bytes, 'image/png', '截图', area === 'system' ? 'system' : 'app');
      if (cache.copy) clipboard.writeImage(nativeImage.createFromBuffer(bytes));
      return remember(id,path);
    } finally {
      selecting = false;
    }
  });
  on('pasteImage', (id: string, data: Uint8Array, mime: string) => {
    ready(id);
    return pastePicture(cache, draftAttachments, id, data, mime);
  });
  on('pasteText', (id: string, text: string) => {
    ready(id);
    if (typeof text !== 'string') throw Error('粘贴文本无效。');
    const decision = longPasteDecision(text);
    if (decision === 'inline') throw Error('这段文本无需转为附件。');
    if (decision === 'too-large') throw Error('粘贴文本超过 96 KiB，未加入对话。');
    const textError = plainTextAttachmentError(text);
    if (textError) throw Error(textError);
    return remember(id,cache.addText(id, text));
  });
  on('attachmentImage', (id: string, path: string) => {
    ready(id);
    if (typeof path !== 'string' || !path || path.length > 4096 || !/[.](png|jpe?g|gif|webp)$/i.test(path))
      throw Error('暂不支持预览该附件。');
    if (isMaterialRef(path)) {
      const [item] = host.draftMaterials.open(host.catalog.get(id),[path]);
      if (item.kind !== 'image') throw Error('无法预览这张图片。');
      return 'data:' + item.image.mediaType + ';base64,' + item.image.data;
    }
    const absolute = isAbsolute(path);
    if (absolute && !host.selectionCurrent?.(id,path)) throw Error('请重新选择图片。');
    const file = absolute ? path : project(id).target(path);
    const [item] = host.materials.freeze([file], {
      filesOnly: true,
      requireCanonical: !absolute,
      excludedDirectories: [join(host.root, 'matters')],
    });
    if (item.kind !== 'image' || (absolute && !host.selectionCurrent?.(id,path))) throw Error('无法预览这张图片。');
    return 'data:' + item.image.mediaType + ';base64,' + item.image.data;
  });
  const visible = (id: string) => {
    try { ready(id); return true; } catch { return false; }
  };
  on('syncCaptures', (drafts: Record<string, string[]>) => {
    const clean = Object.fromEntries(
      Object.entries(drafts).filter(([id, paths]) => host.catalog.sessions.has(id) && Array.isArray(paths)),
    );
    const allowed = Object.fromEntries(Object.entries(clean).filter(([id]) => visible(id)));
    if (overlayDraftFiles) {
      for (const session of host.catalog.sessions.values()) {
        if (session.kind !== 'assistant' || session.archived) continue;
        const paths = overlayDraftFiles(session.id);
        if (paths.length) {
          clean[session.id] = [...(clean[session.id] ?? []), ...paths];
          allowed[session.id] = [...(allowed[session.id] ?? []), ...paths];
        }
      }
    }
    // A consumed/removed draft must not leave a reusable external-file authorization behind.
    const result = cache.sync(draftAttachments.verify(allowed));
    draftAttachments.retain(clean);
    for (const [id, paths] of Object.entries(result)) result[id] = paths.filter(path => drafts[id]?.includes(path));
    return result;
  });
  on('verifyDraftAttachments', (drafts: Record<string, unknown>) => {
    const candidates = Object.fromEntries(
      Object.entries(drafts).filter(
        ([id, paths]) => visible(id) && Array.isArray(paths),
      ),
    );
    const verified = draftAttachments.verify(candidates);
    for (const [id, paths] of Object.entries(verified)) {
      verified[id] = paths.filter(path => dirname(path) !== join(host.root,'captures') || cache.owns(id,path));
    }
    return verified;
  });
  on('captureInfo', () => cache.info());
  on('captureClean', () => cache.clean(true));
  on('captureCopy', (enabled: boolean) => cache.setCopy(enabled));
  on('openCaptures', async () => {
    if (await shell.openPath(cache.directory())) throw Error('无法打开截图文件夹。');
  });
}
