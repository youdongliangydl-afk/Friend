import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { MAX_MATERIALS, type FrozenMaterial } from '../contracts';
import { assertMaterialBatch, type ComposerMaterials } from '../desktop/composer-materials';
import type { PiCatalog } from './catalog';
import type { Action, MatterRecord } from './shared';

export const matterDirectory = 'matters';
type CreateMatter = Extract<Action, { type: 'createMatter' }>;
type MatterPatch = Extract<Action, { type: 'updateMatter' }>['patch'];
type Reference = MatterRecord['references'][number] & {
  sha256: string;
  sourceName: string;
  batch?: string;
};
interface StoredMatter extends Omit<MatterRecord, 'references'> {
  references: Reference[];
  legacy?: boolean;
}
/** Exact inputs visible to a referenced user turn or an assignment at creation time. */
export interface MatterScope {
  id: string;
  title: string;
  goal: string;
  projects?: string[];
  references: Reference[];
}
export interface MatterMaterial {
  /** A file selected by the sender while waiting for the Personal project decision. */
  heldInput?: true;
  material: FrozenMaterial;
  sourceName: string;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const batchPattern = /^attachments-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const nameKey = (name: string) => name.normalize('NFC').toLowerCase();

function inside(directory: string, path: string) {
  const part = relative(directory, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

/** Keep distinct basenames distinct even on a case-insensitive filesystem. */
export function uniqueMaterialName(name: string, used: Set<string>) {
  if (!used.has(nameKey(name))) {
    used.add(nameKey(name));
    return name;
  }
  let extension = extname(name);
  if (Buffer.byteLength(extension) > 200) extension = '';
  const stem = name.slice(0, name.length - extension.length);
  for (let number = 2; ; number++) {
    const suffix = ` (${number})${extension}`;
    const limit = 255 - Buffer.byteLength(suffix);
    let prefix = '';
    for (const character of stem) {
      if (Buffer.byteLength(prefix + character) > limit) break;
      prefix += character;
    }
    const candidate = prefix + suffix;
    if (!used.has(nameKey(candidate))) {
      used.add(nameKey(candidate));
      return candidate;
    }
  }
}

function publicMatter(matter: StoredMatter): MatterRecord {
  const { id, title, goal, projects, created, updated, pinned, status } = matter;
  return {
    id,
    title,
    goal,
    projects,
    created,
    updated,
    ...(matter.inheritedProject && { inheritedProject: true }),
    ...(pinned !== undefined && { pinned }),
    ...(status !== undefined && { status }),
    references: matter.references.map(({ name, bytes, at }) => ({
      name,
      bytes,
      ...(at !== undefined && { at }),
    })),
  };
}

function scopeOf(matter: StoredMatter): MatterScope {
  return {
    id: matter.id,
    title: matter.title,
    goal: matter.goal,
    projects: matter.inheritedProject ? undefined : matter.projects,
    references: matter.references,
  };
}

function inputPaths(value: unknown, files = false): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_MATERIALS ||
    [...value].some(
      (path) =>
        typeof path !== 'string' ||
        !isAbsolute(path) ||
        !path ||
        path.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(path),
    )
  )
    throw Error(files ? '请选择有效的资料文件，最多 20 份。' : '请选择有效的项目目录。');
  return [...new Set(value as string[])];
}

function matterTitle(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || value.includes('\0'))
    throw Error('请输入有效的事项名称');
  return value.trim();
}

function matterGoal(value: unknown) {
  if (typeof value !== 'string' || value.length > 8000 || value.includes('\0')) throw Error('事项目标无效');
  return value.trim();
}

function assertDirectory(path: string, expected?: BigIntStats) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    realpathSync.native(path) !== path ||
    (expected && (expected.dev !== stat.dev || expected.ino !== stat.ino))
  ) {
    throw Error('事项资料目录已变化');
  }
  return stat;
}

function makeDirectory(path: string) {
  mkdirSync(path, { mode: 0o700 });
  return assertDirectory(path);
}

function flushDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Durable matter facts and verified, app-owned reference copies. Pi remains the conversation authority. */
export class MatterStore {
  private readonly db;
  private readonly root: string;
  private readonly directory: string;

