import { randomUUID } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import type { NativeImage } from 'electron';

export type WallpaperOptions = { x: number; y: number; token: string };
type WallpaperImage = WallpaperOptions & { width: number; height: number; dataUrl: string };
export type WallpaperState = { current: WallpaperImage | null; draft: WallpaperImage | null };
type Operation = 'get' | 'pick' | 'save' | 'remove';

type ImageDecoder = { createFromBuffer: (bytes: Buffer) => NativeImage };

const minWidth = 1024,
  minHeight = 576;
const maxFileBytes = 24 * 1024 * 1024;
const maxPixels = 36_000_000;
const maxDimension = 8192;
const maxStoredDimension = 4096;
const maxStoredBytes = 12 * 1024 * 1024;
const jpegPrefix = 'data:image/jpeg;base64,';

function dimensions(bytes: Buffer, ext: string): { width: number; height: number } {
  if (
    ext === '.png' &&
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if ((ext === '.jpg' || ext === '.jpeg') && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // Find a JPEG frame header before scan data. Bounds are checked before native decoding.
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at++] === 0xff) {
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++];
      if (marker === 0xd9 || marker === 0xda || at + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(at);
      if (length < 2 || at + length > bytes.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) &&
        length >= 8
      ) {
        return { width: bytes.readUInt16BE(at + 5), height: bytes.readUInt16BE(at + 3) };
      }
      at += length;
    }
  }
  throw Error('图片格式无效，请选择 PNG 或 JPG 图片。');
}

function readBounded(path: string, limit: number): Buffer {
  // Do not follow symlinks or block on special devices selected in the file dialog.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error('图片文件无效或过大。');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw Error('图片文件在读取期间发生变化。');
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function validateDimensions(width: number, height: number) {
  if (width < minWidth || height < minHeight) throw Error('图片分辨率至少为 1024 × 576。');
  if (width > maxDimension || height > maxDimension || width * height > maxPixels)
    throw Error('图片分辨率过大，请缩小后重试。');
}

function imageFromPath(path: string, nativeImage: ImageDecoder): WallpaperImage {
  let bytes: Buffer;
  try {
    bytes = readBounded(path, maxFileBytes);
  } catch {
    throw Error('无法读取本地图片，请选择不超过 24 MB 的普通图片文件。');
  }
  const info = dimensions(bytes, extname(path).toLowerCase());
  validateDimensions(info.width, info.height);
  let image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) throw Error('图片无法解码，请选择其他图片。');
  const original = image.getSize();
  validateDimensions(original.width, original.height);
  const scale = Math.min(1, maxStoredDimension / Math.max(original.width, original.height));
  if (scale < 1)
    image = image.resize({
      width: Math.round(original.width * scale),
      height: Math.round(original.height * scale),
      quality: 'best',
    });
  const { width, height } = image.getSize();
  const encoded = image.toJPEG(88);
  if (!encoded.length || encoded.length > maxStoredBytes) throw Error('无法保存此图片，请选择较小的图片。');
  return {
    token: randomUUID(),
    width,
    height,
    x: 50,
    y: 50,
    dataUrl: jpegPrefix + encoded.toString('base64'),
  };
}

function validPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function storedImage(value: unknown): WallpaperImage | null {
  if (!value || typeof value !== 'object') return null;
  const image = value as WallpaperImage;
  if (
    typeof image.token !== 'string' ||
    !/^[a-f\d-]{36}$/i.test(image.token) ||
    !validPosition(image.x) ||
    !validPosition(image.y) ||
    !Number.isInteger(image.width) ||
    !Number.isInteger(image.height) ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.width > maxStoredDimension ||
    image.height > maxStoredDimension ||
    typeof image.dataUrl !== 'string' ||
    !image.dataUrl.startsWith(jpegPrefix)
  )
    return null;
  const payload = image.dataUrl.slice(jpegPrefix.length);
  if (payload.length > Math.ceil(maxStoredBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload))
    return null;
  const info = dimensions(Buffer.from(payload, 'base64'), '.jpg');
  if (info.width !== image.width || info.height !== image.height) return null;
  // Only return expected fields, even if the persisted file contains extras.
  const { token, x, y, width, height, dataUrl } = image;
  return { token, x, y, width, height, dataUrl };
}

export function createWallpaperService(
  root: string,
  nativeImage: ImageDecoder,
  choose: () => Promise<string | undefined>,
) {
  const directory = join(root, 'wallpaper');
  const file = join(directory, 'image.json');
  let current: WallpaperImage | null = null;
  let draft: WallpaperImage | null = null;
  function ensureDirectory() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw Error('壁纸保存目录无效。');
  }
  try {
    ensureDirectory();
    current = storedImage(
      JSON.parse(readBounded(file, Math.ceil(maxStoredBytes / 3) * 4 + 1024).toString('utf8')),
    );
  } catch {
    // An absent or damaged image must never prevent the application from opening.
  }
  const state = (): WallpaperState => ({ current, draft });
  async function dispatch(op: Operation, patch?: WallpaperOptions): Promise<WallpaperState> {
    if (op === 'get') draft = null;
    else if (op === 'pick') {
      draft = null;
      const path = await choose();
      if (path) draft = imageFromPath(path, nativeImage);
    } else if (op === 'save') {
      const image = draft ?? current;
      if (
        !image ||
        !patch ||
        patch.token !== image.token ||
        !validPosition(patch.x) ||
        !validPosition(patch.y)
      )
        throw Error('壁纸位置无效，请重新选择图片。');
      const next = { ...image, x: patch.x, y: patch.y };
      try {
        ensureDirectory();
      } catch {
        throw Error('无法保存壁纸，请重试。');
      }
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, file);
      } catch {
        try {
          rmSync(temporary, { force: true });
        } catch {}
        throw Error('无法保存壁纸，请重试。');
      }
      current = next;
      draft = null;
    } else if (op === 'remove') {
      try {
        ensureDirectory();
        rmSync(file, { force: true });
      } catch {
        throw Error('无法清除壁纸，请重试。');
      }
      current = null;
      draft = null;
    } else throw Error('未知壁纸操作。');
    return state();
  }
  let queue: Promise<unknown> = Promise.resolve();
  return {
    handle(op: Operation = 'get', patch?: WallpaperOptions): Promise<WallpaperState> {
      // Serialize pick/save/get so canceling a pending chooser cannot overwrite a newer state.
      const result = queue.then(() => dispatch(op, patch));
      queue = result.catch(() => {});
      return result;
    },
  };
}
