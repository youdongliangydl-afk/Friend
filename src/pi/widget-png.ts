// Bound memory before calling Chromium's native decoder. Re-encode after decoding
// so clipboard/files never contain arbitrary trailing bytes from an opaque frame.
export function widgetPNG(value: unknown) {
  const prefix = 'data:image/png;base64,';
  if (typeof value !== 'string' || value.length > 24_000_000 || !value.startsWith(prefix))
    throw Error('无效的图片');
  const bytes = Buffer.from(value.slice(prefix.length), 'base64');
  if (bytes.length < 45 || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452')
    throw Error('无效的 PNG');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000)
    throw Error('图片尺寸过大');
  return bytes;
}
