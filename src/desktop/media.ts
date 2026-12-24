import { extname } from 'node:path';

export function rasterMime(path: string, bytes: Buffer): string {
  const prefix = bytes.subarray(0, 12);
  const starts = (...a: number[]) => prefix.subarray(0, a.length).equals(Buffer.from(a));
  const ascii = (s: string, at = 0) => prefix.toString('latin1', at, at + s.length) === s;
  switch (extname(path).toLowerCase()) {
    case '.png': if (starts(137,80,78,71,13,10,26,10)) return 'image/png'; break;
    case '.jpeg': case '.jpg': if (starts(255,216,255)) return 'image/jpeg'; break;
    case '.gif': if (ascii('GIF87a') || ascii('GIF89a')) return 'image/gif'; break;
    case '.webp': if (ascii('RIFF') && ascii('WEBP',8)) return 'image/webp'; break;
    case '.bmp': if (ascii('BM')) return 'image/bmp'; break;
    case '.ico': if (starts(0,0,1,0)) return 'image/x-icon'; break;
  }
  throw new Error('文件内容与支持的图像格式不匹配');
}
