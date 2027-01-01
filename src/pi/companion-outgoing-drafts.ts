import type { DatabaseSync } from 'node:sqlite';
import { sourceDigest } from './companion-sources-process';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, inquiryAnchor, linkedOutgoingAnchor,
  type CompanionOutgoingDraft, type DraftLocation, type LinkedOutgoingRules, type OutgoingRevision, type SavedOutgoingDraft,
} from './companion-outgoing-contract';
import { outgoingPrivacy } from './companion-outgoing-privacy';
import type { OutgoingRecipientProof } from './companion-outgoing-transport';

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

function versionKey(draft: CompanionOutgoingDraft) {
  return sourceDigest(draft.kind, draft.to.trim(), draft.kind === 'mail' ? draft.subject.trim() : '', draft.body.trim());
}

export interface OutgoingDraftDetails {
  rules?: LinkedOutgoingRules;
  recipient?: OutgoingRecipientProof & { binding: string; revision: number };
  revision?: OutgoingRevision;
  displayVersion?: number;
  correctionOf?: string;
  discarded?: true;
  originRequest?: string;
  voiceRevisionId?: string;
  pendingTurn?: { text: string; after: string; requestId: string };
}

export class OutgoingDraftStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number,
    private readonly sources?: (owner: string) => ReadonlyMap<string, number>,
    private readonly inquiryAt?: (owner: string, anchor: string) => number | undefined,
    private readonly linkedCurrent?: (owner: string, anchor: string) => boolean) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_outgoing_drafts (
      owner TEXT NOT NULL, anchor TEXT NOT NULL, at INTEGER NOT NULL, updated INTEGER NOT NULL,
      version INTEGER NOT NULL, draft TEXT NOT NULL, receipt TEXT, PRIMARY KEY(owner, anchor)
    ) STRICT;`);
    const columns = db.prepare("PRAGMA table_info(pi_companion_outgoing_drafts)").all();
    if (!columns.some(row => row.name === 'submittedBy'))
      db.exec('ALTER TABLE pi_companion_outgoing_drafts ADD COLUMN submittedBy TEXT');
    if (!columns.some(row => row.name === 'obsolete'))
      db.exec('ALTER TABLE pi_companion_outgoing_drafts ADD COLUMN obsolete TEXT');
    if (!columns.some(row => row.name === 'inquiryRevision'))
      db.exec('ALTER TABLE pi_companion_outgoing_drafts ADD COLUMN inquiryRevision TEXT');
    if (!columns.some(row => row.name === 'details'))
      db.exec('ALTER TABLE pi_companion_outgoing_drafts ADD COLUMN details TEXT');
  }

  list(owner: string): SavedOutgoingDraft[] {
    const rows = this.db.prepare('SELECT * FROM pi_companion_outgoing_drafts WHERE owner=? ORDER BY updated DESC').all(owner);
    if (!rows.length) return [];
    const eligible = this.sources?.(owner);
    return rows.filter(row => {
      const anchor = String(row.anchor);
      if (inquiryAnchor(anchor)) return this.inquiryAt?.(owner, anchor) === row.at;
      if (linkedOutgoingAnchor(anchor)) return this.linkedCurrent?.(owner, anchor) === true;
      return !eligible || eligible.get(anchor) === row.at;
    }).flatMap(row => {
      const draft = JSON.parse(String(row.draft)) as CompanionOutgoingDraft;
      const details = this.detailsFrom(row.details);
      if (details.discarded) return [];
      const privacy = outgoingPrivacy(draft, details.rules);
      return [{
        anchor: String(row.anchor), updated: Number(row.updated), version: Number(row.version),
        draft, ...(row.receipt && { receipt: String(row.receipt) }),
        ...(row.inquiryRevision && { inquiryRevision: String(row.inquiryRevision) }),
        ...(row.submittedBy && { submittedBy: JSON.parse(String(row.submittedBy)) }),
        ...(row.obsolete && row.obsolete === versionKey(draft) && { needsUpdate: true as const }),
        ...(details.voiceRevisionId && { voiceRevisionId: details.voiceRevisionId }),
        ...(details.displayVersion && { displayVersion: details.displayVersion }),
        ...(details.revision && { revision: details.revision }), ...(privacy && { privacy }),
        ...(details.correctionOf && { correctionOf: details.correctionOf }),
        ...(details.rules?.addressee && { addressee: details.rules.addressee }),
        ...(details.recipient && { recipient: { label: details.recipient.label } }),
        ...(details.rules?.requiresVerifiedRecipient && { requiresVerifiedRecipient: true as const }),
      }];
    });
  }

  private detailsFrom(value: unknown): OutgoingDraftDetails {
    return typeof value === 'string' ? JSON.parse(value) as OutgoingDraftDetails : {};
  }

  details(owner: string, anchor: string): OutgoingDraftDetails {
    return this.detailsFrom(this.db.prepare('SELECT details FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?')
      .get(owner, anchor)?.details);
  }

  discardedCorrections(owner: string) {
    return this.db.prepare(`SELECT anchor FROM pi_companion_outgoing_drafts
      WHERE owner=? AND json_extract(details, '$.discarded')=1`).all(owner).map(row => String(row.anchor));
  }

  hasPendingTurn(owner: string) {
    return !!this.db.prepare(`SELECT 1 FROM pi_companion_outgoing_drafts
      WHERE owner=? AND json_extract(details, '$.pendingTurn') IS NOT NULL LIMIT 1`).get(owner);
  }

  submission(owner: string, receipt: string): SavedOutgoingDraft | undefined {
    const row = this.db.prepare('SELECT anchor,updated,version,draft,submittedBy FROM pi_companion_outgoing_drafts WHERE owner=? AND receipt=?')
      .get(owner, receipt);
    if (!row?.submittedBy) return;
    return { anchor: String(row.anchor), updated: Number(row.updated), version: Number(row.version), receipt,
      draft: JSON.parse(String(row.draft)), submittedBy: JSON.parse(String(row.submittedBy)) };
  }

  updateDetails(owner: string, anchor: string, details: OutgoingDraftDetails) {
    this.db.prepare('UPDATE pi_companion_outgoing_drafts SET details=? WHERE owner=? AND anchor=?')
      .run(JSON.stringify(details), owner, anchor);
  }

  clearObsolete(owner: string, anchor: string) {
    this.db.prepare('UPDATE pi_companion_outgoing_drafts SET obsolete=NULL WHERE owner=? AND anchor=?').run(owner, anchor);
  }

  check(owner: string, location: DraftLocation) {
    if (!location || typeof location.anchor !== 'string' || !location.anchor || location.anchor.length > 320 ||
        /\p{Cc}/u.test(location.anchor) || !Number.isSafeInteger(location.version)) throw Error(changed);
    const { anchor, version } = location;
    const inquiry = inquiryAnchor(anchor);
    const linked = linkedOutgoingAnchor(anchor);
    const at = inquiry ? this.inquiryAt?.(owner, anchor) : linked
      ? this.linkedCurrent?.(owner, anchor) ? this.now() : undefined
      : this.sources ? this.sources(owner).get(anchor) : this.now();
    if (at === undefined || !Number.isSafeInteger(at)) throw Error(changed);
    const current = this.db.prepare(`SELECT d.at,d.version,d.receipt,d.details,r.status FROM pi_companion_outgoing_drafts d
      LEFT JOIN pi_companion_outgoing r ON r.owner=d.owner AND d.receipt=r.id
      WHERE d.owner=? AND d.anchor=?`).get(owner, anchor);
    if ((current?.version ?? 0) !== version || (!linked && (this.sources || inquiry) && current && current.at !== at) ||
        (current?.receipt && current.status !== 'rejected') || this.detailsFrom(current?.details).discarded) throw Error(changed);
    return linked && current ? Number(current.at) : at;
  }

  invalidate(owner: string, anchor: string, initial?: CompanionOutgoingDraft): 'submitted' | 'invalidated' {
    const row = this.db.prepare(`SELECT d.receipt,d.draft,r.status FROM pi_companion_outgoing_drafts d
      LEFT JOIN pi_companion_outgoing r ON r.owner=d.owner AND d.receipt=r.id
      WHERE d.owner=? AND d.anchor=?`).get(owner, anchor);
    if (row?.receipt && row.status !== 'rejected') return 'submitted';
    if (row || initial) {
      const draft = row ? JSON.parse(String(row.draft)) : localDraft(initial!);
      if (!row) this.save(owner, { anchor, version: 0 }, draft);
      this.db.prepare(`UPDATE pi_companion_outgoing_drafts SET obsolete=?,version=version+1
        WHERE owner=? AND anchor=?`).run(versionKey(draft), owner, anchor);
    }
    return 'invalidated';
  }

  checkReview(owner: string, location: DraftLocation, draft: CompanionOutgoingDraft) {
    this.check(owner, location);
    const row = this.db.prepare('SELECT obsolete FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?')
      .get(owner, location.anchor);
    if (row?.obsolete && row.obsolete === versionKey(draft)) throw Error('要求已变，请先更新草稿，再核对发送内容。');
  }

  save(owner: string, location: DraftLocation, value: CompanionOutgoingDraft, inquiryRevision?: string,
    overrides?: OutgoingDraftDetails) {
    const at = this.check(owner, location);
    const { anchor, version } = location;
    if (inquiryAnchor(anchor) !== !!inquiryRevision) throw Error(changed);
    const draft = localDraft(value);
    const current = this.db.prepare('SELECT draft,details FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?')
      .get(owner, anchor);
    const previous = current && JSON.parse(String(current.draft)) as CompanionOutgoingDraft;
    const details = { ...this.detailsFrom(current?.details), ...overrides };
    const changedText = !previous || JSON.stringify(previous) !== JSON.stringify(draft);
    if (changedText && !inquiryRevision) {
      details.displayVersion = (details.displayVersion ?? (previous ? 1 : 0)) + 1;
      if (previous) details.revision = { previous, canRestore: true };
    }
    if (details.recipient && (draft.kind !== 'lark' || details.recipient.to !== draft.to)) details.recipient = undefined;
    this.db.prepare(`INSERT INTO pi_companion_outgoing_drafts (owner,anchor,at,updated,version,draft,inquiryRevision,details) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,anchor) DO UPDATE SET updated=excluded.updated,version=excluded.version,draft=excluded.draft,
        inquiryRevision=excluded.inquiryRevision,details=excluded.details,receipt=NULL,submittedBy=NULL`)
      .run(owner, anchor, at, this.now(), version + 1, JSON.stringify(draft), inquiryRevision ?? null, JSON.stringify(details));
    return { anchor, version: version + 1 };
  }

  restore(owner: string, location: DraftLocation) {
    const stored = this.list(owner).find(item => item.anchor === location.anchor);
    const revision = this.details(owner, location.anchor).revision;
    if (!stored || !revision?.canRestore) throw Error(changed);
    const restored = { ...stored.draft, body: revision.previous.body };
    this.save(owner, location, restored);
    this.clearObsolete(owner, location.anchor);
    const details = this.details(owner, location.anchor);
    this.updateDetails(owner, location.anchor, { ...details, revision: undefined });
  }

  discardCorrection(owner: string, location: DraftLocation) {
    this.check(owner, location);
    const details = this.details(owner, location.anchor);
    if (!details.correctionOf) throw Error(changed);
    this.updateDetails(owner, location.anchor, { discarded: true, correctionOf: details.correctionOf });
    return details.correctionOf;
  }

  submitted(owner: string, location: DraftLocation, receipt: string, actor: {sender: string; label: string}) {
    const updated = this.db.prepare(`UPDATE pi_companion_outgoing_drafts SET receipt=?, submittedBy=?, updated=?, version=version+1
      WHERE owner=? AND anchor=? AND version=?`).run(receipt, JSON.stringify({ sender: actor.sender, label: actor.label }), this.now(), owner, location.anchor, location.version);
    if (updated.changes !== 1) throw Error(changed);
  }

  submittedDirect(owner: string, anchor: string, receipt: string, draft: CompanionOutgoingDraft,
    actor: { sender: string; label: string }, details: OutgoingDraftDetails) {
    const now = this.now();
    this.db.prepare(`INSERT INTO pi_companion_outgoing_drafts (owner,anchor,at,updated,version,draft,receipt,submittedBy,details)
      VALUES (?,?,?,?,1,?,?,?,?)`).run(owner, anchor, now, now, JSON.stringify(draft), receipt,
      JSON.stringify({ sender: actor.sender, label: actor.label }), JSON.stringify(details));
  }

  clear(owner: string, since: number, until: number) {
    this.db.prepare(`DELETE FROM pi_companion_outgoing_drafts WHERE owner=? AND
      (at BETWEEN ? AND ? OR updated BETWEEN ? AND ?)`).run(owner, since, until, since, until);
  }
}