  constructor(
    private readonly catalog: PiCatalog,
    private readonly reader: ComposerMaterials,
  ) {
    this.db = catalog.db;
    this.root = realpathSync.native(catalog.root);
    this.directory = join(this.root, matterDirectory);
    this.db.exec(`CREATE TABLE IF NOT EXISTS pi_matters(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT UNIQUE,
      request_hash TEXT, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_matter_inputs(
      request_id TEXT PRIMARY KEY, owner TEXT NOT NULL, matter_id TEXT NOT NULL, scope TEXT NOT NULL
    ) STRICT;`);
    // A crash before database commit can leave a partially copied directory. Serialize
    // recovery with creation and remove only managed, uncommitted matter directories.
    this.catalog.atomic(() => {
      const dir = lstatSync(this.directory, { throwIfNoEntry: false });
      if (!dir?.isDirectory() || realpathSync.native(this.directory) !== this.directory) return;
      const known = new Map(
        this.db
          .prepare('SELECT id,data FROM pi_matters')
          .all()
          .map((row) => [String(row.id), JSON.parse(String(row.data)) as StoredMatter]),
      );
      for (const name of readdirSync(this.directory)) {
        if (!uuid.test(name)) continue;
        const folder = join(this.directory, name),
          matter = known.get(name);
        if (!matter) {
          rmSync(folder, { recursive: true, force: true });
          continue;
        }
        if (!lstatSync(folder).isDirectory() || realpathSync.native(folder) !== folder) continue;
        const batches = new Set(matter.references.map((reference) => reference.batch).filter(Boolean));
        const originalFiles = new Set(
          matter.references.filter((reference) => !reference.batch).map((reference) => reference.name),
        );
        for (const batch of readdirSync(folder)) {
          if (batchPattern.test(batch) && !batches.has(batch) && !originalFiles.has(batch)) {
            const path = join(folder, batch);
            const stat = lstatSync(path, { throwIfNoEntry: false });
            if (stat?.isDirectory() || stat?.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
          }
        }
      }
    });
  }

  list(owner?: string): MatterRecord[] {
    if (!owner) return [];
    return this.db
      .prepare('SELECT data FROM pi_matters WHERE owner=?')
      .all(owner)
      .map((row) => publicMatter(JSON.parse(String(row.data)) as StoredMatter))
      .sort((a, b) => b.updated - a.updated || b.created - a.created);
  }

  private stored(owner: string, id: string): StoredMatter | undefined {
    const row = this.db.prepare('SELECT data FROM pi_matters WHERE owner=? AND id=?').get(owner, id);
    return row && (JSON.parse(String(row.data)) as StoredMatter);
  }

  get(owner: string, id: string): MatterRecord | undefined {
    const matter = this.stored(owner, id);
    return matter && publicMatter(matter);
  }

  scope(owner: string, id: string): MatterScope | undefined {
    const matter = this.stored(owner, id);
    return matter && scopeOf(matter);
  }

  independent(owner: string, id: string) {
    const matter = this.stored(owner, id);
    return !!matter && !matter.legacy;
  }

  creation(requestId: string) {
    const row = this.db.prepare('SELECT owner,id FROM pi_matters WHERE request_id=?').get(requestId);
    return row && { owner: String(row.owner), matterId: String(row.id) };
  }

  binding(requestId: string) {
    const row = this.db
      .prepare('SELECT owner,matter_id,scope FROM pi_matter_inputs WHERE request_id=?')
      .get(requestId);
    return (
      row && {
        owner: String(row.owner),
        matterId: String(row.matter_id),
        scope: JSON.parse(String(row.scope)) as MatterScope,
      }
    );
  }

  bind(owner: string, requestId: string, scope: MatterScope) {
    this.db
      .prepare('INSERT OR IGNORE INTO pi_matter_inputs VALUES(?,?,?,?)')
      .run(requestId, owner, scope.id, JSON.stringify(scope));
    const current = this.binding(requestId);
    if (current?.owner !== owner || current.matterId !== scope.id) throw Error('该请求已关联其他事项');
  }

  unbind(owner: string, requestId: string, matterId: string) {
    this.db
      .prepare('DELETE FROM pi_matter_inputs WHERE request_id=? AND owner=? AND matter_id=?')
      .run(requestId, owner, matterId);
  }

  touch(owner: string, id: string) {
    const matter = this.stored(owner, id);
    if (!matter) return;
    matter.updated = Math.max(matter.updated, Date.now());
    this.db
      .prepare('UPDATE pi_matters SET data=? WHERE id=? AND owner=?')
      .run(JSON.stringify(matter), id, owner);
  }

  verifyProject(path: string) {
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) {
      throw Error('事项的项目目录已变化，请恢复原目录。');
    }
    const workspaces = join(this.root, 'workspaces');
    if (
      inside(path, this.root) ||
      (inside(this.root, path) && (!inside(workspaces, path) || path === workspaces))
    ) {
      throw Error('请勿将应用数据目录或其父目录用作项目');
    }
    return path;
  }

  private readSources(files: string[]) {
    if (files.some((path) => inside(this.root, path) && !inside(join(this.root, 'workspaces'), path))) {
      throw Error('应用数据不能添加为事项资料');
    }
    return this.reader.freeze(files, {
      filesOnly: true,
      requireCanonical: true,
      excludedDirectories: [this.directory],
    });
  }

