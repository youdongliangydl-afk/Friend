import { basename } from 'node:path';
import type { CaptureCache } from './capture-cache';
import type { DraftAttachmentStore } from './draft-attachments';
import type { StoredSession } from './catalog';
import type { PiHost } from './host';

function verified(host: PiHost, cache: CaptureCache, registry: DraftAttachmentStore, session: StoredSession) {
  try {
    const scope = host.draftMaterials.pasteScope(session);
    const paths = registry.pastedImages(session.id, scope, path =>
      basename(path).startsWith('粘贴图片-') && cache.owns(session.id, path));
    if (paths.length) return { scope, paths };
  } catch { /* Unavailable workspace or revoked selection. Keep the retry row. */ }
}

// Archive intentionally revokes the normal material scope, including external
// picks and queued snapshots. Carry only the verified paste records into the
// new generation, synchronously after that precise session update commits.
export function preserveDraftPastes(host: PiHost, cache: CaptureCache, registry: DraftAttachmentStore,
  session: StoredSession) {
  if (session.kind !== 'chat' || session.taskId || session.privateAssignmentHistory) return;
  const prior = verified(host, cache, registry, session);
  if (!prior) return;
  const archived = session.archived;
  return () => {
    if (session.archived === archived) return;
    try {
      const next = host.draftMaterials.pasteScope(session, true);
      registry.rebindPastes(session.id, prior.paths, prior.scope, next);
    } catch { /* The session or project became unavailable. Do not renew a grant. */ }
  };
}

export function archivedDraftPastes(host: PiHost, cache: CaptureCache, registry: DraftAttachmentStore,
  drafts: Record<string, string[]>) {
  const parked: Record<string, string[]> = {};
  for (const [id, selected] of Object.entries(drafts)) {
    const session = host.catalog.sessions.get(id);
    if (!session?.archived) continue;
    const record = verified(host, cache, registry, session);
    if (record) parked[id] = record.paths.filter(path => selected.includes(path));
  }
  return parked;
}
