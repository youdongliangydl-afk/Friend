import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type ReceiptStatus = 'pending' | 'saved' | 'observed' | 'uncertain' | 'rejected';
export type ReceiptOutcome = Exclude<ReceiptStatus, 'pending'>;
export type ReceiptView = {
  id: string;
  request: string;
  name: string;
  target: string;
  digest: string;
  status: ReceiptStatus;
  at: number;
  updated: number;
};

export const MAX_RECEIPTS = 100;
const MAIL_BUNDLE = 'com.apple.mail';
const WRITES = new Set(['mac_insert', 'mail_draft']);
const OUTCOMES = new Set<ReceiptOutcome>(['saved', 'observed', 'uncertain', 'rejected']);

const digest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value ?? null))
    .digest('hex');

// Only hashes of write content and stable target identifiers are stored.
// Window/element tokens are deliberately excluded so replay is detected even
// after re-inspection, and no document text or recipient reaches the database.
function identity(name: string, args: Record<string, unknown>) {
  if (name === 'mac_insert') {
    const pid = typeof args.pid === 'number' || typeof args.pid === 'string' ? String(args.pid) : '';
    return {
      target: typeof args.targetId === 'string' ? 'doc:' + digest(args.targetId) : `pid:${pid}`,
      digest: digest({ text: args.text ?? '' }),
    };
  }
  return {
    target: MAIL_BUNDLE,
    digest: digest([args.to ?? '', args.subject ?? '', args.body ?? '']),
  };
}

type StoredStatus = { status: ReceiptStatus };

export type NoteWrite = { bundleId: string; account: string; folder: string; title: string; targetId: string; text: string };
function noteIdentity(note: NoteWrite) {
  return {
    target: 'note:' + digest([note.bundleId, note.account, note.folder, note.title]),
    document: digest(note.targetId),
    hash: digest(note.text.normalize('NFC')),
  };
}

