import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PiHost } from './host';
import { addModelSecrets } from './session-secrets';

export const maxDataBytes = 64 * 1024 * 1024;

export function within(directory: string, target: string) {
  const part = relative(directory, target);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

export function safeDirectory(path: string) {
  return lstatSync(path).isDirectory() && realpathSync.native(path) === path;
}

export function writeNewFile(path: string, data: string, limit = maxDataBytes) {
  if (Buffer.byteLength(data) > limit) throw Error('文件超过 64 MB，请缩小导出范围。');
  const fd = openSync(path, 'wx', 0o600);
  let complete = false;
  try {
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
    complete = true;
  } finally {
    const entry = fstatSync(fd);
    closeSync(fd);
    if (!complete) {
      const output = lstatSync(path, { throwIfNoEntry: false });
      if (output?.dev === entry.dev && output.ino === entry.ino) unlinkSync(path);
    }
  }
}

export function saveDataFile(root: string, path: string, data: string) {
  if (!isAbsolute(path) || resolve(path) !== path) throw Error('文件位置无效。');
  const directory = realpathSync.native(dirname(path));
  if (!statSync(directory).isDirectory() || within(realpathSync.native(root), directory))
    throw Error('请选择 Friend 资料目录以外的位置。');
  try {
    writeNewFile(join(directory, basename(path)), data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw Error('该文件已存在，请选择新的文件名。');
    throw error;
  }
}

export function loadDataFile(root: string, path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || within(realpathSync.native(root), realpathSync.native(path)))
    throw Error('备份文件位置无效。');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.size > maxDataBytes) throw Error('请选择有效的 Friend 备份文件（最大 64 MB）。');
    const data = readFileSync(fd, 'utf8');
    const latest = fstatSync(fd);
    if (latest.size !== entry.size || latest.mtimeMs !== entry.mtimeMs || Buffer.byteLength(data) > maxDataBytes)
      throw Error('备份文件已变化，请重新选择。');
    return data;
  } finally {
    closeSync(fd);
  }
}

export function portableText(host: Pick<PiHost, 'config'>) {
  const keys = new Set<string>();
  for (const profile of host.config.get().profiles) {
    try {
      addModelSecrets(keys, host.config.model(profile.id));
    } catch {
      // A locked or removed profile cannot provide plaintext credentials.
    }
  }
  const webKey = host.config.web().apiKey;
  if (webKey) keys.add(webKey);
  return (value: string) => {
    for (const key of keys) value = value.split(key).join('[已脱敏]');
    return value
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏]')
      .replace(/\b(?:(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '[已脱敏]')
      .replace(/\b(Bearer|Basic)\s+\S{6,}/gi, '$1 [已脱敏]')
      .replace(/(\b(?:api[ _-]?key|(?:access[ _-]?|refresh[ _-]?)token|authorization|secret|password|passwd|pwd|cookie)\b|密码|口令|密钥|凭据)(["']?\s*[:=：]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/giu, '$1$2[已脱敏]')
      .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[已脱敏]@')
      .replace(/([?&](?:key|token|signature|credential|api_key|access_token|x-amz-signature)=)[^&\s"'<>]+/gi, '$1[已脱敏]');
  };
}

export type Redact = ReturnType<typeof portableText>;
export const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
export const textValue = (value: unknown): value is string => typeof value === 'string';
export const itemId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export function rows<T>(value: unknown, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 100_000) throw Error('备份包含无效的数据列表。');
  return value.map(read);
}
export function invalidBackup(): never {
  throw Error('备份格式无效或版本不受支持。');
}
