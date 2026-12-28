import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { MAX_MATERIAL_BYTES } from '../contracts';
import { matterDirectory } from './matter-store';
import type { LegacyMatterRow } from './companion-legacy';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const batch = /^attachments-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const legacyCopyUnavailable = '事项资料目录已变化，请先核对原资料副本。';
type Reference = { name: string; bytes: number; sha256: string; batch?: string };
type Directory = { path: string; identity: Stats };
type Copy = { name: string; identity: Stats };

function directory(path: string, expected?: Stats): Directory {
  const identity = lstatSync(path);
  if (!identity.isDirectory() || realpathSync.native(path) !== path ||
      (expected && (identity.dev !== expected.dev || identity.ino !== expected.ino))) throw Error(legacyCopyUnavailable);
  return { path, identity };
}

function copy(path: string, reference: Reference): Copy {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = fstatSync(fd);
    if (!identity.isFile() || identity.nlink !== 1 || identity.size !== reference.bytes || identity.size > MAX_MATERIAL_BYTES ||
        !/^[a-f0-9]{64}$/u.test(reference.sha256) ||
        createHash('sha256').update(readFileSync(fd)).digest('hex') !== reference.sha256) throw Error(legacyCopyUnavailable);
    return { name: reference.name, identity };
  } finally {
    closeSync(fd);
  }
}

/** Only frozen copies matching this matter's own receipt may be removed. Never follow a symlink or recurse into an unknown directory. */
export function legacyMatterCopies(root: string, documents: readonly LegacyMatterRow[]) {
  if (!documents.length) return () => {};
  const canonical = realpathSync.native(root);
  const basePath = join(canonical, matterDirectory);
  if (!lstatSync(basePath, { throwIfNoEntry: false })) return () => {};
  const base = directory(basePath);
  const copies: { folder: Directory; batches: Directory[]; files: { folder: Directory; copy: Copy }[] }[] = [];

  for (const { id, data } of documents) {
    if (!uuid.test(id)) continue;
    const path = join(basePath, id);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const folder = directory(path);
    const references = (JSON.parse(data) as { references: Reference[] }).references;
    const allowed = new Map<string, Map<string, Reference>>([['', new Map()]]);
    for (const ref of references) {
      if (!ref.name || basename(ref.name) !== ref.name || ['.', '..'].includes(ref.name) ||
          (ref.batch && !batch.test(ref.batch))) throw Error(legacyCopyUnavailable);
      const area = ref.batch ?? '';
      if (!allowed.has(area)) allowed.set(area, new Map());
      allowed.get(area)!.set(ref.name, ref);
    }
    const entry: typeof copies[number] = { folder, batches: [], files: [] };
    for (const name of readdirSync(path)) {
      const ref = allowed.get('')!.get(name);
      if (ref) entry.files.push({ folder, copy: copy(join(path, name), ref) });
      else {
        const members = allowed.get(name);
        if (!members) throw Error(legacyCopyUnavailable);
        const sub = directory(join(path, name));
        entry.batches.push(sub);
        for (const child of readdirSync(sub.path)) {
          const member = members.get(child);
          if (!member) throw Error(legacyCopyUnavailable);
          entry.files.push({ folder: sub, copy: copy(join(sub.path, child), member) });
        }
      }
    }
    copies.push(entry);
  }
  return () => {
    for (const { folder, batches, files } of copies) {
      directory(base.path, base.identity);
      directory(folder.path, folder.identity);
      for (const { folder: parent, copy: { name, identity } } of files) {
        directory(parent.path, parent.identity);
        const file = join(parent.path, name);
        const current = lstatSync(file);
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino ||
            current.ctimeMs !== identity.ctimeMs) throw Error(legacyCopyUnavailable);
        unlinkSync(file);
      }
      for (const sub of batches) {
        directory(sub.path, sub.identity);
        rmdirSync(sub.path);
      }
      directory(folder.path, folder.identity);
      rmdirSync(folder.path);
    }
  };
}
