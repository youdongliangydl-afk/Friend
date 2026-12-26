import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import type {
  LocalReviewBinding,
  LocalReviewErrorCode,
  LocalReviewItem,
  LocalReviewOp,
  LocalReviewScope,
  LocalReviewView,
} from './local-review-types';

export type {
  LocalReviewBinding,
  LocalReviewErrorCode,
  LocalReviewItem,
  LocalReviewOp,
  LocalReviewScope,
  LocalReviewView,
} from './local-review-types';

export const LOCAL_REVIEW_LIMITS = {
  maxProjects: 64,
  maxExcluded: 512,
  maxItems: 100,
  maxBindings: 200,
  maxAppliedOps: 256,
  maxVisibleSources: 5000,
  maxTextLength: 500,
  maxWorkspaceLength: 1024,
  maxFileBytes: 2 * 1024 * 1024,
} as const;

/** A failed user edit is not confirmed. Removal of an already-revoked source may have been persisted first. */
export class LocalReviewStoreError extends Error {
  constructor(
    readonly code: LocalReviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LocalReviewStoreError';
  }
}

interface StoredApplied {
  opId: string;
  digest: string;
  revision: number;
}

interface StoredRecord {
  version: 1;
  owner: string;
  revision: number;
  scope: LocalReviewScope;
  items: LocalReviewItem[];
  bindings: LocalReviewBinding[];
  applied: StoredApplied[];
}

type NormalizedOp =
  | { opId: string; digest: string; type: 'item.add'; text: string }
  | { opId: string; digest: string; type: 'item.setChecked'; itemId: string; checked: boolean }
  | { opId: string; digest: string; type: 'item.remove'; itemId: string }
  | { opId: string; digest: string; type: 'source.bind'; sourceId: string }
  | { opId: string; digest: string; type: 'source.unbind'; bindingId: string };

const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const OWNER_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,256}$/;
const SESSION_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,256}$/;
const ID_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,128}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

function fail(code: LocalReviewErrorCode, message: string): never {
  throw new LocalReviewStoreError(code, message);
}

function invalidRecord(): never {
  fail('corrupt', '本地评审数据已损坏，已停止读写以保护现有数据');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: object, expected: readonly string[]) {
  const keys = Reflect.ownKeys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkOwner(value: unknown): string {
  if (typeof value !== 'string' || !OWNER_PATTERN.test(value))
    fail('invalid-input', '本地评审所有者无效');
  return value;
}

function checkSession(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_PATTERN.test(value))
    fail('invalid-input', '来源会话标识无效');
  return value;
}

function checkRecordId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail('invalid-input', label + '无效');
  return value;
}

function checkText(value: unknown): string {
  if (typeof value !== 'string') fail('invalid-input', '检查项内容无效');
  const text = value.trim();
  if (!text || text.length > LOCAL_REVIEW_LIMITS.maxTextLength || CONTROL.test(text))
    fail('invalid-input', '检查项内容无效');
  return text;
}

function checkWorkspace(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > LOCAL_REVIEW_LIMITS.maxWorkspaceLength ||
    CONTROL.test(value) ||
    !isAbsolute(value) ||
    value === parse(value).root ||
    resolve(value) !== value
  )
    fail('invalid-input', '项目工作区路径无效');
  return value;
}

function checkVisible(value: unknown): Set<string> {
  if (!Array.isArray(value) || value.length > LOCAL_REVIEW_LIMITS.maxVisibleSources)
    fail('invalid-input', '可见来源集合无效');
  const visible = new Set<string>();
  for (const entry of value) visible.add(checkSession(entry));
  return visible;
}

