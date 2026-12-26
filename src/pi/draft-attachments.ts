import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

type SavedIdentity = { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string; kind: 'file' | 'directory' };
type SavedEntry = { sid: string; scope: string; path: string; identity: SavedIdentity; expiresAt: number };
type SavedFile = { version: 2; entries: SavedEntry[] };

const controlCharacters = /[\u0000-\u001f\u007f]/;
const lifetime = 30 * 86400000;
const key = (sid: string, path: string) => JSON.stringify([sid, path]);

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
      ctimeNs: String(stat.ctimeNs),
      kind: stat.isDirectory() ? 'directory' : 'file',
    };
  } catch {
    return undefined;
  }
}

function sameIdentity(a: SavedIdentity, b: SavedIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs && a.kind === b.kind;
}

function isIdentity(value: unknown): value is SavedIdentity {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.dev === 'string' &&
    typeof v.ino === 'string' &&
    typeof v.size === 'string' &&
    typeof v.mtimeNs === 'string' &&
    typeof v.ctimeNs === 'string' &&
    (v.kind === 'file' || v.kind === 'directory')
  );
}

/** External selections before the first send. A localStorage path never grants a file read. */
export class DraftAttachmentStore {
  private readonly entries = new Map<string, SavedEntry>();

  constructor(
    private readonly file: string,
    private readonly scopeFor: (sid: string, issue: boolean) => string,
    private readonly now = Date.now,
  ) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<SavedFile>;
      // V1 had no issuing session. Preserve the user's draft but require a new native selection.
      if (parsed?.version !== 2 || !Array.isArray(parsed.entries)) return;
      for (const entry of parsed.entries) {
        if (!entry || !validDraftAttachmentPath(entry.path) || !isIdentity(entry.identity) ||
            typeof entry.sid !== 'string' || typeof entry.scope !== 'string' ||
            !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= now()) continue;
        this.entries.set(key(entry.sid, entry.path), entry);
      }
    } catch {
      // A missing/corrupt registry is an empty one. It must never prevent startup.
    }
  }

  remember(sid: string, paths: readonly unknown[]) {
    const scope = this.scopeFor(sid, true);
    let changed = false;
    for (const path of paths) {
      if (!validDraftAttachmentPath(path)) continue;
      const next = identity(path);
      if (!next) {
        if (this.entries.delete(key(sid, path))) changed = true;
        continue;
      }
      this.entries.set(key(sid,path), {sid, scope, path, identity:next, expiresAt:this.now()+lifetime});
      changed = true;
    }
    if (changed) this.save();
  }

  retain(drafts: Record<string, string[]>) {
    const keep = new Set(Object.entries(drafts).flatMap(([id, paths]) => paths.map(path => key(id,path))));
    this.remove((entry, id) => !keep.has(id) || !this.current(entry));
  }

  forget(sid: string) {
    this.remove(entry => entry.sid === sid);
  }

  private remove(expired: (entry: SavedEntry, id: string) => boolean) {
    let changed = false;
    for (const [id, entry] of this.entries) {
      if (expired(entry, id)) { this.entries.delete(id); changed = true; }
    }
    if (changed) this.save();
  }

  private current(entry: SavedEntry) {
    try {
      return entry.expiresAt > this.now() && entry.scope === this.scopeFor(entry.sid,false);
    } catch { return false; }
  }

  allows(sid: string, path: string) {
    if (!validDraftAttachmentPath(path)) return false;
    const saved = this.entries.get(key(sid,path));
    if (!saved || !this.current(saved)) return false;
    const current = identity(path);
    return !!current && sameIdentity(saved.identity, current);
  }

  verify(drafts: Record<string, unknown>): Record<string, string[]> {
    const verified: Record<string, string[]> = {};
    for (const [id, paths] of Object.entries(drafts)) {
      if (!Array.isArray(paths)) continue;
      for (const path of paths) {
        if (this.allows(id,path)) (verified[id] ??= []).push(path);
      }
    }
    return verified;
  }

  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = this.file + '.tmp';
      const payload: SavedFile = { version: 2, entries: [...this.entries.values()] };
      writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      // Persistence is best effort; a failed write must not break selecting a file.
    }
  }
}
