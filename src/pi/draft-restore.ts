import type { DatabaseSync } from 'node:sqlite';
import { voiceTurnId } from './personal-voice-contract';
import type { PiCatalog, StoredSession } from './catalog';
import type { DraftRestoreRequest, DraftSave, DraftSnapshot, MessageQuote, QueueItem } from './shared';

export interface RestoredDraft {
  opId: string;
  requestId: string;
  /** Valid only on the revision created by this operation. Offsets use JS string units. */
  appendAt?: number;
  attachments: string[];
  replyTo?: MessageQuote;
  missing: number;
}

type Materials = Pick<RestoredDraft, 'attachments' | 'replyTo' | 'missing'>;
interface DraftOwner {
  catalog: PiCatalog;
  changed(id: string): void;
  recoverDraftMaterials?(
    session: StoredSession,
    draft: Pick<QueueItem, 'attachments' | 'replyTo'>,
    requestId?: string,
  ): Materials;
}

/** No message copies in the receipt log. A superseded receipt cannot resurrect a deleted draft. */
export function installDraftRestore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pi_draft_restores (
      sid TEXT NOT NULL, op_id TEXT NOT NULL, request_id TEXT NOT NULL,
      queue_revision INTEGER NOT NULL, draft_revision INTEGER NOT NULL,
      PRIMARY KEY(sid,op_id), UNIQUE(sid,request_id,queue_revision)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS clear_pi_draft_restores AFTER DELETE ON sessions BEGIN
      DELETE FROM pi_draft_restores WHERE sid=OLD.id;
    END;
  `);
}

function checkRevision(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('草稿或消息修订无效。');
}

function checkId(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || value.includes('\0'))
    throw Error('取回操作编号无效。');
}

function checkDraft(value: string) {
  if (typeof value !== 'string' || value.includes('\0')) throw Error('草稿无效。');
  if (value.length > 180000) throw Error('合并后的草稿太长，请先缩短现有内容。');
}

function materials(
  owner: DraftOwner,
  s: StoredSession,
  draft: Pick<QueueItem, 'attachments' | 'replyTo'>,
  id?: string,
): Materials {
  // Never promote old file paths (or an unavailable material verifier) to new grants.
  return (
    owner.recoverDraftMaterials?.(s, draft, id) ?? {
      attachments: [],
      missing: draft.attachments.length + Number(!!draft.replyTo),
    }
  );
}

export function readDraft(owner: DraftOwner, s: StoredSession, opId?: string): DraftSnapshot {
  const revision = s.draftRevision ?? 0;
  const restored = s.draftRestore;
  if (opId !== undefined) checkId(opId);
  const receipt =
    opId === undefined
      ? undefined
      : owner.catalog.db
          .prepare('SELECT draft_revision FROM pi_draft_restores WHERE sid=? AND op_id=?')
          .get(s.id, opId);
  const status =
    opId === undefined
      ? 'current'
      : !receipt
        ? 'unknown'
        : receipt.draft_revision === revision && restored?.opId === opId
          ? 'restored'
          : 'conflict';
  const visible = restored && materials(owner, s, restored);
  return {
    status,
    revision,
    draft: s.draft ?? '',
    ...(s.draftDictated===true && s.draft?.trim() && {draftDictated:true}),
    editId: s.draftEditId,
    ...(restored && { opId: restored.opId, appendAt: restored.appendAt }),
    attachments: visible?.attachments ?? [],
    ...(visible?.replyTo && { replyTo: visible.replyTo }),
    missing: (restored?.missing ?? 0) + (visible?.missing ?? 0),
  };
}

function writeDraft(catalog: PiCatalog, s: StoredSession, next: StoredSession) {
  // Use UPDATE, not INSERT OR REPLACE. The session deletion triggers own the cleanup.
  const updated = catalog.db
    .prepare(
      `
    UPDATE sessions SET data=? WHERE id=? AND COALESCE(json_extract(data,'$.draftRevision'),0)=?
  `,
    )
    .run(JSON.stringify(next), s.id, s.draftRevision ?? 0);
  if (updated.changes !== 1) throw Error('草稿或会话已变化，请重新核对。');
}

/** The UI can drop a recovered reference, never mint one. New picks stay in the normal picker path. */
export function saveDraft(owner: DraftOwner, s: StoredSession, input: DraftSave): DraftSnapshot {
  checkDraft(input?.draft);
  checkRevision(input.revision);
  checkId(input.editId);
  if (input.revision !== (s.draftRevision ?? 0)) return { ...readDraft(owner, s), status: 'conflict' };
  const prior = s.draftRestore;
  const revision = input.revision + 1;
  let draftRestore: RestoredDraft | undefined;
  if (prior) {
    const keep = input.retain;
    if (
      keep &&
      (!Array.isArray(keep.attachments) ||
        keep.attachments.length > 20 ||
        keep.attachments.some((token) => !prior.attachments.includes(token)))
    )
      throw Error('草稿附件已变化，请重新选择。');
    const visible = materials(owner, s, prior);
    const attachments = keep
      ? visible.attachments.filter((token) => keep.attachments.includes(token))
      : visible.attachments;
    const replyTo = keep && !keep.quote ? undefined : visible.replyTo;
    const missing = keep?.clearMissing === true ? 0 : prior.missing + visible.missing;
    if (attachments.length || replyTo || missing)
      draftRestore = { opId: prior.opId, requestId: prior.requestId, attachments, replyTo, missing };
  }
  // Persist only a restrictive source marker, never a recording or an
  // expiring receipt. Clearing the editor starts a new keyboard draft.
  const draftDictated=s.kind==='assistant' && input.draft.trim() && input.draftDictated===true ? true as const : undefined;
  const next = { ...s, draftDictated, draft: input.draft, draftRevision: revision, draftEditId: input.editId, draftRestore };
  writeDraft(owner.catalog, s, next);
  Object.assign(s, next);
  owner.changed(s.id);
  return readDraft(owner, s);
}

export function validateRestore(input: DraftRestoreRequest) {
  checkId(input?.opId);
  checkId(input.requestId);
  checkRevision(input.queueRevision);
  checkRevision(input.draftRevision);
  checkDraft(input.draft);
}

export function restoreDraft(
  owner: DraftOwner,
  s: StoredSession,
  input: DraftRestoreRequest,
  resumedQuestion: (id: string) => boolean,
): DraftSnapshot {
  validateRestore(input);
  const { requestId, opId, queueRevision } = input;
  const catalog = owner.catalog;
  const prior = catalog.db
    .prepare(
      `
    SELECT request_id,queue_revision FROM pi_draft_restores WHERE sid=? AND op_id=?
  `,
    )
    .get(s.id, opId);
  if (prior) {
    if (prior.request_id !== requestId || prior.queue_revision !== queueRevision)
      throw Error('取回操作与原消息不匹配。');
    return readDraft(owner, s, opId);
  }
  if (input.draftRevision !== (s.draftRevision ?? 0)) return { ...readDraft(owner, s), status: 'conflict' };
  if (resumedQuestion(requestId)) throw Error('面板续接只能在原面板核对。');
  const pending = () => {
    const item = catalog.queueItem(requestId, s.id);
    if (item?.resumedQuestion) throw Error('面板续接只能在原面板核对。');
    if (
      !item ||
      item.id !== requestId ||
      item.status !== 'uncertain' ||
      (item.revision ?? 0) !== queueRevision ||
      catalog.internal(requestId, s.id)
    )
      throw Error('消息或修订已变化，请先核对待处理列表。');
    return item;
  };
  const item = pending();
  checkDraft(item.text);
  const draft = [input.draft, item.text].filter(Boolean).join('\n\n');
  checkDraft(draft);
  // Material verification may read files. Do it before BEGIN IMMEDIATE, then compare the exact
  // command again under the lock. The renderer never supplies the queued body, quote or paths.
  const recovered = materials(owner, s, item, requestId);
  const previous = s.draftRestore;
  const existing = previous && materials(owner, s, previous);
  if (existing?.replyTo && recovered.replyTo) throw Error('当前草稿已有引用，请先移除其中一条引用。');
  const attachments = [...new Set([...(existing?.attachments ?? []), ...recovered.attachments])];
  if (attachments.length > 20) throw Error('合并后附件超过 20 个，请先整理草稿。');
  const draftRestore: RestoredDraft = {
    opId,
    requestId,
    appendAt: draft.length - item.text.length,
    attachments,
    replyTo: recovered.replyTo ?? existing?.replyTo,
    // Only the user's request survives. Original conversation text was transient.
    missing: (previous?.missing ?? 0) + (existing?.missing ?? 0) + recovered.missing + (item.conversationReference ? 1 : 0),
  };
  const revision = input.draftRevision + 1;
  const draftDictated=s.kind==='assistant' && draft.trim() &&
    ((input.draft.trim() && input.draftDictated===true) || voiceTurnId(item.id)) ? true as const : undefined;
  const next = { ...s, draftDictated, draft, draftRestore, draftRevision: revision, draftEditId: undefined };
  catalog.atomic(() => {
    if (JSON.stringify(pending()) !== JSON.stringify(item) || (s.draftRevision ?? 0) !== input.draftRevision)
      throw Error('消息或草稿已变化，请重新核对。');
    // Persist the ownership of material references before the queue cleanup trigger runs.
    writeDraft(catalog, s, next);
    catalog.db
      .prepare(
        `
      INSERT INTO pi_draft_restores(sid,op_id,request_id,queue_revision,draft_revision) VALUES(?,?,?,?,?)
    `,
      )
      .run(s.id, opId, requestId, queueRevision, revision);
    if (!catalog.mark(requestId, s.id, 'discarded')) throw Error('消息已开始处理，请先核对。');
  });
  // The catalog map is live. Never publish a tentative draft if any SQL statement rolled back.
  Object.assign(s, next);
  owner.changed(s.id);
  return readDraft(owner, s, opId);
}
