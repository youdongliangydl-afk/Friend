import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { MAX_MATERIALS, MAX_MATERIAL_BYTES } from '../contracts';

type PickerDigest = (path: string) => string;
type PanelProof = {
  object: string;
  reconcile?: { digest: string; fingerprint: PickerDigest };
  current: () => boolean;
};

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

// The file and its real parent must still be the original objects before
// reading any bytes. The digest reader also checks the opened descriptor.
function pickerIdentity(path: string, expected: SavedIdentity) {
  const stat = lstatSync(path, { bigint:true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(path) !== path ||
      String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino ||
      String(stat.size) !== expected.size || String(stat.mtimeNs) !== expected.mtimeNs ||
      String(stat.ctimeNs) !== expected.ctimeNs) throw Error('请选择原文件。');
  const parent = lstatSync(dirname(path), { bigint:true });
  if (!parent.isDirectory()) throw Error('附件目录已变化。');
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.uid, stat.gid, stat.mode,
    parent.dev, parent.ino, parent.birthtimeNs, parent.uid, parent.gid, parent.mode].join(':');
}

function sameFile(a: SavedIdentity, b: SavedIdentity) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.kind === b.kind;
}

function sameIdentity(a: SavedIdentity, b: SavedIdentity) {
  return sameFile(a, b) && a.ctimeNs === b.ctimeNs;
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
// A native selection for a not-yet-created Work chat has no session scope.
// Keep the original identities in memory only, then bind once on first send.
export class CreationFiles {
  private pending = new Map<string, { path: string; stamp: NonNullable<ReturnType<typeof identity>>; expires: number }>();
  pick(paths: string[]) {
    const selected = paths.map(path => {
      const stamp = validDraftAttachmentPath(path) && identity(path);
      if (!stamp) throw Error('请选择有效附件。');
      return {path, stamp, expires: Date.now() + lifetime};
    });
    if (selected.length > MAX_MATERIALS) throw Error('最多添加 20 份附件。');
    for (const entry of selected) this.pending.set(entry.path, entry);
    while (this.pending.size > 100) this.pending.delete(this.pending.keys().next().value!);
  }
  claim(paths: string[]) {
    if (!Array.isArray(paths) || paths.length > MAX_MATERIALS) throw Error('附件无效。');
    const selected = paths.map(path => {
      const entry = this.pending.get(path);
      const stamp = entry && identity(path);
      if (!entry || !stamp || entry.expires <= Date.now() || !sameIdentity(stamp, entry.stamp))
        throw Error('附件已变化，请重新选择。');
      return entry;
    });
    return (sid: string, store: DraftAttachmentStore) => {
      store.bindCreation(sid, selected);
      for (const item of selected) this.pending.delete(item.path);
    };
  }
}

export class DraftAttachmentStore {
  private readonly entries = new Map<string, SavedEntry>();
  // A native pick's proof is process-only. Removing or replacing the entry,
  // or closing the app, drops it. The byte comparison is single-use.
  private readonly panelProofs = new WeakMap<SavedEntry, PanelProof>();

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

  bindCreation(sid: string, files: { path: string; stamp: SavedEntry['identity']; expires: number }[]) {
    const scope = this.scopeFor(sid, true);
    for (const {path, stamp, expires} of files)
      this.entries.set(key(sid,path), {sid, scope, path, identity:stamp, expiresAt:expires});
    if (files.length) this.save();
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

  /** Only the trusted macOS panel can register a single regular file for
   * one later metadata reconciliation. Bulk picks and directories stay strict. */
  rememberPanel(sid: string, paths: readonly string[], current: () => boolean, fingerprint: PickerDigest) {
    const stale = '附件已变化或找不到，请重新选择。';
    const scope = this.scopeFor(sid, false);
    if (!current()) throw Error('会话已变化，请重新选择附件。');
    if (paths.length > MAX_MATERIALS) throw Error('最多添加 20 份附件。');
    const accepted = paths.map(path => {
      const stamp = validDraftAttachmentPath(path) && identity(path);
      if (!stamp) throw Error(stale);
      const entry = {sid, path, scope, identity:stamp, expiresAt:this.now()+lifetime};
      if (paths.length === 1 && stamp.kind === 'file' && Number(stamp.size) <= MAX_MATERIAL_BYTES) {
        try {
          const object = pickerIdentity(path, stamp);
          const digest = fingerprint(path);
          if (/^[a-f0-9]{64}$/u.test(digest))
            this.panelProofs.set(entry, {object, reconcile:{digest, fingerprint}, current});
        } catch { /* No digest or noncanonical object: use strict identity only. */ }
        const after = identity(path);
        if (!after || !sameIdentity(stamp, after)) throw Error(stale);
      }
      return entry;
    });
    if (!current() || this.scopeFor(sid, false) !== scope) throw Error('会话已变化，请重新选择附件。');
    for (const entry of accepted) this.entries.set(key(sid,entry.path),entry);
    if (accepted.length) this.save();
  }

  // The caller supplies the previous generation and verifies the app-owned
  // cache record. Never accept renderer paths as evidence of a prior pick.
  pastedImages(sid: string, scope: string, owns: (path: string) => boolean) {
    return Array.from(this.entries.values()).filter(entry => {
      if (entry.sid !== sid || entry.scope !== scope || entry.expiresAt <= this.now() ||
          entry.identity.kind !== 'file' || !owns(entry.path)) return false;
      const stamp = identity(entry.path);
      return !!stamp && sameIdentity(stamp, entry.identity);
    }).map(entry => entry.path);
  }

  rebindPastes(sid: string, paths: string[], previous: string, next: string) {
    for (const path of paths) {
      const entry = this.entries.get(key(sid, path));
      if (entry?.scope === previous) entry.scope = next;
    }
    // Keep the original file stamp and expiry. A restored image is not a new pick.
    this.save();
  }

  retain(drafts: Record<string, string[]>, parked: Record<string, string[]> = {}) {
    const keep = new Set(Object.entries(drafts).flatMap(([id, paths]) => paths.map(path => key(id,path))));
    this.remove((entry, id) => !keep.has(id) || (!parked[entry.sid]?.includes(entry.path) && !this.current(entry)));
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
    if (!saved) return false;
    const proof = this.panelProofs.get(saved);
    if (!proof) {
      if (!this.current(saved)) return false;
      const stamp = identity(path);
      return !!stamp && sameIdentity(saved.identity, stamp);
    }
    const reject = () => {
      if (this.entries.get(key(sid,path)) === saved) {
        this.entries.delete(key(sid,path));
        this.save();
      }
      return false;
    };
    try {
      if (!this.current(saved) || !proof.current()) return reject();
      const stamp = identity(path);
      if (!stamp || !sameFile(saved.identity, stamp) || pickerIdentity(path, stamp) !== proof.object)
        return reject();
      if (sameIdentity(saved.identity, stamp)) return true;

      // macOS may finish applying panel access metadata seconds after the
      // picker returns. Never wait on a timer or renew a grant from its path.
      const once = proof.reconcile;
      delete proof.reconcile;
      if (!once || BigInt(stamp.ctimeNs) <= BigInt(saved.identity.ctimeNs) ||
          once.fingerprint(path) !== once.digest) return reject();
      const after = identity(path);
      if (!after || !sameIdentity(stamp, after) || pickerIdentity(path, after) !== proof.object ||
          !proof.current() || !this.current(saved) || this.entries.get(key(sid,path)) !== saved) return reject();
      // Keep the original expiry, scope and path. Both PiHost checks now use
      // the exact reconciled timestamp, including the check after freezing.
      saved.identity = after;
      this.save();
      return true;
    } catch { return reject(); }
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
