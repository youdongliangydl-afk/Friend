// Match the desktop rasterMime allowlist. This hint only chooses a reader.
// The host still verifies the session, workspace, file identity, size and signature.
export function workImagePath(path: string, version?: string) {
  return !version && /\.(?:png|jpe?g|gif|webp|bmp|ico)$/i.test(path);
}

// IPC errors can contain a native method, OS code, full path or stack trace.
// Only publish known categories, never the raw message or a stripped suffix.
export function workFileError(reason: unknown, kind: 'file' | 'image' | 'directory' = 'file') {
  const text = reason instanceof Error ? reason.message : String(reason);
  if (/文件超过 \d+ MiB/.test(text)) return '文件较大，超过工作台的预览大小限制。';
  if (/只支持 UTF-8 文本文件/.test(text)) return '工作台暂不支持预览这种文件。文本文件请使用 UTF-8 编码。';
  if (/图像格式不匹配/.test(text)) return '无法预览图片，请检查文件格式和扩展名是否一致。';
  if (/图片已更新/.test(text)) return '图片已更新，请重新生成预览。';
  if (/读取时发生变化|工作区目录已变化/.test(text)) return '文件或目录已变化，请重新打开项目文件。';
  if (/符号链接|其他硬链接|超出受控|相对路径|权限|EACCES|EPERM/.test(text))
    return '无法安全读取此项目内容。请检查文件位置和访问权限。';
  if (kind === 'directory') return '无法读取项目目录，请检查目录位置和访问权限。';
  if (kind === 'image') return '无法预览图片，请检查文件是否完整且可以访问。';
  return '无法预览此文件，请检查文件是否仍在项目中且可以访问。';
}
