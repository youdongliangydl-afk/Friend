import type { DatabaseSync } from 'node:sqlite';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit,
  type CompanionOutgoingDraft, type DraftLocation, type SavedOutgoingDraft,
} from './companion-outgoing-contract';

const changed = '草稿已经变化，请回到原对话重新核对。';
const invalid = '请检查草稿内容和长度。';
const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;

export function draftText(value: unknown, limit = companionOutgoingBodyLimit): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || invisible.test(value)) throw Error(invalid);
  return value.replace(/\r\n?/g, '\n');
}

function field(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || /[\r\n\t]/u.test(value) || invisible.test(value))
    throw Error(invalid);
  return value;
}

// Saving an unfinished letter is allowed offline. Sending always passes through
// the stricter channel-specific normalization, grant check and live preview.
export function localDraft(draft: CompanionOutgoingDraft): CompanionOutgoingDraft {
  if (!draft || !['mail', 'lark'].includes(draft.kind)) throw Error(invalid);
  const to = field(draft.to, 254);
  const body = draftText(draft.body);
  if (draft.kind === 'lark') return { kind: 'lark', to, body };
  const from = draft.from === undefined ? '' : field(draft.from, 254);
  return { kind: 'mail', to, subject: field(draft.subject, companionOutgoingSubjectLimit), body, ...(from && { from }) };
}

export class OutgoingDraftStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number,
    private readonly sources?: (owner: string) => ReadonlyMap<string, number>) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_outgoing_drafts (
      owner TEXT NOT NULL, anchor TEXT NOT NULL, at INTEGER NOT NULL, updated INTEGER NOT NULL,
      version INTEGER NOT NULL, draft TEXT NOT NULL, receipt TEXT, PRIMARY KEY(owner, anchor)
    ) STRICT;`);
  }

  list(owner: string): SavedOutgoingDraft[] {
    const rows = this.db.prepare('SELECT * FROM pi_companion_outgoing_drafts WHERE owner=? ORDER BY updated DESC').all(owner);
    if (!rows.length) return [];
    const eligible = this.sources?.(owner);
    return rows.filter(row => !eligible || eligible.get(String(row.anchor)) === row.at).map(row => ({
        anchor: String(row.anchor), updated: Number(row.updated), version: Number(row.version),
        draft: JSON.parse(String(row.draft)), ...(row.receipt && { receipt: String(row.receipt) }),
      }));
  }

  check(owner: string, location: DraftLocation) {
    if (!location || typeof location.anchor !== 'string' || !location.anchor || location.anchor.length > 320 ||
        /\p{Cc}/u.test(location.anchor) || !Number.isSafeInteger(location.version)) throw Error(changed);
    const { anchor, version } = location;
    const at = this.sources ? this.sources(owner).get(anchor) : this.now();
    if (at === undefined || !Number.isSafeInteger(at)) throw Error(changed);
    const current = this.db.prepare(`SELECT d.at,d.version,d.receipt,r.status FROM pi_companion_outgoing_drafts d
      LEFT JOIN pi_companion_outgoing r ON r.owner=d.owner AND d.receipt=r.id
      WHERE d.owner=? AND d.anchor=?`).get(owner, anchor);
    if ((current?.version ?? 0) !== version || (this.sources && current && current.at !== at) ||
        (current?.receipt && current.status !== 'rejected')) throw Error(changed);
    return at;
  }

  save(owner: string, location: DraftLocation, value: CompanionOutgoingDraft) {
    const at = this.check(owner, location);
    const { anchor, version } = location;
    const draft = localDraft(value);
    this.db.prepare(`INSERT INTO pi_companion_outgoing_drafts (owner,anchor,at,updated,version,draft) VALUES (?,?,?,?,?,?)
      ON CONFLICT(owner,anchor) DO UPDATE SET updated=excluded.updated,version=excluded.version,draft=excluded.draft,receipt=NULL`)
      .run(owner, anchor, at, this.now(), version + 1, JSON.stringify(draft));
    return { anchor, version: version + 1 };
  }

  submitted(owner: string, location: DraftLocation, receipt: string) {
    const updated = this.db.prepare(`UPDATE pi_companion_outgoing_drafts SET receipt=?, updated=?, version=version+1
      WHERE owner=? AND anchor=? AND version=?`).run(receipt, this.now(), owner, location.anchor, location.version);
    if (updated.changes !== 1) throw Error(changed);
  }

  clear(owner: string, since: number, until: number) {
    this.db.prepare(`DELETE FROM pi_companion_outgoing_drafts WHERE owner=? AND
      (at BETWEEN ? AND ? OR updated BETWEEN ? AND ?)`).run(owner, since, until, since, until);
  }
}
