import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_MATERIALS, MAX_MATERIAL_BYTES, MAX_TOTAL_MATERIAL_BYTES } from '../contracts';
type PickerDigest = (path: string) => string;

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

// Native selection can finish before macOS has written its access metadata.
// A changed ctime during the panel handoff needs an independent proof of the
// exact bytes, path, owner, mode and directory. No proof is stored or replayed.
function pickerIdentity(path: string, expected: SavedIdentity) {
  const stat = lstatSync(path, { bigint:true });
  if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino ||
      String(stat.size) !== expected.size || String(stat.mtimeNs) !== expected.mtimeNs ||
      String(stat.ctimeNs) !== expected.ctimeNs) throw Error('请选择原文件。');
  const parent = lstatSync(dirname(path), { bigint:true });
  if (!parent.isDirectory()) throw Error('附件目录已变化。');
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.uid, stat.gid, stat.mode,
    parent.dev, parent.ino, parent.birthtimeNs].join(':');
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

  /** Only for a trusted macOS open-panel result, before paths reach the draft.
   * After registration, all callers (including ordinary attachments) still
   * require exact ctime and session identity on every read. */
  async rememberPanel(sid: string, paths: readonly string[], current: () => boolean,
    fingerprint: PickerDigest, settle: () => Promise<void> = () => delay(250)) {
    const stale = '附件已变化或找不到，请重新选择。';
    const scope = this.scopeFor(sid, false);
    if (!current()) throw Error('会话已变化，请重新选择附件。');
    if (paths.length > MAX_MATERIALS) throw Error('最多添加 20 份附件。');
    let remaining = MAX_TOTAL_MATERIAL_BYTES;
    const picks = paths.map(path => {
      const initial = validDraftAttachmentPath(path) && identity(path);
      if (!initial) throw Error(stale);
      let proof: {object: string; digest: string} | undefined;
      const size = Number(initial.size);
      if (initial.kind === 'file' && size <= Math.min(remaining, MAX_MATERIAL_BYTES)) {
        remaining -= size;
        try {
          const object = pickerIdentity(path, initial);
          const digest = fingerprint(path);
          if (/^[a-f0-9]{64}$/u.test(digest)) proof = {object, digest};
        }
        catch { /* Unreadable or noncanonical selections get no metadata tolerance. */ }
      }
      return {path, initial, proof};
    });
    if (picks.some(pick => pick.proof)) await settle();
    if (!current() || this.scopeFor(sid, false) !== scope) throw Error('会话已变化，请重新选择附件。');
    const accepted = picks.map(({path, initial, proof}) => {
      const stamp = identity(path);
      if (!stamp) throw Error(stale);
      if (!sameIdentity(stamp, initial)) {
        // Reject a replacement before attempting any second read.
        if (!proof || stamp.ctimeNs === initial.ctimeNs || pickerIdentity(path, stamp) !== proof.object ||
            fingerprint(path) !== proof.digest) throw Error(stale);
        const checked = identity(path);
        if (!checked || !sameIdentity(checked, stamp)) throw Error(stale);
      }
      return {sid, path, scope, identity:stamp, expiresAt:this.now()+lifetime};
    });
    for (const item of accepted) this.entries.set(key(sid,item.path),item);
    if (accepted.length) this.save();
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
