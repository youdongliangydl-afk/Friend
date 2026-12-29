import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { FrozenMaterial } from '../contracts';
import { assertMaterialBatch } from '../desktop/composer-materials';
import type { PiCatalog, StoredSession } from './catalog';
import { readTranscript } from './engine-history';
import type { MessageQuote } from './shared';
import type { ToWorker } from './wire';

const lifetime = 30 * 86400000;
const maxBytes = 128 * 1024 * 1024;
const maxEntries = 1000;
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const unavailable = '附件或引用已失效，请重新选择。';
export const isMaterialRef = (path: string) => path.startsWith('friend-attachment:');

// Explicitly editing a committed message uses only the bytes already validated by editedInput.
// A new request gets new handles; no handle, path or grant from the source branch is copied.
export function editedMaterials(
  input: Pick<Extract<ToWorker, { type: 'send' }>, 'text' | 'images' | 'materialIndex'>,
) {
  return (input.materialIndex?.files ?? []).map((file): FrozenMaterial => {
    if (!file.name || /[\/\x00-\x1f\x7f]/.test(file.name)) throw Error(unavailable);
    const common = { id: randomUUID(), name: file.name, summary: '原消息附件快照' };
    if (file.image === undefined) {
      const text = input.text.slice(file.start, file.start + file.size);
      return { ...common, kind: 'text', bytes: Buffer.byteLength(text), sha256: hash(text), text };
    }
    const image = input.images?.[file.image];
    const mediaType = image?.mimeType;
    if (
      !image ||
      !(
        mediaType === 'image/jpeg' ||
        mediaType === 'image/png' ||
        mediaType === 'image/gif' ||
        mediaType === 'image/webp'
      )
    )
      throw Error(unavailable);
    const bytes = Buffer.from(image.data, 'base64');
    return {
      ...common,
      kind: 'image',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      image: { mediaType, data: image.data },
    };
  });
}

// A draft handoff saves the session first and then clears the command in the same transaction.
// No stand-alone file to orphan or accidentally open through the project file APIs.
const inDraft = `EXISTS (
  SELECT 1 FROM sessions s WHERE s.id=pi_durable_materials.sid AND (
    s.data ->> '$.draftRestore.replyTo.draftRef'=pi_durable_materials.ref OR
    EXISTS (SELECT 1 FROM json_each(s.data,'$.draftRestore.attachments') WHERE value=pi_durable_materials.ref)
  )
)`;
const detached = `NOT EXISTS (SELECT 1 FROM commands c WHERE c.sid=pi_durable_materials.sid
  AND c.id=pi_durable_materials.request_id AND c.payload IS NOT NULL AND c.state IN ('queued','uncertain'))
  AND NOT ${inDraft}`;
const scopeFields = [
  'created',
  'workspace',
  'delegationRoot',
  'permission',
  'kind',
  'parentId',
  'taskId',
  'takeover',
  'archived',
  'isChild',
  'privateAssignmentHistory',
  'transcriptCwd',
];
const changed = scopeFields
  .map((field) => `(s.data ->> '$.${field}') IS NOT (NEW.data ->> '$.${field}')`)
  .join(' OR ');

export function installDurableMaterials(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_material_scopes (
      sid TEXT PRIMARY KEY, identity TEXT NOT NULL, token TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_durable_materials (
      ref TEXT PRIMARY KEY, sid TEXT NOT NULL, request_id TEXT NOT NULL, token TEXT NOT NULL,
      branch TEXT NOT NULL, anchor TEXT, authority TEXT NOT NULL, digest TEXT NOT NULL, snapshot TEXT,
      stored_bytes INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_durable_materials_request ON pi_durable_materials(sid,request_id);
    CREATE TRIGGER IF NOT EXISTS pi_material_revoke AFTER DELETE ON pi_material_scopes BEGIN
      DELETE FROM pi_durable_materials WHERE sid=OLD.sid;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_material_forget AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_material_scopes WHERE sid=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_material_drop_command AFTER DELETE ON commands BEGIN
      DELETE FROM pi_durable_materials WHERE sid=OLD.sid AND request_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pi_material_finish AFTER UPDATE OF state,payload ON commands
    WHEN NEW.payload IS NULL OR NEW.state IN ('discarded','consumed') BEGIN
      DELETE FROM pi_durable_materials WHERE sid=NEW.sid AND request_id=NEW.id
        AND (NEW.state!='discarded' OR NOT ${inDraft});
    END;
  `);
  // UPSERT checks both INSERT and UPDATE. Reverting a permission change
  // must never reactivate the old token, even if no material was read between changes.
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS pi_material_guard_${event} BEFORE ${event} ON sessions
      WHEN EXISTS (SELECT 1 FROM pi_material_scopes WHERE sid=NEW.id) BEGIN
        DELETE FROM pi_material_scopes WHERE sid=NEW.id AND EXISTS (
          SELECT 1 FROM sessions s WHERE s.id=NEW.id AND (
            ${changed} OR
            ((s.data ->> '$.piSessionId') IS NOT NULL AND
              ((s.data ->> '$.piSessionId') IS NOT (NEW.data ->> '$.piSessionId')
                OR (s.data ->> '$.file') IS NOT (NEW.data ->> '$.file')))
          )
        );
      END;
      CREATE TRIGGER IF NOT EXISTS pi_material_prune_${event} AFTER ${event} ON sessions BEGIN
        DELETE FROM pi_durable_materials WHERE sid=NEW.id AND ${detached};
      END;
    `);
  }
}

