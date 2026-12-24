import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

type SavedIdentity = { dev: string; ino: string; size: string; mtimeNs: string; kind: 'file' | 'directory' };
type SavedFile = { version: 1; entries: { path: string; identity: SavedIdentity }[] };

const controlCharacters = /[\u0000-\u001f\u007f]/;

export function validDraftAttachmentPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 4096 &&
    isAbsolute(path) &&
    !controlCharacters.test(path)
  );
}

function identity(path: string): SavedIdentity | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) return undefined;
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtimeNs: String(stat.mtimeNs),
      kind: stat.isDirectory() ? 'directory' : 'file',
    };
  } catch {
    return undefined;
  }
}

function sameIdentity(a: SavedIdentity, b: SavedIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.kind === b.kind;
}

function isIdentity(value: unknown): value is SavedIdentity {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.dev === 'string' &&
    typeof v.ino === 'string' &&
    typeof v.size === 'string' &&
    typeof v.mtimeNs === 'string' &&
    (v.kind === 'file' || v.kind === 'directory')
  );
}

/** Remembers files explicitly selected by the user, and verifies they are still the same objects after restart. */
export class DraftAttachmentStore {
  private readonly entries = new Map<string, SavedIdentity>();

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SavedFile>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return;
      for (const entry of parsed.entries) {
        if (!entry || !validDraftAttachmentPath(entry.path) || !isIdentity(entry.identity)) continue;
        this.entries.set(entry.path, entry.identity);
      }
    } catch {
      // A missing/corrupt registry is an empty one. It must never prevent startup.
    }
  }

  remember(paths: readonly unknown[]) {
    let changed = false;
    for (const path of paths) {
      if (!validDraftAttachmentPath(path)) continue;
      const next = identity(path);
      if (!next) {
        if (this.entries.delete(path)) changed = true;
        continue;
      }
      const previous = this.entries.get(path);
      if (previous && sameIdentity(previous, next)) continue;
      this.entries.set(path, next);
      changed = true;
    }
    if (changed) this.save();
  }

  retain(paths: Iterable<string>) {
    const keep = new Set([...paths].filter(validDraftAttachmentPath));
    let changed = false;
    for (const path of [...this.entries.keys()]) {
      if (keep.has(path)) continue;
      this.entries.delete(path);
      changed = true;
    }
    if (changed) this.save();
  }

  verify(drafts: Record<string, unknown>): Record<string, string[]> {
    const verified: Record<string, string[]> = {};
    for (const [id, paths] of Object.entries(drafts)) {
      if (!Array.isArray(paths)) continue;
      for (const path of paths) {
        if (!validDraftAttachmentPath(path)) continue;
        const saved = this.entries.get(path);
        if (!saved) continue;
        const current = identity(path);
        if (!current || !sameIdentity(saved, current)) continue;
        (verified[id] ??= []).push(path);
      }
    }
    return verified;
  }

  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = this.file + '.tmp';
      const payload: SavedFile = {
        version: 1,
        entries: [...this.entries].map(([path, identity]) => ({ path, identity })),
      };
      writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      // Persistence is best effort; a failed write must not break selecting a file.
    }
  }
}