export class MacReceipts {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS mac_receipts(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      request TEXT NOT NULL,
      name TEXT NOT NULL,
      target TEXT NOT NULL,
      digest TEXT NOT NULL,
      status TEXT NOT NULL,
      at INTEGER NOT NULL,
      updated INTEGER NOT NULL
    ) STRICT`);
    db.exec('CREATE INDEX IF NOT EXISTS mac_receipts_owner ON mac_receipts(owner, seq)');
    db.exec('CREATE INDEX IF NOT EXISTS mac_receipts_replay ON mac_receipts(owner, name, target, digest)');
    // A note can change while staying in the same window. Bind recovery to
    // its original path, its document, and a hash of the exact postimage.
    const columns = db.prepare('PRAGMA table_info(mac_receipts)').all().map(row => row.name);
    if (!columns.includes('noteDocument')) db.exec('ALTER TABLE mac_receipts ADD COLUMN noteDocument TEXT');
    if (!columns.includes('noteExpected')) db.exec('ALTER TABLE mac_receipts ADD COLUMN noteExpected TEXT');
    // A write that was never finished before shutdown has an unknown outcome.
    db.prepare("UPDATE mac_receipts SET status='uncertain', updated=? WHERE status='pending'").run(
      Date.now(),
    );
  }

  begin(owner: string, request: string, name: string, args: Record<string, unknown>): string {
    if (!WRITES.has(name)) return '';
    const { target, digest: hash } = identity(name, args);
    return this.reserve(owner, request, name, target, hash);
  }

  noteReceipt(owner: string, note: NoteWrite) {
    const { target, document, hash } = noteIdentity(note);
    // Even a rephrased request cannot append during an unresolved write.
    // A moved or replaced note cannot verify the old write.
    const row = this.db.prepare(`SELECT id,status,target,digest,noteDocument,noteExpected FROM mac_receipts
      WHERE owner=? AND name='mac_note' AND status<>'rejected' AND (target=? OR noteDocument=?)
      AND (digest=? OR status IN ('pending','uncertain'))
      ORDER BY (status IN ('pending','uncertain')) DESC, seq DESC LIMIT 1`).get(owner, target, document, hash);
    if (!row) return;
    return {
      id: String(row.id), status: row.status as ReceiptStatus,
      expected: row.target === target && row.noteDocument === document && row.digest === hash &&
        typeof row.noteExpected === 'string' ? row.noteExpected : undefined,
    };
  }

  beginNote(owner: string, request: string, note: NoteWrite, expected: string) {
    if (!/^[a-f0-9]{64}$/.test(expected)) throw Error('缺少完整的笔记核对信息。');
    const { target, hash } = noteIdentity(note);
    return this.reserve(owner, request, 'mac_note', target, hash, { note, expected });
  }

  private reserve(owner: string, request: string, name: string, target: string, hash: string,
    proof?: { note: NoteWrite; expected: string }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (proof && (this.noteReceipt(owner, proof.note) || this.db.prepare(
        `SELECT 1 FROM mac_receipts WHERE owner=? AND name='mac_note' AND request=? AND status<>'rejected'`
      ).get(owner, request))) throw Error('已有笔记写入记录，请只核对原笔记，不要重复追加。');
      const previous = this.db
        .prepare(
          `SELECT request,status FROM mac_receipts
           WHERE owner=? AND name=? AND target=? AND digest=? AND status<>?
           ORDER BY seq DESC`,
        )
        .all(owner, name, target, hash, 'rejected') as unknown as {
        request: string;
        status: ReceiptStatus;
      }[];
      if (previous.some((row) => row.request === request))
        throw Error('相同写入已在本请求中登记，请核对结果，勿重复执行。');
      if (previous.some((row) => row.status === 'pending' || row.status === 'uncertain'))
        throw Error('上次写入结果不明，请先核对当前内容，勿重复执行。');
      if (previous.length) throw Error('相同内容已执行，请先核对结果，勿重复执行。');
      // A confirmed rejection is the only state that permits a retry.
      this.db
        .prepare('DELETE FROM mac_receipts WHERE owner=? AND name=? AND target=? AND digest=? AND status=?')
        .run(owner, name, target, hash, 'rejected');
      const id = randomUUID();
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO mac_receipts(id,owner,request,name,target,digest,status,at,updated,noteDocument,noteExpected)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(id, owner, request, name, target, hash, 'pending', now, now,
          proof ? digest(proof.note.targetId) : null, proof?.expected ?? null);
      // Keep the table bounded without ever discarding an unresolved write.
      // Settled records rotate out oldest-first; when unresolved records fill
      // the whole quota, refuse this write atomically instead of losing state.
      const { total } = this.db
        .prepare('SELECT COUNT(*) AS total FROM mac_receipts WHERE owner=?')
        .get(owner) as unknown as { total: number };
      const overflow = Number(total) - MAX_RECEIPTS;
      if (overflow > 0) {
        const settled = this.db
          .prepare(
            `SELECT seq FROM mac_receipts
             WHERE owner=? AND status IN ('saved','observed','rejected')
             ORDER BY seq ASC LIMIT ?`,
          )
          .all(owner, overflow) as unknown as { seq: number }[];
        if (settled.length < overflow)
          throw Error('写入记录已达上限且仍有未决写入，请先核对结果后再试。');
        const remove = this.db.prepare('DELETE FROM mac_receipts WHERE seq=?');
        for (const { seq } of settled) remove.run(seq);
      }
      this.db.exec('COMMIT');
      return id;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve the original failure */
      }
      throw error;
    }
  }

  finish(id: string, status: ReceiptOutcome): void {
    if (!OUTCOMES.has(status)) throw Error('无效的写入状态。');
    // One conditional UPDATE keeps concurrent finishes atomic and makes a
    // confirmed receipt immutable: a delayed old callback cannot downgrade
    // saved to observed, upgrade observed to saved, or revive a rejection.
    const result = this.db
      .prepare(
        `UPDATE mac_receipts SET status=?, updated=?
         WHERE id=?
           AND (status IN ('pending','uncertain')
                OR (status=? AND status IN ('saved','observed')))`,
      )
      .run(status, Date.now(), id, status);
    if (Number(result.changes) === 1) return;
    const row = this.db.prepare('SELECT status FROM mac_receipts WHERE id=?').get(id) as unknown as
      | StoredStatus
      | undefined;
    if (!row) throw Error('未找到写入记录。');
    if (row.status === 'rejected') throw Error('已拒绝的写入不可更改状态。');
    if (row.status === 'saved' || row.status === 'observed')
      throw Error('已确认的写入不可更改状态。');
    throw Error('写入状态已变化，请核对结果。');
  }

  list(owner: string): ReceiptView[] {
    const rows = this.db
      .prepare(
        `SELECT id,request,name,target,digest,status,at,updated FROM mac_receipts
         WHERE owner=? ORDER BY seq DESC LIMIT ?`,
      )
      .all(owner, MAX_RECEIPTS) as unknown as ReceiptView[];
    return rows.map(({ id, request, name, target, digest, status, at, updated }) => ({
      id,
      request,
      name,
      target,
      digest,
      status,
      at,
      updated,
    }));
  }

  clear(owner: string): void {
    this.db.prepare('DELETE FROM mac_receipts WHERE owner=?').run(owner);
  }
}