interface Binding {
  sid: string;
  token: string;
  branch: string;
  authority: string;
  anchor?: string;
}
interface PreparedRow {
  ref: string;
  snapshot: string | null;
  digest: string;
  size: number;
}
export interface PreparedMaterials extends Binding {
  requestId: string;
  expiresAt: number;
  attachments: string[];
  replyTo?: MessageQuote;
  rows: PreparedRow[];
}

// Called only inside PiCatalog.admit. Serialization, filesystem work and parsing are already done.
export function persistMaterials(db: DatabaseSync, prepared: PreparedMaterials) {
  const { sid, requestId, token, branch, anchor, authority, expiresAt, rows } = prepared;
  if (!db.prepare('SELECT 1 FROM pi_material_scopes WHERE sid=? AND token=?').get(sid, token))
    throw Error(unavailable);
  const total = db
    .prepare('SELECT count(*) AS n, coalesce(sum(stored_bytes),0) AS bytes FROM pi_durable_materials')
    .get()!;
  if (
    Number(total.n) + rows.length > maxEntries ||
    rows.reduce((n, row) => n + row.size, Number(total.bytes)) > maxBytes
  )
    throw Error('本地草稿附件暂存已满，请清理不需要的附件后重试。');
  const save = db.prepare(`INSERT INTO pi_durable_materials
    (ref,sid,request_id,token,branch,anchor,authority,digest,snapshot,stored_bytes,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows)
    save.run(
      row.ref,
      sid,
      requestId,
      token,
      branch,
      anchor ?? null,
      authority,
      row.digest,
      row.snapshot,
      row.size,
      expiresAt,
    );
}

function directory(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw Error(unavailable);
  return [path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
}
function branchKey(s: StoredSession) {
  if (!s.file && !s.piSessionId) return '';
  if (!s.file || !s.piSessionId) throw Error(unavailable);
  return hash(JSON.stringify([s.file, s.piSessionId, s.transcriptCwd]));
}

export class DurableMaterials {
  // Manager supplies the live Personal project or Work assignment. Never accept it over IPC.
  authority?: (s: StoredSession, requestId: string) => string;
  private readonly db: DatabaseSync;
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(
    private readonly catalog: PiCatalog,
    private readonly now = Date.now,
  ) {
    this.db = catalog.db;
    this.prune();
    this.timer = setInterval(() => {
      try {
        this.prune();
      } catch {
        /* Reads always enforce expiry independently. */
      }
    }, 3600000).unref();
  }
  close() {
    clearInterval(this.timer);
  }
  prune() {
    this.db.exec('DELETE FROM pi_material_scopes WHERE sid NOT IN (SELECT id FROM sessions)');
    this.db
      .prepare(
        `DELETE FROM pi_durable_materials WHERE expires_at<=? OR
      NOT EXISTS (SELECT 1 FROM pi_material_scopes g WHERE g.sid=pi_durable_materials.sid AND g.token=pi_durable_materials.token)
      OR (${detached})`,
      )
      .run(this.now());
  }
  dropRequests(sid: string, revoked: (id: string) => boolean) {
    const requests = this.db
      .prepare('SELECT DISTINCT request_id FROM pi_durable_materials WHERE sid=?')
      .all(sid);
    const drop = this.db.prepare('DELETE FROM pi_durable_materials WHERE sid=? AND request_id=?');
    for (const { request_id } of requests) if (revoked(String(request_id))) drop.run(sid, request_id);
  }
  revoke(sid: string) {
    this.db.prepare('DELETE FROM pi_material_scopes WHERE sid=?').run(sid);
  }
  // External picks and queued snapshots share a host-owned generation. A caller cannot
  // reissue it by replaying a cached renderer path after a move, deletion or re-grant.
  scope(s: StoredSession, issue = false): string {
    if (s.archived) throw Error(unavailable);
    return this.pasteScope(s, issue);
  }

  // A closed session cannot read files or issue picker grants. The desktop can
  // bind its own verified pasted images across the archive boundary. The same
  // database guard still rotates this generation on every scope change.
  pasteScope(s: StoredSession, issue = false): string {
    if (this.catalog.sessions.get(s.id) !== s || s.projectDiagnosis ||
        (s.archived && (s.kind !== 'chat' || s.taskId || s.privateAssignmentHistory))) throw Error(unavailable);
    const saved = this.db.prepare('SELECT token,identity FROM pi_material_scopes WHERE sid=?').get(s.id);
    if (!saved && !issue) throw Error(unavailable);
    let identity: string;
    try {
      identity = hash(
        JSON.stringify([
          s.id,
          s.created,
          s.kind,
          s.parentId,
          s.taskId,
          s.takeover,
          s.permission,
          s.transcriptCwd,
          directory(s.workspace),
          s.delegationRoot && directory(s.delegationRoot),
        ]),
      );
    } catch {
      this.revoke(s.id);
      throw Error(unavailable);
    }
    if (saved?.identity === identity) return String(saved.token);
    if (saved) this.revoke(s.id);
    if (!issue) throw Error(unavailable);
    const token = randomUUID();
    this.db
      .prepare('INSERT INTO pi_material_scopes(sid,identity,token) VALUES (?,?,?)')
      .run(s.id, identity, token);
    return token;
  }
  // The first worker may allocate its Pi session only after the initial message was admitted.
  bindFirstBranch(s: StoredSession) {
    this.db
      .prepare("UPDATE pi_durable_materials SET branch=? WHERE sid=? AND branch=''")
      .run(branchKey(s), s.id);
  }
  private context(s: StoredSession, issue = false) {
    const token = this.scope(s, issue);
    const branch = branchKey(s);
    const entries = s.file
      ? readTranscript(s.file, this.catalog.dir(s.id), s.transcriptCwd ?? s.workspace, s.piSessionId).branch
      : [];
    return { sid: s.id, token, branch, entries };
  }
  prepare(
    s: StoredSession,
    requestId: string,
    docs: FrozenMaterial[],
    replyTo?: MessageQuote,
  ): PreparedMaterials | undefined {
    if (!docs.length && !replyTo) return;
    assertMaterialBatch(docs);
    const { sid, token, branch, entries } = this.context(s, true);
    const rows: PreparedRow[] = docs.map((doc) => {
      const snapshot = JSON.stringify(doc);
      return {
        ref: 'friend-attachment:' + randomUUID() + '/' + doc.name,
        snapshot,
        digest: hash(snapshot),
        size: Buffer.byteLength(snapshot),
      };
    });
    const attachments = rows.map((row) => row.ref);
    // Store the digest of the host-resolved quote, including widget HTML. The renderer
    // receives the visible passage but never the widget source or an authorizing path.
    let quote: MessageQuote | undefined;
    if (replyTo) {
      const ref = randomUUID();
      rows.push({ ref, snapshot: null, digest: hash(JSON.stringify(replyTo)), size: 0 });
      quote = {
        ...replyTo,
        draftRef: ref,
        ...(replyTo.widget && { widget: { selection: replyTo.widget.selection } }),
      };
    }
    const authority = hash(this.authority?.(s, requestId) ?? '');
    return {
      sid,
      token,
      branch,
      authority,
      anchor: entries.at(-1)?.id,
      requestId,
      expiresAt: this.now() + lifetime,
      attachments,
      replyTo: quote,
      rows,
    };
  }
  private reader(s: StoredSession, requestId?: string, targetId?: string) {
    const { sid, token, branch, entries } = this.context(s);
    const anchors = new Set(entries.map((entry) => entry.id));
    const current = new Map<string, string>();
    const authority = (id: string) => {
      if (!current.has(id)) current.set(id, hash(this.authority?.(s, id) ?? ''));
      return current.get(id);
    };
    const select = this.db.prepare(`SELECT anchor,request_id,authority,digest FROM pi_durable_materials
      WHERE sid=? AND token=? AND branch=? AND ref=? AND expires_at>?
        AND ${requestId === undefined ? inDraft : 'request_id=?'}`);
    return (ref: string) => {
      const row = select.get(
        sid,
        token,
        branch,
        ref,
        this.now(),
        ...(requestId === undefined ? [] : [requestId]),
      );
      if (
        !row ||
        (row.anchor !== null && !anchors.has(String(row.anchor))) ||
        row.authority !== authority(String(row.request_id)) ||
        (targetId !== undefined && row.authority !== authority(targetId))
      )
        throw Error(unavailable);
      // Do not load the content itself before checking both the source and the destination.
      const result = this.db
        .prepare('SELECT snapshot FROM pi_durable_materials WHERE ref=? AND token=? AND digest=?')
        .get(ref, token, row.digest);
      if (!result) throw Error(unavailable);
      return { snapshot: result.snapshot, digest: row.digest };
    };
  }
  private readMaterial(read: ReturnType<DurableMaterials['reader']>, ref: string) {
    if (!isMaterialRef(ref)) throw Error(unavailable);
    const { snapshot, digest } = read(ref);
    if (typeof snapshot !== 'string' || hash(snapshot) !== digest) throw Error(unavailable);
    const doc = JSON.parse(snapshot) as FrozenMaterial;
    if (!ref.endsWith('/' + doc.name)) throw Error(unavailable);
    return doc;
  }
  assertDispatch(s: StoredSession, requestId: string) {
    const item = this.catalog.queueItem(requestId, s.id);
    if (!item || item.status !== 'queued') throw Error(unavailable);
    // An archived matter may have no user-selected attachments. Its files are checked by Manager.
    if (!item.attachments.length && !item.replyTo) return;
    const read = this.reader(s, requestId);
    for (const ref of item.attachments) this.readMaterial(read, ref);
    if (item.replyTo && (!item.replyTo.draftRef || read(item.replyTo.draftRef).snapshot !== null))
      throw Error(unavailable);
  }
  open(s: StoredSession, refs: string[], targetId?: string) {
    if (!refs.length) return [];
    const read = this.reader(s, undefined, targetId);
    const docs = refs.map((ref) => this.readMaterial(read, ref));
    assertMaterialBatch(docs);
    return docs;
  }
  verifyQuote(s: StoredSession, draft: MessageQuote, resolved: MessageQuote, targetId: string) {
    if (draft.draftRef === undefined) return;
    const row = this.reader(s, undefined, targetId)(draft.draftRef);
    if (row.snapshot !== null || row.digest !== hash(JSON.stringify(resolved))) throw Error(unavailable);
  }
  recover(
    s: StoredSession,
    draft: { attachments: string[]; replyTo?: MessageQuote },
    resolve: (quote: MessageQuote) => MessageQuote,
    requestId?: string,
  ) {
    let missing = 0;
    let read: ReturnType<DurableMaterials['reader']> | undefined;
    const reader = () => (read ??= this.reader(s, requestId));
    const attachments = draft.attachments.filter((ref) => {
      try {
        if (isMaterialRef(ref)) {
          this.readMaterial(reader(), ref);
          return true;
        }
      } catch {
        /* Missing, expired or stale materials require a fresh user choice. */
      }
      missing++;
      return false;
    });
    let replyTo: MessageQuote | undefined;
    if (draft.replyTo) {
      try {
        const { draftRef } = draft.replyTo;
        if (requestId !== undefined && !draftRef) throw Error(unavailable);
        const row = draftRef === undefined ? undefined : reader()(draftRef);
        const resolved = resolve(draft.replyTo);
        if (row && (row.snapshot !== null || row.digest !== hash(JSON.stringify(resolved))))
          throw Error(unavailable);
        replyTo = {
          ...resolved,
          ...(draftRef && { draftRef }),
          ...(resolved.widget && { widget: { selection: resolved.widget.selection } }),
        };
      } catch {
        missing++;
      }
    }
    return { attachments, replyTo, missing };
  }
}