function normalizeOp(input: unknown): NormalizedOp {
  if (!isPlainObject(input)) fail('invalid-input', '本地评审操作无效');
  const type = input.type;
  const opId = typeof input.opId === 'string' && ID_PATTERN.test(input.opId) ? input.opId : fail('invalid-input', '操作编号无效');
  if (type === 'item.add') {
    if (!exactKeys(input, ['opId', 'type', 'text'])) fail('invalid-input', '本地评审操作无效');
    const text = checkText(input.text);
    return { opId, type, text, digest: sha256('item.add\u0000' + text) };
  }
  if (type === 'item.setChecked') {
    if (!exactKeys(input, ['opId', 'type', 'itemId', 'checked'])) fail('invalid-input', '本地评审操作无效');
    const itemId = checkRecordId(input.itemId, '检查项标识');
    if (typeof input.checked !== 'boolean') fail('invalid-input', '检查项状态无效');
    const checked = input.checked;
    return {
      opId,
      type,
      itemId,
      checked,
      digest: sha256('item.setChecked\u0000' + itemId + '\u0000' + (checked ? '1' : '0')),
    };
  }
  if (type === 'item.remove') {
    if (!exactKeys(input, ['opId', 'type', 'itemId'])) fail('invalid-input', '本地评审操作无效');
    const itemId = checkRecordId(input.itemId, '检查项标识');
    return { opId, type, itemId, digest: sha256('item.remove\u0000' + itemId) };
  }
  if (type === 'source.bind') {
    if (!exactKeys(input, ['opId', 'type', 'sourceId'])) fail('invalid-input', '本地评审操作无效');
    const sourceId = checkSession(input.sourceId);
    return { opId, type, sourceId, digest: sha256('source.bind\u0000' + sourceId) };
  }
  if (type === 'source.unbind') {
    if (!exactKeys(input, ['opId', 'type', 'bindingId'])) fail('invalid-input', '本地评审操作无效');
    const bindingId = checkRecordId(input.bindingId, '来源绑定标识');
    return { opId, type, bindingId, digest: sha256('source.unbind\u0000' + bindingId) };
  }
  fail('invalid-input', '本地评审操作无效');
}

function corruptSession(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_PATTERN.test(value)) invalidRecord();
  return value;
}

function corruptWorkspace(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > LOCAL_REVIEW_LIMITS.maxWorkspaceLength ||
    CONTROL.test(value) ||
    !isAbsolute(value) ||
    value === parse(value).root ||
    resolve(value) !== value
  )
    invalidRecord();
  return value;
}

function corruptText(value: unknown): string {
  if (typeof value !== 'string') invalidRecord();
  const text = value.trim();
  if (text !== value || !text || text.length > LOCAL_REVIEW_LIMITS.maxTextLength || CONTROL.test(text))
    invalidRecord();
  return text;
}

function corruptId(value: unknown): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) invalidRecord();
  return value;
}