  private ensureBase() {
    assertDirectory(this.root);
    if (!lstatSync(this.directory, { throwIfNoEntry: false })) makeDirectory(this.directory);
    return assertDirectory(this.directory);
  }

  private writeCopies(
    folder: string,
    identity: BigIntStats,
    materials: FrozenMaterial[],
    prior: Reference[],
    batch?: string,
  ) {
    const base = assertDirectory(this.directory);
    const used = new Set(prior.map((reference) => nameKey(reference.name)));
    const references = materials.map((material): Reference => {
      const name = uniqueMaterialName(material.name, used);
      const bytes =
        material.kind === 'image'
          ? Buffer.from(material.image.data, 'base64')
          : Buffer.from(material.text, 'utf8');
      if (bytes.length !== material.bytes || hash(bytes) !== material.sha256) throw Error('资料内容校验失败');
      assertDirectory(this.directory, base);
      assertDirectory(folder, identity);
      const fd = openSync(
        join(folder, name),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      assertDirectory(folder, identity);
      return {
        name,
        bytes: material.bytes,
        at: Date.now(),
        sha256: material.sha256,
        sourceName: material.name,
        batch,
      };
    });
    assertDirectory(this.directory, base);
    assertDirectory(folder, identity);
    flushDirectory(folder);
    return references;
  }

  private rollbackFolders(created: { folder: string; identity: BigIntStats }[]) {
    // Do not follow a replaced directory or delete a directory we did not create.
    for (const { folder, identity } of created.reverse()) {
      assertDirectory(this.directory);
      assertDirectory(folder, identity);
      rmSync(folder, { recursive: true, force: true });
    }
  }

  create(input: CreateMatter): MatterRecord {
    const title = matterTitle(input.title),
      goal = matterGoal(input.goal);
    if (
      typeof input.requestId !== 'string' ||
      !input.requestId.trim() ||
      input.requestId.length > 180 ||
      input.requestId.includes('\0')
    )
      throw Error('请求编号无效');
    if (typeof input.dispatch !== 'boolean') throw Error('事项提交方式无效');

    const projects = inputPaths(input.projects),
      files = inputPaths(input.files, true);
    const requestHash = hash(JSON.stringify({ title, goal, projects, files }));
    const created: { folder: string; identity: BigIntStats }[] = [];
    try {
      return this.catalog.atomic(() => {
        const prior = this.db
          .prepare('SELECT owner,request_hash,data FROM pi_matters WHERE request_id=?')
          .get(input.requestId);
        if (prior) {
          if (prior.owner !== input.id || prior.request_hash !== requestHash)
            throw Error('请求编号已用于另一项建档，请重新提交');
          return publicMatter(JSON.parse(String(prior.data)) as StoredMatter);
        }
        if (this.catalog.has(input.requestId, input.id) || this.binding(input.requestId)) {
          throw Error('请求编号已被使用');
        }
        projects.forEach((path) => this.verifyProject(path));
        const materials = this.readSources(files);
        this.ensureBase();
        const id = randomUUID(),
          folder = join(this.directory, id),
          now = Date.now();
        const identity = makeDirectory(folder);
        created.push({ folder, identity });
        const references = this.writeCopies(folder, identity, materials, []);
        flushDirectory(this.directory);
        flushDirectory(this.root);
        const matter = { id, title, goal, projects, references, created: now, updated: now };
        this.db
          .prepare('INSERT INTO pi_matters VALUES(?,?,?,?,?)')
          .run(id, input.id, input.requestId, requestHash, JSON.stringify(matter));
        return publicMatter(matter);
      });
    } catch (error) {
      this.rollbackFolders(created);
      throw error;
    }
  }

  update(owner: string, id: string, patch: MatterPatch, legacy?: MatterRecord): MatterRecord {
    if (
      !patch ||
      typeof patch !== 'object' ||
      Array.isArray(patch) ||
      Object.keys(patch).some(
        (key) => !['title', 'goal', 'projects', 'files', 'pinned', 'status'].includes(key),
      )
    )
      throw Error('事项编辑参数无效');
    const title = patch.title === undefined ? undefined : matterTitle(patch.title);
    const goal = patch.goal === undefined ? undefined : matterGoal(patch.goal);
    const projects = patch.projects === undefined ? undefined : inputPaths(patch.projects);
    const files = patch.files === undefined ? [] : inputPaths(patch.files, true);
    if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') throw Error('事项置顶参数无效');
    if (
      patch.status !== undefined &&
      patch.status !== null &&
      !['todo', 'doing', 'done'].includes(patch.status)
    ) {
      throw Error('事项状态无效');
    }
    const created: { folder: string; identity: BigIntStats }[] = [];
    try {
      return this.catalog.atomic(() => {
        const stored = this.stored(owner, id);
        if (!stored && !legacy) throw Error('找不到对应的事项');
        const matter: StoredMatter = stored ?? {
          ...legacy!,
          references: [],
          legacy: true,
          inheritedProject: true,
        };
        if (title !== undefined) matter.title = title;
        if (goal !== undefined) matter.goal = goal;
        if (projects !== undefined) {
          projects.forEach((path) => this.verifyProject(path));
          matter.projects = projects;
          matter.inheritedProject = false;
        }
        if (patch.pinned !== undefined) matter.pinned = patch.pinned;
        if (patch.status !== undefined) matter.status = patch.status ?? undefined;
        if (files.length) {
          const prior = this.verified(id, matter.references).map(({ material }) => material);
          const additions = this.readSources(files).filter(
            (material) =>
              !matter.references.some(
                (reference) =>
                  reference.sha256 === material.sha256 &&
                  [reference.sourceName, reference.name].some(
                    (name) => nameKey(name) === nameKey(material.name),
                  ),
              ),
          );
          assertMaterialBatch([...prior, ...additions]);
          if (additions.length) {
            this.ensureBase();
            if (!uuid.test(id)) throw Error('事项标识无效');
            const folder = join(this.directory, id);
            if (!lstatSync(folder, { throwIfNoEntry: false }))
              created.push({ folder, identity: makeDirectory(folder) });
            assertDirectory(folder);
            // An uncommitted append owns this unique subdirectory only. Existing
            // references retain their paths and can still serve earlier delegations.
            const batch = 'attachments-' + randomUUID(),
              target = join(folder, batch);
            const identity = makeDirectory(target);
            created.push({ folder: target, identity });
            matter.references.push(
              ...this.writeCopies(target, identity, additions, matter.references, batch),
            );
            flushDirectory(folder);
            flushDirectory(this.directory);
            flushDirectory(this.root);
          }
        }
        matter.updated = Math.max(matter.updated, Date.now());
        if (stored) {
          this.db
            .prepare('UPDATE pi_matters SET data=? WHERE id=? AND owner=?')
            .run(JSON.stringify(matter), id, owner);
        } else {
          this.db
            .prepare('INSERT INTO pi_matters VALUES(?,?,NULL,NULL,?)')
            .run(id, owner, JSON.stringify(matter));
        }
        return publicMatter(matter);
      });
    } catch (error) {
      this.rollbackFolders(created);
      throw error;
    }
  }

  private referencePath(id: string, reference: Reference) {
    if (
      !uuid.test(id) ||
      (reference.batch && !batchPattern.test(reference.batch)) ||
      basename(reference.name) !== reference.name ||
      !reference.name ||
      ['.', '..'].includes(reference.name)
    ) {
      throw Error('事项资料标识无效');
    }
    const folder = join(this.directory, id, reference.batch ?? '');
    assertDirectory(folder);
    return join(folder, reference.name);
  }

  private verified(id: string, references: Reference[]): MatterMaterial[] {
    const paths = references.map((reference) => this.referencePath(id, reference));
    const materials = this.reader.freeze(paths, { filesOnly: true, requireCanonical: true });
    if (materials.length !== references.length) throw Error('事项资料记录无效');
    return materials.map((material, index) => {
      const reference = references[index];
      if (
        material.name !== reference.name ||
        material.bytes !== reference.bytes ||
        material.sha256 !== reference.sha256
      ) {
        throw Error('事项资料副本已变化，请重新核实资料。');
      }
      return { material, sourceName: reference.sourceName };
    });
  }

  materials(scope: MatterScope): MatterMaterial[] {
    return this.verified(scope.id, scope.references);
  }

  file(owner: string, id: string, index: number): string {
    const { matter, reference } = this.reference(owner, id, index);
    this.verified(matter.id, [reference]);
    return this.referencePath(matter.id, reference);
  }

  preview(owner: string, id: string, index: number): { name: string; text?: string; image?: string } {
    const { matter, reference } = this.reference(owner, id, index);
    const [{ material }] = this.verified(matter.id, [reference]);
    return material.kind === 'image'
      ? { name: reference.name, image: `data:${material.image.mediaType};base64,${material.image.data}` }
      : { name: reference.name, text: material.text };
  }

  private reference(owner: string, id: string, index: number) {
    const matter = this.stored(owner, id);
    if (!matter || !Number.isSafeInteger(index) || index < 0 || index >= matter.references.length) {
      throw Error('找不到对应的事项资料');
    }
    return { matter, reference: matter.references[index] };
  }

  clear() {
    assertDirectory(this.root);
    // rm removes a symbolic link itself. Never recurse through a replaced parent.
    rmSync(this.directory, { recursive: true, force: true });
    flushDirectory(this.root);
    this.db.exec('DELETE FROM pi_matter_inputs; DELETE FROM pi_matters;');
  }
}
