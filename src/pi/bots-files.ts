import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BotContent, BotFile, BotGroup } from './bots-contract';
import {
  botSourceLimit, fileFormat, fileName, nameKey, renderBotContent, validateBotContent, validateReferenceText,
} from './bots-files-format';

type BotDirectory = { path: string; identity: BigIntStats; parent?: BotDirectory };
type StoredVersion = { schema: 1; file: BotFile; source: BotContent };
type Reference = { name: string; text: string };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const metadataName = 'metadata.json';
const artifactLimit = 1024 * 1024;
const referenceCount = 16;
const referenceBudget = 192 * 1024;
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

function checkedId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('Bots 标识无效');
  return value;
}

function sameEntry(first: BigIntStats, second: BigIntStats) {
  return first.dev === second.dev && first.ino === second.ino;
}

function assertDirectory(directory: BotDirectory): void {
  if (directory.parent) assertDirectory(directory.parent);
  const info = lstatSync(directory.path, { bigint: true });
  if (!info.isDirectory() || !sameEntry(info, directory.identity) ||
    !directory.parent && realpathSync.native(directory.path) !== directory.path)
    throw new Error('Bots 目录已变化');
}

function directory(parent: BotDirectory, name: string, create = false, exclusive = false): BotDirectory {
  assertDirectory(parent);
  const path = join(parent.path, name);
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (exclusive || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const identity = lstatSync(path, { bigint: true });
  if (!identity.isDirectory()) throw new Error('Bots 目录无效');
  assertDirectory(parent);
  return { path, identity, parent };
}

function syncDirectory(directory: BotDirectory): void {
  assertDirectory(directory);
  const fd = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!sameEntry(fstatSync(fd, { bigint: true }), directory.identity)) throw new Error('Bots 目录已变化');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readRegular(directory: BotDirectory, name: string, maximum: number): Buffer {
  assertDirectory(directory);
  const path = join(directory.path, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maximum))
      throw new Error('Bots 文件无效');
    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) throw new Error('Bots 文件已变化');
      offset += count;
    }
    const after = lstatSync(path, { bigint: true });
    if (!sameEntry(before, after) || after.nlink !== 1n || after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
      throw new Error('Bots 文件已变化');
    assertDirectory(directory);
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function writeOnce(directory: BotDirectory, name: string, value: Buffer | string): void {
  assertDirectory(directory);
  const fd = openSync(join(directory.path, name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  assertDirectory(directory);
}

function groupFile(group: BotGroup, fileId: string): BotFile {
  checkedId(group.id);
  checkedId(fileId);
  const matches = group.files.filter(file => file.id === fileId);
  const file = matches[0];
  if (matches.length !== 1 || file.groupId !== group.id || !group.members.includes(checkedId(file.botId)))
    throw new Error('找不到已分享的成果');
  fileFormat(file.name, file.format);
  if (!Number.isSafeInteger(file.version) || file.version < 1 ||
    !Number.isSafeInteger(file.at) || file.at < 0 ||
    !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > artifactLimit ||
    !digestPattern.test(file.digest) || (file.version === 1) !== (file.basedOn === undefined))
    throw new Error('成果版本无效');
  if (file.basedOn !== undefined) checkedId(file.basedOn);
  return file;
}

function matchesFile(actual: BotFile | undefined, expected: BotFile): boolean {
  return !!actual && actual.id === expected.id && actual.groupId === expected.groupId &&
    actual.botId === expected.botId && actual.name === expected.name && actual.format === expected.format &&
    actual.version === expected.version && actual.at === expected.at && actual.bytes === expected.bytes &&
    actual.digest === expected.digest && actual.basedOn === expected.basedOn;
}

/** Owns Bot-private Work directories and immutable versions. Group state is the share authority. */
export class BotFiles {
  private readonly data: BotDirectory;

  constructor(root: string) {
    const path = resolve(root);
    if (!lstatSync(path).isDirectory()) throw new Error('Bots 数据目录无效');
    const real = realpathSync.native(path);
    this.data = { path: real, identity: lstatSync(real, { bigint: true }) };
  }

  private work(create = false) {
    return directory(this.data, 'bots-work', create);
  }

  private project(botId: string, create = false) {
    return directory(this.work(create), checkedId(botId), create);
  }

  createProject(botId: string): void {
    checkedId(botId);
    this.project(botId, true);
  }

  turn(botId: string, groupId: string): string {
    checkedId(groupId);
    const group = directory(this.project(botId), groupId, true);
    return directory(group, randomUUID(), true, true).path;
  }

  private shared(groupId: string, create = false) {
    return directory(directory(this.work(create), '.shared', create), checkedId(groupId), create);
  }

  publish(group: BotGroup, botId: string, input: BotContent, basedOn?: string): BotFile {
    checkedId(group.id);
    checkedId(botId);
    if (!group.members.includes(botId)) throw new Error('Bot 未加入讨论组');
    this.project(botId);
    const source = validateBotContent(input);
    const key = nameKey(source.name);
    const prior = group.files
      .filter(file => nameKey(file.name) === key)
      .reduce<BotFile | undefined>((latest, file) => !latest || file.version > latest.version ? file : latest, undefined);
    if (prior) {
      if (prior.id !== basedOn || prior.botId !== botId || prior.name !== source.name || prior.format !== source.format)
        throw new Error('请基于同一 Bot 的最新成果版本继续修改');
      this.verified(group, prior.id);
    } else if (basedOn !== undefined) {
      throw new Error('找不到可续改的成果版本');
    }

    const bytes = renderBotContent(source);
    if (!bytes.length || bytes.length > artifactLimit) throw new Error('成果文件大小无效');
    const file: BotFile = {
      id: randomUUID(),
      groupId: group.id,
      botId,
      name: source.name,
      format: source.format,
      version: (prior?.version ?? 0) + 1,
      at: Date.now(),
      bytes: bytes.length,
      digest: digest(bytes),
      ...(basedOn === undefined ? {} : { basedOn }),
    };
    const shared = this.shared(group.id, true);
    // A version becomes visible only when the caller commits its receipt to this group.
    const version = directory(shared, file.id, true, true);
    writeOnce(version, file.name, bytes);
    const metadata: StoredVersion = { schema: 1, file, source };
    writeOnce(version, metadataName, JSON.stringify(metadata));
    syncDirectory(version);
    syncDirectory(shared);
    syncDirectory(shared.parent!);
    syncDirectory(shared.parent!.parent!);
    return file;
  }

  private verified(group: BotGroup, fileId: string) {
    const file = groupFile(group, fileId);
    const version = directory(this.shared(group.id), file.id);
    const metadata = JSON.parse(readRegular(version, metadataName, botSourceLimit + 4096).toString('utf8')) as StoredVersion;
    if (metadata?.schema !== 1 || !matchesFile(metadata.file, file))
      throw new Error('成果记录已变化');
    const bytes = readRegular(version, file.name, file.bytes);
    if (bytes.length !== file.bytes || digest(bytes) !== file.digest)
      throw new Error('成果文件校验失败');
    // Version 1 stores the bounded editing source alongside the final export.
    const source = validateBotContent(metadata.source);
    if (source.name !== file.name || source.format !== file.format ||
      !renderBotContent(source).equals(bytes)) throw new Error('成果源内容校验失败');
    return { file, bytes, source };
  }

  source(group: BotGroup, fileId: string): BotContent {
    return this.verified(group, fileId).source;
  }

  read(group: BotGroup, fileId: string): BotContent {
    const { file, bytes, source } = this.verified(group, fileId);
    if (file.format === 'xlsx') return source;
    const text = bytes.toString('utf8');
    return { name: file.name, format: file.format, text: file.format === 'csv' ? text.replace(/^\ufeff/, '') : text };
  }

  bytes(group: BotGroup, fileId: string): Buffer {
    return this.verified(group, fileId).bytes;
  }

  saveReference(botId: string, name: string, text: string): void {
    fileName(name);
    validateReferenceText(text);
    const saved = this.references(botId);
    const existing = saved.find(reference => nameKey(reference.name) === nameKey(name));
    if (existing?.name === name && existing.text === text) return;
    if (existing) throw new Error('参考资料名称重复');
    if (saved.length >= referenceCount || Buffer.byteLength(text) +
      saved.reduce((size, reference) => size + Buffer.byteLength(reference.text), 0) > referenceBudget)
      throw new Error('参考资料过多');

    const target = directory(this.project(botId), 'references', true);
    const leaf = digest(nameKey(name)) + '.json';
    const draft = randomUUID() + '.tmp';
    const value = { botId, name, text, digest: digest(JSON.stringify([botId, name, text])) };
    try {
      writeOnce(target, draft, JSON.stringify(value));
      renameSync(join(target.path, draft), join(target.path, leaf));
      syncDirectory(target);
      syncDirectory(target.parent!);
    } finally {
      assertDirectory(target);
      const path = join(target.path, draft);
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    }
  }

  references(botId: string): Reference[] {
    const project = this.project(botId);
    const path = join(project.path, 'references');
    if (!lstatSync(path, { throwIfNoEntry: false })) return [];
    const folder = directory(project, 'references');
    const entries = readdirSync(folder.path).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort();
    if (entries.length > referenceCount) throw new Error('参考资料过多');
    let bytes = 0;
    return entries.map(leaf => {
      const value = JSON.parse(readRegular(folder, leaf, botSourceLimit * 2 + 2048).toString('utf8'));
      const name = fileName(value?.name);
      const text = validateReferenceText(value?.text);
      if (value.botId !== botId || leaf !== digest(nameKey(name)) + '.json' ||
        value.digest !== digest(JSON.stringify([botId, name, text]))) throw new Error('参考资料校验失败');
      bytes += Buffer.byteLength(text);
      if (bytes > referenceBudget) throw new Error('参考资料过多');
      return { name, text };
    });
  }
}