function parseRecord(input: unknown, owner: string): StoredRecord {
  if (
    !isPlainObject(input) ||
    !exactKeys(input, ['version', 'owner', 'revision', 'scope', 'items', 'bindings', 'applied'])
  )
    invalidRecord();
  const version = input.version;
  const storedOwner = input.owner;
  const revision = input.revision;
  if (version !== 1 || storedOwner !== owner || !isTimestamp(revision)) invalidRecord();

  const scopeRaw = input.scope;
  if (!isPlainObject(scopeRaw) || !exactKeys(scopeRaw, ['projects', 'excluded'])) invalidRecord();
  const projectsRaw = scopeRaw.projects;
  const excludedRaw = scopeRaw.excluded;
  if (!Array.isArray(projectsRaw) || projectsRaw.length > LOCAL_REVIEW_LIMITS.maxProjects) invalidRecord();
  if (!Array.isArray(excludedRaw) || excludedRaw.length > LOCAL_REVIEW_LIMITS.maxExcluded) invalidRecord();
  const projects = projectsRaw.map((entry: unknown) => corruptWorkspace(entry));
  const excluded = excludedRaw.map((entry: unknown) => corruptSession(entry));
  if (new Set(projects).size !== projects.length || new Set(excluded).size !== excluded.length) invalidRecord();

  const itemsRaw = input.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length > LOCAL_REVIEW_LIMITS.maxItems) invalidRecord();
  const itemIds = new Set<string>();
  const items = itemsRaw.map((raw: unknown): LocalReviewItem => {
    if (!isPlainObject(raw) || !exactKeys(raw, ['id', 'text', 'checked', 'createdAt', 'updatedAt', 'checkedAt']))
      invalidRecord();
    const id = corruptId(raw.id);
    if (itemIds.has(id)) invalidRecord();
    itemIds.add(id);
    const text = corruptText(raw.text);
    const checked = raw.checked;
    const createdAt = raw.createdAt;
    const updatedAt = raw.updatedAt;
    if (typeof checked !== 'boolean' || !isTimestamp(createdAt) || !isTimestamp(updatedAt)) invalidRecord();
    let checkedAt: number | null;
    if (checked) {
      if (!isTimestamp(raw.checkedAt)) invalidRecord();
      checkedAt = raw.checkedAt;
    } else {
      if (raw.checkedAt !== null) invalidRecord();
      checkedAt = null;
    }
    return { id, text, checked, createdAt, updatedAt, checkedAt };
  });

  const excludedSet = new Set(excluded);
  const bindingsRaw = input.bindings;
  if (!Array.isArray(bindingsRaw) || bindingsRaw.length > LOCAL_REVIEW_LIMITS.maxBindings) invalidRecord();
  const bindingIds = new Set<string>();
  const boundSources = new Set<string>();
  const bindings = bindingsRaw.map((raw: unknown): LocalReviewBinding => {
    if (!isPlainObject(raw) || !exactKeys(raw, ['id', 'sourceId', 'createdAt'])) invalidRecord();
    const id = corruptId(raw.id);
    const sourceId = corruptSession(raw.sourceId);
    const createdAt = raw.createdAt;
    if (
      bindingIds.has(id) ||
      boundSources.has(sourceId) ||
      excludedSet.has(sourceId) ||
      !isTimestamp(createdAt)
    )
      invalidRecord();
    bindingIds.add(id);
    boundSources.add(sourceId);
    return { id, sourceId, createdAt };
  });

  const appliedRaw = input.applied;
  if (!Array.isArray(appliedRaw) || appliedRaw.length > LOCAL_REVIEW_LIMITS.maxAppliedOps) invalidRecord();
  const opIds = new Set<string>();
  const applied = appliedRaw.map((raw: unknown): StoredApplied => {
    if (!isPlainObject(raw) || !exactKeys(raw, ['opId', 'digest', 'revision'])) invalidRecord();
    const opId = corruptId(raw.opId);
    const digest = raw.digest;
    const entryRevision = raw.revision;
    if (
      opIds.has(opId) ||
      typeof digest !== 'string' ||
      !DIGEST_PATTERN.test(digest) ||
      !isTimestamp(entryRevision)
    )
      invalidRecord();
    opIds.add(opId);
    return { opId, digest, revision: entryRevision };
  });

  return { version: 1, owner, revision, scope: { projects, excluded }, items, bindings, applied };
}

function emptyRecord(owner: string): StoredRecord {
  return {
    version: 1,
    owner,
    revision: 0,
    scope: { projects: [], excluded: [] },
    items: [],
    bindings: [],
    applied: [],
  };
}

function pruneBindings(record: StoredRecord, visible: ReadonlySet<string>): boolean {
  const excluded = new Set(record.scope.excluded);
  const kept = record.bindings.filter(
    (binding) => visible.has(binding.sourceId) && !excluded.has(binding.sourceId),
  );
  if (kept.length === record.bindings.length) return false;
  record.bindings = kept;
  record.revision += 1;
  return true;
}

function toView(record: StoredRecord): LocalReviewView {
  return {
    scope: { projects: [...record.scope.projects], excluded: [...record.scope.excluded] },
    items: record.items.map((item) => ({ ...item })),
    bindings: record.bindings.map((binding) => ({ ...binding })),
    revision: record.revision,
  };
}

/**
 * Owner-isolated local persistence for the private weekly review board.
 *
 * - Each owner maps to sha256(owner).json under <dataDir>/local-review/owners, so owner strings
 *   can never inject filesystem paths.
 * - Every call reads from disk, validates the whole record, mutates a fresh copy and atomically
 *   replaces the file (0600 file in 0700 directories). Nothing is cached in memory, so a failed
 *   write or a corrupt file never turns into a silent save.
 * - The board is one persistent checklist with real timestamps; there is no week rollover,
 *   archive or automatic clearing.
 */
export class LocalReviewStore {
  private readonly root: string;
  private readonly owners: string;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    if (typeof dataDir !== 'string' || !dataDir.trim() || CONTROL.test(dataDir))
      fail('invalid-input', '本地评审数据目录无效');
    if (typeof now !== 'function') fail('invalid-input', '本地评审时钟无效');
    this.root = join(resolve(dataDir), 'local-review');
    this.owners = join(this.root, 'owners');
    this.now = now;
  }

  /** Read the explicit scope for an owner. Missing storage means an empty scope, never default projects. */
  scope(owner: string): LocalReviewScope {
    const id = checkOwner(owner);
    const record = this.readRecord(id);
    return { projects: [...record.scope.projects], excluded: [...record.scope.excluded] };
  }

  /** Explicitly permit or revoke one canonical workspace path for an owner. */
  project(owner: string, canonicalWorkspace: string, permit: boolean): LocalReviewScope {
    const id = checkOwner(owner);
    const workspace = checkWorkspace(canonicalWorkspace);
    if (typeof permit !== 'boolean') fail('invalid-input', '项目授权状态无效');
    const record = this.readRecord(id);
    const index = record.scope.projects.indexOf(workspace);
    if (permit && index < 0) {
      if (record.scope.projects.length >= LOCAL_REVIEW_LIMITS.maxProjects)
        fail('capacity', '已授权项目数量已达上限');
      record.scope.projects.push(workspace);
      record.revision += 1;
      this.writeRecord(id, record);
    } else if (!permit && index >= 0) {
      record.scope.projects.splice(index, 1);
      record.revision += 1;
      this.writeRecord(id, record);
    }
    return { projects: [...record.scope.projects], excluded: [...record.scope.excluded] };
  }

  /** Explicitly exclude or re-include one stable session id. Excluding prunes its bindings permanently. */
  exclude(owner: string, sessionId: string, excluded: boolean): LocalReviewScope {
    const id = checkOwner(owner);
    const session = checkSession(sessionId);
    if (typeof excluded !== 'boolean') fail('invalid-input', '会话排除状态无效');
    const record = this.readRecord(id);
    let changed = false;
    const index = record.scope.excluded.indexOf(session);
    if (excluded) {
      if (index < 0) {
        if (record.scope.excluded.length >= LOCAL_REVIEW_LIMITS.maxExcluded)
          fail('capacity', '已排除会话数量已达上限');
        record.scope.excluded.push(session);
        changed = true;
      }
      const before = record.bindings.length;
      record.bindings = record.bindings.filter((binding) => binding.sourceId !== session);
      if (record.bindings.length !== before) changed = true;
    } else if (index >= 0) {
      record.scope.excluded.splice(index, 1);
      changed = true;
    }
    if (changed) {
      record.revision += 1;
      this.writeRecord(id, record);
    }
    return { projects: [...record.scope.projects], excluded: [...record.scope.excluded] };
  }

  /**
   * Read the owner's board against the complete set of currently visible source ids.
   * Any binding whose source is no longer visible (or is excluded) is pruned and persisted.
   */
  view(owner: string, visibleSourceIds: readonly string[]): LocalReviewView {
    const id = checkOwner(owner);
    const visible = checkVisible(visibleSourceIds);
    const record = this.readRecord(id);
    if (pruneBindings(record, visible)) this.writeRecord(id, record);
    return toView(record);
  }

  /**
   * Apply one typed operation against the complete visible source set and persist atomically.
   * Reusing an opId with the same payload is an idempotent replay; a different payload conflicts.
   */
  apply(owner: string, op: LocalReviewOp, visibleSourceIds: readonly string[]): LocalReviewView {
    const id = checkOwner(owner);
    const visible = checkVisible(visibleSourceIds);
    const normalized = normalizeOp(op);
    const record = this.readRecord(id);
    if (pruneBindings(record, visible)) this.writeRecord(id, record);

    const previous = record.applied.find((entry) => entry.opId === normalized.opId);
    if (previous) {
      if (previous.digest !== normalized.digest)
        fail('conflict', '操作编号已被用于不同内容，已拒绝');
      return toView(record);
    }

    if (normalized.type === 'item.add') {
      if (record.items.some((item) => item.text === normalized.text))
        fail('duplicate', '已存在相同的检查项');
      if (record.items.length >= LOCAL_REVIEW_LIMITS.maxItems)
        fail('capacity', '检查项数量已达上限');
      const timestamp = this.timestamp();
      record.items.push({
        id: randomUUID(),
        text: normalized.text,
        checked: false,
        createdAt: timestamp,
        updatedAt: timestamp,
        checkedAt: null,
      });
      record.revision += 1;
    } else if (normalized.type === 'item.setChecked') {
      const item = record.items.find((entry) => entry.id === normalized.itemId);
      if (!item) fail('not-found', '找不到该检查项');
      if (item.checked !== normalized.checked) {
        const timestamp = this.timestamp();
        item.checked = normalized.checked;
        item.checkedAt = normalized.checked ? timestamp : null;
        item.updatedAt = timestamp;
        record.revision += 1;
      }
    } else if (normalized.type === 'item.remove') {
      const index = record.items.findIndex((entry) => entry.id === normalized.itemId);
      if (index < 0) fail('not-found', '找不到该检查项');
      record.items.splice(index, 1);
      record.revision += 1;
    } else if (normalized.type === 'source.bind') {
      if (!visible.has(normalized.sourceId) || record.scope.excluded.includes(normalized.sourceId))
        fail('forbidden', '来源当前不可见或未获授权，无法绑定');
      if (record.bindings.some((binding) => binding.sourceId === normalized.sourceId))
        fail('duplicate', '该来源已绑定');
      if (record.bindings.length >= LOCAL_REVIEW_LIMITS.maxBindings)
        fail('capacity', '来源绑定数量已达上限');
      const timestamp = this.timestamp();
      record.bindings.push({ id: randomUUID(), sourceId: normalized.sourceId, createdAt: timestamp });
      record.revision += 1;
    } else {
      const index = record.bindings.findIndex((binding) => binding.id === normalized.bindingId);
      if (index < 0) fail('not-found', '找不到该来源绑定');
      record.bindings.splice(index, 1);
      record.revision += 1;
    }

    record.applied.push({
      opId: normalized.opId,
      digest: normalized.digest,
      revision: record.revision,
    });
    if (record.applied.length > LOCAL_REVIEW_LIMITS.maxAppliedOps)
      record.applied.splice(0, record.applied.length - LOCAL_REVIEW_LIMITS.maxAppliedOps);
    this.writeRecord(id, record);
    return toView(record);
  }

  private fileFor(owner: string) {
    return join(this.owners, sha256(owner) + '.json');
  }

  private timestamp() {
    const value = this.now();
    if (!isTimestamp(value)) fail('invalid-input', '本地评审时钟无效');
    return value;
  }

  private verifyDirectories(code: 'read' | 'write'): boolean {
    let present = true;
    for (const dir of [this.root, this.owners]) {
      let stat: Stats;
      try {
        stat = lstatSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          present = false;
          continue;
        }
        fail(code, code === 'read' ? '无法读取本地评审数据' : '无法保存本地评审数据');
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) invalidRecord();
    }
    return present;
  }

  private readRecord(owner: string): StoredRecord {
    if (!this.verifyDirectories('read')) return emptyRecord(owner);
    const file = this.fileFor(owner);
    let stat: Stats;
    try {
      stat = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyRecord(owner);
      fail('read', '无法读取本地评审数据');
    }
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > LOCAL_REVIEW_LIMITS.maxFileBytes
    )
      invalidRecord();
    if (stat.mode & 0o077) {
      try {
        chmodSync(file, 0o600);
      } catch {
        fail('read', '无法读取本地评审数据');
      }
    }
    let raw: Buffer;
    try {
      raw = readFileSync(file);
    } catch {
      fail('read', '无法读取本地评审数据');
    }
    if (raw.length > LOCAL_REVIEW_LIMITS.maxFileBytes) invalidRecord();
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      invalidRecord();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      invalidRecord();
    }
    return parseRecord(parsed, owner);
  }

  private writeRecord(owner: string, record: StoredRecord) {
    this.verifyDirectories('write');
    try {
      mkdirSync(this.owners, { recursive: true, mode: 0o700 });
    } catch {
      fail('write', '无法保存本地评审数据');
    }
    if (!this.verifyDirectories('write')) fail('write', '无法保存本地评审数据');
    const file = this.fileFor(owner);
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      chmodSync(temp, 0o600);
      renameSync(temp, file);
    } catch {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Best effort cleanup; the previously saved file is untouched.
      }
      fail('write', '无法保存本地评审数据');
    }
  }
}
