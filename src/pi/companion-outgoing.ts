import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, inquiryAnchor, linkedOutgoingAnchor, outgoingSentScope,
  type CompanionOutgoingCommand, type CompanionOutgoingDraft, type CompanionOutgoingKind, type LinkedOutgoingRules,
  type CompanionOutgoingPreview, type DraftLocation, type CompanionOutgoingReceipt, type CompanionOutgoingView, type OutgoingInquiry,
  type OutgoingSubmission, type SavedOutgoingDraft,
} from './companion-outgoing-contract';
import { addressedTo, dialogueDrafts, outgoingMarkedRevision } from './companion-outgoing-cards';
import { changedOutgoingChannel, changesRecipient, outgoingDraftTurn } from './companion-outgoing-dialogue';
import type { Message } from './shared';
import { OutgoingDraftStore, draftText, type OutgoingDraftDetails } from './companion-outgoing-drafts';
import { noOutgoingEntryCode, outgoingPrivacy } from './companion-outgoing-privacy';
import { checkInquiry, checkInquiryRecipient, inquiryChanged, inquiryDraft, inquiryUnavailable } from './companion-outgoing-inquiry';
import { companionOutgoingMail, outgoingEmail } from './companion-outgoing-mail';
import {
  companionOutgoingLark, outgoingFingerprint, outgoingLarkChats, outgoingSender, outgoingTarget,
  type OutgoingActor, type OutgoingAttempt, type OutgoingContext, type OutgoingGrant, type OutgoingRecipientProof, type OutgoingTransport,
} from './companion-outgoing-transport';
import { companionSourceBinding } from './companion-sources';
import { sourceDigest } from './companion-sources-process';
import { validateSourceScope } from './companion-sources-scope';

const previewLifetime = 10 * 60_000;
const operations = ['outgoingInquiry', 'outgoingSave', 'outgoingRevise', 'outgoingPreview', 'outgoingConfirm', 'outgoingCancel',
  'outgoingVerify', 'outgoingStop', 'outgoingFindRecipients', 'outgoingChooseRecipient', 'outgoingRestore', 'outgoingDiscardCorrection'] as const;
const invalid = '外发请求无效，请重新预览。';
const expired = '这次预览已失效，请重新核对并确认。';
const authorizationChanged = '连接范围或发送身份已变化，请重新预览。';
const revoked = '请在「应用与服务」中确认该连接和读取范围。';
const actionRunning = '正在处理当前外发操作，请稍候。';
const duplicate = '同一内容的前一次外发仍在核实，请先查看回执。';
const privateDraft = '疑似含入场码，请修改正文。';
const recipientChanged = '请重新核对收件人。';
const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;
const chatId = /^oc_[A-Za-z0-9_-]{4,125}$/;
const token = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

type InquiryReview = Pick<OutgoingInquiry, 'revision' | 'expires' | 'at' | 'addressee'> & { anchor: string };
type Preview = { location?: DraftLocation; view: CompanionOutgoingPreview; grant: OutgoingGrant; actor: OutgoingActor;
  inquiry?: InquiryReview; details: OutgoingDraftDetails };
type ReceiptRow = OutgoingAttempt & {
  binding: string;
  mailAccount: string | null;
  inquiryKey: string | null;
  status: CompanionOutgoingReceipt['status'];
  checkedAt: number | null;
  verification: CompanionOutgoingReceipt['verification'] | null;
  stopped: number;
  hidden: number;
  submission: string | null;
};
type TimeRange = { since?: number; until?: number };
type SubmissionDetails = Omit<OutgoingSubmission, 'draft' | 'sender' | 'senderLabel' | 'summary'>;
type RecipientChoices = { location: DraftLocation; grant: OutgoingGrant; expires: number;
  options: (OutgoingRecipientProof & { id: string })[] };

export interface CompanionOutgoingOptions {
  grant: (owner: string, kind: CompanionOutgoingKind) => OutgoingGrant | undefined;
  transports?: Partial<Record<CompanionOutgoingKind, OutgoingTransport>>;
  now?: () => number;
  sources?: (owner: string) => ReadonlyMap<string, number>;
  inquiry?: (owner: string, anchor: string) => OutgoingInquiry | undefined;
  beforeInquiryConfirm?: (owner: string, anchor: string) => Promise<void>;
  revise?: (owner: string, anchor: string, body: string, instruction: string) => Promise<string>;
  messages?: (owner: string) => readonly Message[];
  linkedCurrent?: (owner: string, anchor: string) => boolean;
  beforeLinkedConfirm?: (owner: string, anchor: string) => Promise<void>;
  onDiscardLinkedCorrection?: (owner: string, anchor: string, originalAnchor: string) => void;
  announce?: (owner: string, text: string, anchor: string | undefined, receiptId: string) => void;
}

export function isCompanionOutgoingCommand(command: { op?: unknown }): command is CompanionOutgoingCommand {
  return operations.some((op) => op === command?.op);
}

function onlyFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))) throw Error(invalid);
  return value as Record<string, unknown>;
}

function normalizeDraft(input: unknown): CompanionOutgoingDraft {
  const value = onlyFields(input, ['kind', 'to', 'body', 'subject', 'from']);
  if (typeof value.body !== 'string' || value.body.length > companionOutgoingBodyLimit || !value.body.trim() ||
      invisible.test(value.body) || typeof value.to !== 'string') throw Error('请输入有效的收件人和正文。');
  const body = value.body.replace(/\r\n?/g, '\n');
  if (value.kind === 'lark') {
    onlyFields(value, ['kind', 'to', 'body']);
    const to = value.to.trim();
    if (!chatId.test(to)) throw Error('请选择已授权的飞书会话 ID（oc_…）。');
    if (/<\/?\s*at(?:\s|[/>])/iu.test(body)) throw Error('本次只发送纯文字，请移除飞书的 @ 提及标记。');
    return { kind: 'lark', to, body };
  }
  if (value.kind !== 'mail') throw Error(invalid);
  const to = outgoingEmail(value.to.trim());
  const from = value.from === undefined ? undefined
    : outgoingEmail(typeof value.from === 'string' ? value.from.trim() : value.from);
  if (!to || (value.from !== undefined && !from)) throw Error('请填写一个完整、有效的邮件地址。');
  if (typeof value.subject !== 'string' || value.subject.length > companionOutgoingSubjectLimit ||
      !value.subject.trim() || /[\r\n\t]/u.test(value.subject) || invisible.test(value.subject))
    throw Error('请输入有效的邮件主题。');
  return { kind: 'mail', to, subject: value.subject, body, ...(from && { from }) };
}

function sameGrant(left: OutgoingGrant | undefined, right: OutgoingGrant) {
  return left?.revision === right.revision && left.scope === right.scope && left.binding === right.binding;
}

function submittedMeeting(body: string) {
  const times = new Set(body.split(/[，,。；;！!？?\n]/u).flatMap(clause => {
    if (!/(?:碰面|见面|碰头|集合|见)\s*$/u.test(clause) || /如果|能否|是否|等|待|原定|不|别|改|或|可能|取消|暂定/u.test(clause)) return [];
    return clause.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/gu) ?? [];
  }));
  return times.size === 1 ? `${[...times][0]} 碰面消息` : undefined;
}

// A folder grant may be changed from Inbox to Sent. Verification may only
// follow that change when the exact sending account is still authorized.
function mailAccount(owner: string, identity: string) {
  return sourceDigest('outgoing-mail-account-v1', owner, identity);
}

function submittedVersion(row: ReceiptRow, saved?: SavedOutgoingDraft): OutgoingSubmission | undefined {
  if (!saved?.submittedBy || outgoingFingerprint(saved.draft) !== row.fingerprint ||
      outgoingSender(saved.submittedBy.sender) !== row.sender) return;
  const details = row.submission ? JSON.parse(row.submission) as SubmissionDetails : {};
  return { ...details, anchor: saved.anchor, draft: saved.draft, sender: saved.submittedBy.sender,
    senderLabel: saved.submittedBy.label, summary: submittedMeeting(saved.draft.body) };
}

function publicReceipt(row: ReceiptRow, saved?: SavedOutgoingDraft): CompanionOutgoingReceipt {
  const submission = submittedVersion(row, saved);
  return {
    id: row.id, kind: row.kind, status: row.status, at: row.at,
    ...(row.providerId && { providerId: row.providerId }),
    ...(row.stopped === 1 && { stopped: true }),
    ...(row.checkedAt !== null && { checkedAt: row.checkedAt }),
    ...(row.verification && { verification: row.verification }),
    ...(submission && { submission }),
  };
}

/** Only the explicitly confirmed Personal main-chat command calls a transport's send. */
export class CompanionOutgoing {
  private readonly drafts: OutgoingDraftStore;
  private readonly previews = new Map<string, Preview>();
  private readonly reviews = new Map<string, { id: string; anchor?: string; text: string; expires: number }>();
  private readonly previewRequests = new Map<string, { anchor?: string }>();
  private readonly choices = new Map<string, RecipientChoices>();
  private readonly operations = new Map<string, { controller: AbortController; kind: CompanionOutgoingKind }>();
  private readonly now: () => number;
  private readonly transports: Record<CompanionOutgoingKind, OutgoingTransport>;

  constructor(private readonly db: DatabaseSync, private readonly opts: CompanionOutgoingOptions) {
    this.now = opts.now ?? Date.now;
    this.drafts = new OutgoingDraftStore(db, this.now, opts.sources, (owner, anchor) => opts.inquiry?.(owner, anchor)?.at, opts.linkedCurrent);
    this.transports = {
      mail: opts.transports?.mail ?? companionOutgoingMail(),
      lark: opts.transports?.lark ?? companionOutgoingLark(),
    };
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_outgoing (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL,
      binding TEXT NOT NULL, fingerprint TEXT NOT NULL, target TEXT NOT NULL, sender TEXT NOT NULL,
      status TEXT NOT NULL, at INTEGER NOT NULL, providerId TEXT, checkedAt INTEGER, verification TEXT,
      stopped INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, mailAccount TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pi_companion_outgoing_recent ON pi_companion_outgoing(owner, at);
    CREATE UNIQUE INDEX IF NOT EXISTS pi_companion_outgoing_unresolved
      ON pi_companion_outgoing(owner, kind, fingerprint) WHERE status IN ('sending', 'queued', 'unknown');
    UPDATE pi_companion_outgoing SET status='unknown' WHERE status='sending';`);
    if (!db.prepare("SELECT name FROM pragma_table_info('pi_companion_outgoing') WHERE name='mailAccount'").get())
      db.exec('ALTER TABLE pi_companion_outgoing ADD COLUMN mailAccount TEXT');
    if (!db.prepare("SELECT name FROM pragma_table_info('pi_companion_outgoing') WHERE name='inquiryKey'").get())
      db.exec('ALTER TABLE pi_companion_outgoing ADD COLUMN inquiryKey TEXT');
    if (!db.prepare("SELECT name FROM pragma_table_info('pi_companion_outgoing') WHERE name='submission'").get())
      db.exec('ALTER TABLE pi_companion_outgoing ADD COLUMN submission TEXT');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pi_companion_outgoing_inquiry
      ON pi_companion_outgoing(owner, inquiryKey) WHERE inquiryKey IS NOT NULL AND status!='rejected'`);
  }

  private grant(owner: string, kind: CompanionOutgoingKind): OutgoingGrant | undefined {
    const grant = this.opts.grant(owner, kind);
    if (!grant || !/^[a-f0-9]{64}$/.test(grant.binding) || !Number.isSafeInteger(grant.revision)) return;
    try { return { ...grant, scope: validateSourceScope(kind, grant.scope) }; }
    catch { return; }
  }

  private livePreview(owner: string) {
    const preview = this.previews.get(owner);
    if (!preview) return;
    try {
      if (this.now() >= preview.view.expires || !sameGrant(this.grant(owner, preview.view.draft.kind), preview.grant))
        throw Error(expired);
      if (preview.location) this.drafts.check(owner, preview.location);
      if (preview.inquiry) this.checkInquiryReview(owner, preview.inquiry, preview.view.draft);
    } catch {
      this.previews.delete(owner);
      return;
    }
    return preview;
  }

  view(owner: string): CompanionOutgoingView {
    this.syncDialogue(owner);
    const mail = this.grant(owner, 'mail');
    const lark = this.grant(owner, 'lark');
    const larkChats = lark ? outgoingLarkChats(lark.scope) : [];
    const available: CompanionOutgoingKind[] = [];
    if (mail) available.push('mail');
    if (larkChats.length) available.push('lark');
    const drafts = this.drafts.list(owner);
    const discardedCorrections = this.drafts.discardedCorrections(owner);
    const submitted = new Map(drafts.flatMap(draft => draft.receipt ? [[draft.receipt, draft] as const] : []));
    const current = this.livePreview(owner)?.view;
    if (current?.anchor && !drafts.some(draft => draft.anchor === current.anchor)) this.previews.delete(owner);
    const visible = this.previews.get(owner)?.view;
    const preview = visible && { ...visible, draft: { ...visible.draft },
      ...(visible.privacy && { privacy: { ...visible.privacy } }),
      ...(visible.revision && { revision: { ...visible.revision, previous: { ...visible.revision.previous } } }),
    };
    // Older unresolved operations still need their verify and stop controls.
    const receipts = this.db.prepare(`SELECT * FROM pi_companion_outgoing
      WHERE owner=? AND hidden=0 AND (
        (stopped=0 AND status IN ('sending','queued','unknown')) OR
        id IN (SELECT receipt FROM pi_companion_outgoing_drafts WHERE owner=?) OR rowid IN (
          SELECT rowid FROM pi_companion_outgoing WHERE owner=? AND hidden=0 ORDER BY at DESC, rowid DESC LIMIT 24
        )
      ) ORDER BY at DESC, rowid DESC`).all(owner, owner, owner) as unknown as ReceiptRow[];
    const notice = this.reviews.get(owner);
    const choices = this.choices.get(owner);
    const recipientChoices = choices && choices.expires > this.now() && sameGrant(lark, choices.grant) ? {
      anchor: choices.location.anchor, options: choices.options.map(({ id, label, detail }) => ({ id, label, ...(detail && { detail }) })),
    } : undefined;
    const reviewNotice = notice?.text && this.now() < notice.expires ?
      { id: notice.id, anchor: notice.anchor, text: notice.text } : undefined;
    return { available, larkChats, drafts, ...(reviewNotice && { reviewNotice }), ...(preview && { preview }), ...(mail && { mailScope: mail.scope }),
      ...(recipientChoices && { recipientChoices }),
      ...(discardedCorrections.length && { discardedCorrections }),
      receipts: receipts.map(row => ({
        ...publicReceipt(row, submitted.get(row.id) ?? (row.submission ? this.drafts.submission(owner, row.id) : undefined)),
        ...(row.inquiryKey && !this.canVerifyInquiry(owner, row) && { verificationBlocked: true as const }),
      })) };
  }

  private row(owner: string, id: string) {
    return this.db.prepare('SELECT * FROM pi_companion_outgoing WHERE owner=? AND id=? AND hidden=0')
      .get(owner, id) as unknown as ReceiptRow | undefined;
  }

  linkedSubmission(owner: string, anchor: string): CompanionOutgoingReceipt['status'] | undefined {
    if (!linkedOutgoingAnchor(anchor)) return;
    return this.db.prepare(`SELECT r.status FROM pi_companion_outgoing_drafts d
      JOIN pi_companion_outgoing r ON r.owner=d.owner AND r.id=d.receipt
      WHERE d.owner=? AND d.anchor=? AND r.hidden=0`).get(owner, anchor)?.status as CompanionOutgoingReceipt['status'] | undefined;
  }

  replySubmission(owner: string, receiptId: string) {
    const row = this.row(owner, receiptId);
    const saved = row && this.drafts.submission(owner, receiptId);
    const submission = row && submittedVersion(row, saved);
    if (row?.status !== 'accepted' || !submission || !submission.anchor ||
        this.grant(owner, row.kind)?.binding !== row.binding || !row.providerId) return;
    const { draft, recipient } = submission;
    return { anchor: submission.anchor, at: row.at, kind: draft.kind, to: draft.to, body: draft.body,
      ...(draft.kind === 'mail' && { subject: draft.subject }), recipientLabel: recipient,
      grantBinding: row.binding, providerId: row.providerId };
  }

  replySubmissionAt(owner: string, anchor: string) {
    const id = this.db.prepare('SELECT receipt FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?').get(owner, anchor)?.receipt;
    return typeof id === 'string' ? this.replySubmission(owner, id) : undefined;
  }

  requestForAnchor(owner: string, anchor: string) {
    const revision = this.drafts.details(owner, anchor).originRequest;
    if (revision) return revision;
    const messages = this.opts.messages?.(owner) ?? [];
    const position = messages.findIndex(item => item.id === anchor);
    if (position < 1) return;
    const source = messages.slice(0, position).findLast(item => item.role === 'user');
    return source?.personalTurn?.requestId ?? source?.id;
  }

  private unresolved(owner: string, kind: CompanionOutgoingKind, fingerprint: string) {
    return !!this.db.prepare(`SELECT id FROM pi_companion_outgoing WHERE owner=? AND kind=? AND fingerprint=?
      AND status IN ('sending', 'queued', 'unknown')`).get(owner, kind, fingerprint);
  }

  private context(
    owner: string, kind: CompanionOutgoingKind, grant: OutgoingGrant, signal: AbortSignal,
    checkPreview: () => void = () => {},
  ): OutgoingContext {
    const check = () => {
      signal.throwIfAborted();
      if (!sameGrant(this.grant(owner, kind), grant)) throw Error(authorizationChanged);
      checkPreview();
    };
    return { grant, signal, check, checkActor(actor) {
      check();
      if (companionSourceBinding(owner, kind, grant.scope, actor.identity) !== grant.binding)
        throw Error(authorizationChanged);
    } };
  }

  private async exclusive(owner: string, kind: CompanionOutgoingKind, perform: (signal: AbortSignal) => Promise<void>) {
    if (this.operations.has(owner)) throw Error(actionRunning);
    const controller = new AbortController();
    this.operations.set(owner, { controller, kind });
    try { await perform(controller.signal); }
    finally {
      this.previewRequests.delete(owner);
      this.operations.delete(owner);
    }
  }

  /** Invalidate pending identity lookups as well as ready previews, without
   * interrupting receipt verification or a submission already recorded. */
  cancelReview(owner: string, anchor?: string) {
    let cancelled = false;
    if (!anchor || this.reviews.get(owner)?.anchor === anchor) cancelled = this.reviews.delete(owner) || cancelled;
    if (!anchor || this.previewRequests.get(owner)?.anchor === anchor) cancelled = this.previewRequests.delete(owner) || cancelled;
    if (!anchor || this.previews.get(owner)?.view.anchor === anchor) cancelled = this.previews.delete(owner) || cancelled;
    if (!anchor || this.choices.get(owner)?.location.anchor === anchor) cancelled = this.choices.delete(owner) || cancelled;
    return cancelled;
  }

  /** Called only for an explicit change to this exact linked instruction. */
  invalidateDraft(owner: string, anchor: string, initial?: CompanionOutgoingDraft) {
    this.cancelReview(owner, anchor);
    return this.drafts.invalidate(owner, anchor, initial);
  }

  invalidateUnsentCorrections(owner: string, originalAnchor: string) {
    const pending = this.drafts.list(owner).filter(item => item.correctionOf === originalAnchor && !item.receipt && !item.needsUpdate);
    for (const item of pending) this.invalidateDraft(owner, item.anchor);
    return pending.length > 0;
  }

  forgetLinkedDraft(owner: string, anchor: string) {
    if (!linkedOutgoingAnchor(anchor)) throw Error(invalid);
    this.cancelReview(owner, anchor);
    this.db.prepare('DELETE FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?').run(owner, anchor);
  }

  prepareLinkedDraft(owner: string, anchor: string, value: CompanionOutgoingDraft, rules?: LinkedOutgoingRules,
    correctionOf?: string, originalRecipient?: OutgoingDraftDetails['recipient']) {
    if (!linkedOutgoingAnchor(anchor) || !this.opts.linkedCurrent?.(owner, anchor)) throw Error(invalid);
    const before = this.drafts.list(owner).find(item => item.anchor === anchor);
    const details = this.drafts.details(owner, anchor);
    const nextRules = { ...details.rules, ...rules };
    // A name coming from an invitation never becomes a destination. Retain an
    // explicit selection for the same name and channel across wording changes.
    const retained = details.recipient && details.rules?.addressee === nextRules.addressee ? details.recipient : undefined;
    const selected = retained ?? (!before ? originalRecipient : undefined);
    const recipient = selected && value.kind === 'lark' && (!value.to || value.to === selected.to) ? selected : undefined;
    const draft = recipient ? { ...value, to: recipient.to } : value;
    const location = { anchor, version: before?.version ?? 0 };
    if (!before || before.needsUpdate || JSON.stringify(before.draft) !== JSON.stringify(draft) ||
        JSON.stringify(details.rules) !== JSON.stringify(nextRules)) {
      this.cancelReview(owner, anchor);
      this.drafts.save(owner, location, draft, undefined, { rules: nextRules, recipient, correctionOf });
      this.drafts.clearObsolete(owner, anchor);
    }
    return this.drafts.list(owner).find(item => item.anchor === anchor)!;
  }

  private reusableRecipient(owner: string, receipt: ReceiptRow | undefined, draft: CompanionOutgoingDraft,
    prior?: OutgoingDraftDetails['recipient']) {
    if (draft.kind !== 'lark' || !prior || prior.to !== draft.to) return;
    const grant = this.grant(owner, 'lark');
    if (grant && grant.binding === receipt?.binding && prior.binding === grant.binding && outgoingLarkChats(grant.scope).includes(prior.to))
      return prior;
  }

  prepareLinkedCorrection(owner: string, originalAnchor: string, anchor: string, draft: CompanionOutgoingDraft,
    rules?: LinkedOutgoingRules) {
    if (originalAnchor === anchor || !linkedOutgoingAnchor(originalAnchor)) throw Error(expired);
    const id = this.db.prepare('SELECT receipt FROM pi_companion_outgoing_drafts WHERE owner=? AND anchor=?')
      .get(owner, originalAnchor)?.receipt;
    const receipt = typeof id === 'string' ? this.row(owner, id) : undefined;
    const original = receipt?.status === 'accepted' ? submittedVersion(receipt, this.drafts.submission(owner, receipt.id)) : undefined;
    if (!original) throw Error(expired);
    const details = this.drafts.details(owner, originalAnchor);
    const addressee = rules?.addressee?.normalize('NFKC').trim();
    const sameAddressee = !!addressee && addressee === details.rules?.addressee?.normalize('NFKC').trim();
    const sameChannel = original.draft.kind === draft.kind;
    const grant = this.grant(owner, draft.kind);
    const sameBinding = grant?.binding === receipt?.binding;
    const prior = this.reusableRecipient(owner, receipt, original.draft, details.recipient);
    const recipient = sameChannel && sameAddressee && prior && (!draft.to || draft.to === prior.to) ? prior : undefined;
    // A new recipient must be selected again. A proposed address equal to the
    // old one cannot prove a changed person, even when sent by the invite host.
    const email = draft.kind === 'mail' ? outgoingEmail(draft.to.trim()) : undefined;
    const sameMail = draft.kind === 'mail' && sameChannel && sameAddressee && sameBinding;
    const to = draft.kind === 'lark' ? '' : sameMail && !email ? original.draft.to
      : email && (sameMail || email !== original.draft.to) ? email : '';
    const combined: LinkedOutgoingRules = { ...details.rules, ...rules, addressee: rules?.addressee,
      ...(draft.kind === 'lark' && { requiresVerifiedRecipient: true }) };
    return this.prepareLinkedDraft(owner, anchor, { ...draft, to }, combined, originalAnchor, recipient);
  }

  private draftDetails(owner: string, anchor: string): OutgoingDraftDetails {
    const details = this.drafts.details(owner, anchor);
    if (linkedOutgoingAnchor(anchor) || inquiryAnchor(anchor)) return details;
    const messages = this.opts.messages?.(owner);
    const card = messages && dialogueDrafts(messages, { available: [], larkChats: [], receipts: [] }).cards.get(anchor);
    if (!card) return details;
    return { ...details, rules: {
      ...details.rules,
      ...(card.noEntryCode && { noEntryCode: true }),
      ...(card.requiresVerifiedRecipient && { requiresVerifiedRecipient: true }),
      ...(card.addressee && !details.rules?.addressee && { addressee: card.addressee }),
    } };
  }

  /** Revokes an old review before a direct spoken/typed correction reaches the model. */
  noteDialogueTurn(owner: string, messages: readonly Message[], text: string, requestId: string) {
    const active = dialogueDrafts(messages, this.view(owner)).active;
    this.cancelReview(owner);
    if (!active || outgoingDraftTurn(text) !== 'revise' || active.receipt &&
      active.receipt.status !== 'accepted' && active.receipt.status !== 'rejected') return;
    const details = this.draftDetails(owner, active.id);
    if (details.pendingTurn?.requestId === requestId) return;
    const after = messages.at(-1)?.id;
    if (!after) return;
    if (!active.saved) this.drafts.save(owner, { anchor: active.id, version: 0 }, active.draft, undefined, details);
    const noEntryCode = noOutgoingEntryCode(text);
    if (!active.receipt && !noEntryCode) this.drafts.invalidate(owner, active.id);
    this.drafts.updateDetails(owner, active.id, {
      ...details,
      rules: { ...details.rules, ...(noEntryCode && { noEntryCode }) },
      pendingTurn: { text, after, requestId },
    });
  }

  private syncDialogue(owner: string) {
    if (!this.drafts.hasPendingTurn(owner)) return;
    const messages = this.opts.messages?.(owner);
    if (!messages?.length) return;
    for (const original of this.drafts.list(owner)) {
      const details = this.drafts.details(owner, original.anchor);
      const pending = details.pendingTurn;
      if (!pending) continue;
      const after = messages.findIndex(item => item.id === pending.after);
      if (after < 0) continue;
      const segment = messages.slice(after + 1);
      const firstUser = segment.findIndex(item => item.role === 'user');
      if (firstUser < 0) continue;
      const user = segment[firstUser];
      const clean = (value: string) => value.replace(/^【语音转写】\s*/u, '').normalize('NFKC').trim();
      if (user.id !== pending.requestId && clean(user.text) !== clean(pending.text)) continue;
      const following = segment.slice(firstUser + 1);
      const nextUser = following.findIndex(item => item.role === 'user');
      const reply = (nextUser < 0 ? following : following.slice(0, nextUser))
        .find(item => item.role === 'assistant' && item.finalAnswer && !item.running);
      if (!reply) continue;
      const addressed = changesRecipient(pending.text);
      const revised = outgoingMarkedRevision(pending.text, reply);
      const channel = changedOutgoingChannel(pending.text);
      const channelChanged = !!channel && channel !== original.draft.kind;
      const routingChanged = addressed || channelChanged;
      const receipt = original.receipt ? this.row(owner, original.receipt) : undefined;
      const status = receipt?.status;
      this.drafts.updateDetails(owner, original.anchor, { ...details, pendingTurn: undefined });
      if ((!revised && !routingChanged) || (original.receipt && status !== 'accepted' && status !== 'rejected')) continue;
      const body = revised?.body ?? original.draft.body;
      const draft: CompanionOutgoingDraft = channelChanged ? channel === 'mail'
        ? { kind: 'mail', to: '', subject: revised?.kind === 'mail' ? revised.subject : '', body }
        : { kind: 'lark', to: '', body }
        : { ...original.draft, body, ...(addressed && { to: '' }) };
      const updated: OutgoingDraftDetails = { ...details, pendingTurn: undefined, originRequest: pending.requestId,
        ...(routingChanged && { recipient: undefined, rules: { ...details.rules,
          addressee: addressed ? addressedTo(pending.text) : details.rules?.addressee,
          requiresVerifiedRecipient: draft.kind === 'lark' ? true : undefined,
        } }) };
      if (status === 'accepted') {
        if ((routingChanged || (revised && draft.body !== original.draft.body)) && !this.drafts.details(owner, reply.id).correctionOf) {
          const prior = routingChanged ? undefined : this.reusableRecipient(owner, receipt, original.draft, details.recipient);
          const keepRoute = !routingChanged && (draft.kind === 'lark' ? !!prior : this.grant(owner, 'mail')?.binding === receipt?.binding);
          const correction = { ...draft, to: keepRoute ? draft.to : '', body: routingChanged ? draft.body : `更正：${draft.body}` };
          this.drafts.save(owner, { anchor: reply.id, version: 0 }, correction, undefined, {
            ...updated, displayVersion: undefined, revision: undefined, correctionOf: original.anchor,
            recipient: prior,
            rules: { ...updated.rules, requiresVerifiedRecipient: draft.kind === 'lark' ? true : undefined },
          });
        }
      } else {
        this.drafts.save(owner, original, draft, undefined, updated);
      }
    }
  }

  showStatus(owner: string, messages: readonly Message[], kind: CompanionOutgoingKind | 'either', linkedAnchor?: string) {
    if (linkedAnchor && linkedOutgoingAnchor(linkedAnchor)) {
      const view = this.view(owner);
      const saved = view.drafts?.find(row => row.anchor === linkedAnchor);
      const receipt = saved?.receipt && view.receipts.find(row => row.id === saved.receipt);
      const status = receipt && receipt.status;
      const text = saved && kind !== 'either' && kind !== saved.draft.kind ? '请核对发送渠道。' :
        status === 'accepted' ? '飞书已接收。' : status === 'queued' ? 'Apple Mail 已接手。' :
        status === 'sending' ? '正在提交。' :
        status === 'unknown' || (saved?.receipt && !receipt) ? '发送结果待核实。' : '邀约尚未发送。';
      this.reviews.set(owner, { id: randomUUID(), text, expires: this.now() + previewLifetime });
      return text;
    }
    const { active } = dialogueDrafts(messages, this.view(owner));
    const card = active && (kind === 'either' || active.draft.kind === kind) ? active : undefined;
    const status = card?.receipt?.status;
    const text = !card ? '请在原消息查看这次发送的记录。' :
      status === 'accepted' ? '飞书已接收，尚不能确定对方是否已读。' :
      status === 'queued' ? 'Apple Mail 已接手，还不能确定邮件是否发出。暂时不会再发。' :
      status === 'sending' ? '正在提交，暂时不会再发。' :
      status === 'unknown' || (card.saved?.receipt && !status) ? '还不能确定是否发出，暂时不会再发。' :
      '这份草稿还未发送。';
    this.reviews.set(owner, { id: randomUUID(), anchor: card?.id, text, expires: this.now() + previewLifetime });
    return text;
  }

  /** Spoken and typed shortcuts can only open review, never confirm or retry.
   * Choose an immediately preceding draft, never the newest arbitrary unsent row. */
  async review(owner: string, messages: readonly Message[], current: () => boolean = () => true) {
    if (!current()) throw Error(expired);
    if (this.operations.has(owner)) throw Error(actionRunning);
    this.cancelReview(owner);
    const view = this.view(owner);
    const { active } = dialogueDrafts(messages, view);
    const notice = { id: randomUUID(), anchor: active?.id, text: '', expires: this.now() + previewLifetime };
    this.reviews.set(owner, notice);
    const check = () => {
      if (this.reviews.get(owner) !== notice || !current() || this.now() >= notice.expires) throw Error(expired);
    };
    if (!active) notice.text = '请在主对话选择要核对的草稿。没有发送。';
    else if (active.saved?.needsUpdate) notice.text = '要求已变，请先更新草稿，再核对发送内容。';
    else if (active.saved?.receipt && active.receipt?.status !== 'rejected') {
      notice.text = active.receipt?.status === 'accepted' ? '这份草稿已有回执，没有重发。' :
        '这份草稿已提交，请先核对原回执。没有重发。';
    } else {
      const { draft, id: anchor, saved } = active;
      if (draft.kind === 'lark' && !view.larkChats.includes(draft.to))
        notice.text = '请在主对话选择已授权的收件会话，再核对全文。没有发送。';
      else if (draft.kind === 'mail' && (!outgoingEmail(draft.to.trim()) || !draft.subject.trim()))
        notice.text = '请在主对话补全收件地址和邮件主题，再核对全文。没有发送。';
      else if (!view.available.includes(draft.kind))
        notice.text = '发送渠道未连接，草稿仍在主对话。没有发送。';
      else {
        try {
          await this.preview(owner, normalizeDraft(draft), { anchor, version: saved?.version ?? 0 }, check);
          return '请在主对话核对最终收件人和全文，只有你点击确认发送才会提交。';
        } catch (error) {
          check();
          notice.text = error instanceof Error && error.message === duplicate ? duplicate :
            '暂时无法核对发件身份或草稿，请回主对话检查。没有发送。';
        }
      }
    }
    return notice.text;
  }

  async reviewLinked(owner: string, anchor: string, current: () => boolean = () => true) {
    if (!current() || !linkedOutgoingAnchor(anchor)) throw Error(expired);
    const status = this.linkedSubmission(owner, anchor);
    if (status === 'accepted') return '飞书已接收。';
    if (status && status !== 'rejected') return '结果待核实。';
    const saved = this.drafts.list(owner).find(item => item.anchor === anchor);
    if (!saved || saved.needsUpdate) return '请核对最新邀约。';
    if (!saved.draft.to) return '请在邀约中选收件人。';
    this.cancelReview(owner);
    try {
      await this.preview(owner, normalizeDraft(saved.draft), saved, () => {
        if (!current()) throw Error(expired);
      });
      return '请核对收件人和正文。';
    } catch (error) {
      if (!current()) throw Error(expired);
      if (error instanceof Error && [privateDraft, recipientChanged].includes(error.message)) return error.message;
      return '请在邀约中核对发送内容。';
    }
  }

  private checkInquiryReview(owner: string, review: InquiryReview, draft: CompanionOutgoingDraft) {
    const item = this.opts.inquiry?.(owner, review.anchor);
    checkInquiry(item, review.revision, this.now());
    if (item.at !== review.at || item.expires !== review.expires || item.addressee !== review.addressee)
      throw Error(inquiryChanged);
    if (!this.opts.beforeInquiryConfirm) throw Error(inquiryUnavailable);
    checkInquiryRecipient(item, this.grant(owner, draft.kind), draft);
  }

  private async prepareInquiry(owner: string, command: Extract<CompanionOutgoingCommand, { op: 'outgoingInquiry' }>) {
    if (this.operations.has(owner)) throw Error(actionRunning);
    onlyFields(command, ['op', 'location', 'revision', 'body', 'review']);
    const { location, revision, body, review } = command;
    onlyFields(location, ['anchor', 'version']);
    if (typeof location.anchor !== 'string' || !inquiryAnchor(location.anchor) || typeof review !== 'boolean') throw Error(invalid);
    const { anchor } = location;
    if (review || this.previews.get(owner)?.view.anchor === anchor) this.cancelReview(owner);
    this.drafts.check(owner, location);
    if (this.db.prepare(`SELECT id FROM pi_companion_outgoing WHERE owner=? AND inquiryKey=? AND status!='rejected'`)
      .get(owner, sourceDigest(owner, anchor))) throw Error('询问已提交，请核对原回执。');
    const item = this.opts.inquiry?.(owner, anchor);
    checkInquiry(item, revision, this.now());
    const draft = inquiryDraft(item, body);
    // Save before any asynchronous lookup. An expired preview must never
    // discard the user's words, or silently retarget them to another party.
    const saved = this.drafts.save(owner, location, draft, revision);
    if (!review) return;
    const inquiry = { anchor, revision, at: item.at, expires: item.expires, addressee: item.addressee };
    this.checkInquiryReview(owner, inquiry, draft);
    await this.preview(owner, normalizeDraft(draft), saved, undefined, inquiry);
  }

  private async findRecipients(owner: string, location: DraftLocation) {
    this.drafts.check(owner, location);
    if (inquiryAnchor(location.anchor)) throw Error(invalid);
    const grant = this.grant(owner, 'lark');
    const lookup = this.transports.lark.recipient;
    if (!grant || !lookup) throw Error(revoked);
    this.cancelReview(owner, location.anchor);
    await this.exclusive(owner, 'lark', async signal => {
      const request = { anchor: location.anchor };
      this.previewRequests.set(owner, request);
      const context = this.context(owner, 'lark', grant, signal, () => {
        if (this.previewRequests.get(owner) !== request) throw Error(expired);
        this.drafts.check(owner, location);
      });
      const found = await Promise.all(outgoingLarkChats(grant.scope).map(async (to): Promise<RecipientChoices['options'][number] | undefined> => {
        const item = await lookup(to, context).catch(() => undefined);
        return item?.to === to ? { ...item, id: randomUUID() } : undefined;
      }));
      const options = found.filter((item): item is RecipientChoices['options'][number] => !!item);
      context.check();
      const name = this.draftDetails(owner, location.anchor).rules?.addressee?.normalize('NFKC');
      const exact = options.filter(item => item.label.normalize('NFKC') === name);
      const priority = exact.length ? exact : options;
      const distinct = priority.filter(item => priority.filter(other => other.label === item.label && other.detail === item.detail).length === 1);
      this.choices.set(owner, { location, grant, expires: this.now() + previewLifetime, options: distinct });
    });
  }

  private chooseRecipient(owner: string, location: DraftLocation, id: string, draft: CompanionOutgoingDraft) {
    this.drafts.check(owner, location);
    const choices = this.choices.get(owner);
    const candidate = choices?.options.find(item => item.id === id);
    if (inquiryAnchor(location.anchor) || draft.kind !== 'lark' || !choices || !candidate || this.now() >= choices.expires ||
        choices.location.anchor !== location.anchor || choices.location.version !== location.version ||
        !sameGrant(this.grant(owner, 'lark'), choices.grant)) throw Error(recipientChanged);
    const { to, peer, label, detail } = candidate;
    const details = this.draftDetails(owner, location.anchor);
    this.cancelReview(owner, location.anchor);
    this.drafts.save(owner, location, { ...draft, to }, undefined, {
      ...details, rules: { ...details.rules, requiresVerifiedRecipient: true },
      recipient: { to, peer, label, ...(detail && { detail }), binding: choices.grant.binding, revision: choices.grant.revision },
    });
  }

  private async checkRecipient(draft: CompanionOutgoingDraft, details: OutgoingDraftDetails, context: OutgoingContext) {
    if (draft.kind !== 'lark' || (!details.recipient && !details.rules?.requiresVerifiedRecipient)) return;
    const saved = details.recipient;
    if (!saved || saved.to !== draft.to || saved.binding !== context.grant.binding) throw Error(recipientChanged);
    const live = await this.transports.lark.recipient?.(draft.to, context);
    context.check();
    if (!live || live.to !== saved.to || live.peer !== saved.peer || live.label !== saved.label || live.detail !== saved.detail)
      throw Error(recipientChanged);
  }

  private async preview(owner: string, draft: CompanionOutgoingDraft, source?: DraftLocation,
    dialogueCheck?: () => void, inquiry?: InquiryReview) {
    if (!source && this.opts.sources) throw Error(invalid);
    if (!!(source && inquiryAnchor(source.anchor)) !== !!inquiry) throw Error(invalid);
    if (source) this.drafts.checkReview(owner, source, draft);
    const details = source && !inquiry ? this.draftDetails(owner, source.anchor) : {};
    const privacy = outgoingPrivacy(draft, details.rules);
    if (privacy?.blocked) {
      if (source) this.drafts.save(owner, source, draft, undefined, details);
      throw Error(privateDraft);
    }
    const grant = this.grant(owner, draft.kind);
    if (!grant) throw Error(revoked);
    const fingerprint = outgoingFingerprint(draft);
    await this.exclusive(owner, draft.kind, async signal => {
      if (this.unresolved(owner, draft.kind, fingerprint)) throw Error(duplicate);
      const request = { anchor: source?.anchor };
      this.previewRequests.set(owner, request);
      const context = this.context(owner, draft.kind, grant, signal, () => {
        if (this.previewRequests.get(owner) !== request) throw Error(expired);
        if (inquiry) this.checkInquiryReview(owner, inquiry, draft);
        dialogueCheck?.();
      });
      const actor = await this.transports[draft.kind].actor(draft, context);
      context.checkActor(actor);
      await this.checkRecipient(draft, details, context);
      context.checkActor(actor);
      if (inquiry && source) this.drafts.check(owner, source);
      const location = inquiry ? source : source && this.drafts.save(owner, source, draft, undefined, details);
      const saved = location && this.drafts.details(owner, location.anchor);
      this.previews.set(owner, { location, grant, actor, inquiry, details: saved ?? details, view: {
        ...(dialogueCheck && { fromDialogue: true }), ...(location && { anchor: location.anchor }),
        addressee: inquiry?.addressee ?? saved?.recipient?.label ?? (draft.kind === 'mail' ? saved?.rules?.addressee : undefined),
        ...(saved?.displayVersion && { displayVersion: saved.displayVersion }),
        ...(saved?.revision && { revision: saved.revision }), ...(privacy && { privacy }),
        id: randomUUID(), draft, sender: actor.sender, senderLabel: actor.label,
        expires: Math.min(this.now() + previewLifetime, inquiry?.expires ?? Infinity),
      } });
    });
  }

  private async confirm(owner: string, id: string) {
    if (this.row(owner, id)) return;
    const preview = this.livePreview(owner);
    if (preview?.view.id !== id) throw Error(expired);
    const { draft } = preview.view;
    if (preview.location) this.drafts.check(owner, preview.location);
    await this.exclusive(owner, draft.kind, async signal => {
      const checkPreview = () => {
        if (this.livePreview(owner) !== preview) throw Error(expired);
      };
      const context = this.context(owner, draft.kind, preview.grant, signal, checkPreview);
      const transport = this.transports[draft.kind];
      let actor: OutgoingActor;
      try {
        if (preview.inquiry) {
          if (!this.opts.beforeInquiryConfirm) throw Error(inquiryUnavailable);
          await this.opts.beforeInquiryConfirm(owner, preview.inquiry.anchor);
          context.check();
        }
        if (preview.location && linkedOutgoingAnchor(preview.location.anchor)) {
          await this.opts.beforeLinkedConfirm?.(owner, preview.location.anchor);
          context.check();
        }
        actor = await transport.actor(draft, context);
        context.checkActor(actor);
        await this.checkRecipient(draft, preview.details, context);
        context.checkActor(actor);
        if (outgoingPrivacy(draft, preview.details.rules)?.blocked) throw Error(privateDraft);
      } catch (error) {
        if (this.previews.get(owner) === preview) this.previews.delete(owner);
        throw error;
      }
      if (actor.sender !== preview.actor.sender || actor.identity !== preview.actor.identity || actor.label !== preview.actor.label) {
        this.previews.delete(owner);
        throw Error(authorizationChanged);
      }
      const fingerprint = outgoingFingerprint(draft);
      if (this.unresolved(owner, draft.kind, fingerprint)) throw Error(duplicate);
      if (preview.location) this.drafts.check(owner, preview.location);
      const submission: SubmissionDetails = {
        anchor: preview.location?.anchor, version: preview.view.displayVersion, recipient: preview.view.addressee,
      };
      this.db.exec('SAVEPOINT submit_outgoing');
      try {
        this.db.prepare(`INSERT INTO pi_companion_outgoing
          (id, owner, kind, binding, fingerprint, target, sender, status, at, mailAccount, inquiryKey, submission)
          VALUES (?,?,?,?,?,?,?,'sending',?,?,?,?)`)
          .run(id, owner, draft.kind, preview.grant.binding, fingerprint, outgoingTarget(draft.to),
            outgoingSender(actor.sender), this.now(), draft.kind === 'mail' ? mailAccount(owner, actor.identity) : null,
            preview.inquiry ? sourceDigest(owner, preview.inquiry.anchor) : null, preview.location ? JSON.stringify(submission) : null);
        if (preview.location) this.drafts.submitted(owner, preview.location, id, actor);
        this.db.exec('RELEASE submit_outgoing');
      } catch (error) {
        this.db.exec('ROLLBACK TO submit_outgoing; RELEASE submit_outgoing');
        throw error;
      }
      this.previews.delete(owner);
      this.reviews.delete(owner);
      const sendContext = this.context(owner, draft.kind, preview.grant, signal, () => {
        if (preview.inquiry) this.checkInquiryReview(owner, preview.inquiry, draft);
        if (preview.location && linkedOutgoingAnchor(preview.location.anchor) &&
            !this.opts.linkedCurrent?.(owner, preview.location.anchor)) throw Error(expired);
      });
      let status: CompanionOutgoingReceipt['status'] = 'rejected';
      let providerId: string | undefined;
      try {
        sendContext.checkActor(actor);
        status = 'unknown';
        const result = await transport.send(draft, actor, id, sendContext);
        status = result.status;
        providerId = result.providerId;
      } catch { /* A transport failure can follow an accepted send. Preserve the replay guard. */ }
      const saved = this.db.prepare(`UPDATE pi_companion_outgoing SET status=?, providerId=?
        WHERE owner=? AND id=? AND status='sending' AND hidden=0`).run(status, providerId ?? null, owner, id);
      if (saved.changes === 1 && status === 'accepted' && this.opts.announce) {
        const target = submission.recipient ? `给${submission.recipient}的` : '';
        const subject = submittedMeeting(draft.body) || '消息';
        try { this.opts.announce(owner, `${target}${subject}，${draft.kind === 'lark' ? '飞书' : '邮箱'}已接收。`, submission.anchor, id); }
        catch { /* The accepted receipt remains authoritative if playback is unavailable. */ }
      }
    });
  }

  private canVerifyInquiry(owner: string, row: ReceiptRow) {
    if (!row.inquiryKey) return true;
    const saved = this.db.prepare('SELECT anchor, inquiryRevision FROM pi_companion_outgoing_drafts WHERE owner=? AND receipt=?')
      .get(owner, row.id);
    if (!saved || typeof saved.anchor !== 'string' || sourceDigest(owner, saved.anchor) !== row.inquiryKey) return false;
    const item = this.opts.inquiry?.(owner, saved.anchor);
    const target = item?.target;
    const grant = this.grant(owner, row.kind);
    return !!item?.canAsk && item.expires > this.now() && item.revision === saved.inquiryRevision &&
      !!grant && target?.kind === row.kind && target.binding === row.binding && target.binding === grant.binding &&
      target.revision === grant.revision && (row.kind === 'mail' || target.direct === true) &&
      outgoingTarget(row.kind === 'mail' ? outgoingEmail(target.to) ?? '' : target.to) === row.target;
  }

  private async verify(owner: string, id: string) {
    const row = this.row(owner, id);
    if (!row || row.stopped || (row.status !== 'queued' && row.status !== 'unknown')) return;
    if (!this.canVerifyInquiry(owner, row)) throw Error(inquiryChanged);
    if (row.verification === 'missing' || row.verification === 'matching') return;
    const grant = this.grant(owner, row.kind);
    // A legacy receipt has no account proof. It must keep the original binding.
    if (!grant || (grant.binding !== row.binding && !(row.kind === 'mail' && row.mailAccount))) throw Error(revoked);
    this.reviews.delete(owner);
    await this.exclusive(owner, row.kind, async signal => {
      const current = this.context(owner, row.kind, grant, signal, () => {
        const live = this.row(owner, id);
        if (!live || live.stopped || live.status !== row.status || !this.canVerifyInquiry(owner, live))
          throw Error('已停止核对这次发送。');
      });
      const context: OutgoingContext = {
        ...current,
        checkActor(actor) {
          current.checkActor(actor);
          if (row.kind === 'mail' && row.mailAccount && row.mailAccount !== mailAccount(owner, actor.identity))
            throw Error(authorizationChanged);
        },
      };
      context.check();
      let verification: CompanionOutgoingReceipt['verification'] = 'unavailable';
      try {
        const { id, kind, target, sender, fingerprint, at, providerId } = row;
        const submission = kind === 'mail' ? submittedVersion(row, this.drafts.submission(owner, id)) : undefined;
        const mail = submission?.draft.kind === 'mail'
          ? { from: submission.sender, to: submission.draft.to, subject: submission.draft.subject } : undefined;
        const evidence = kind === 'mail' && !outgoingSentScope(grant.scope) ? 'unavailable' :
          await this.transports[kind].verify({ id, kind, target, sender, fingerprint, at, providerId, ...(mail && { mail }) }, context);
        context.check();
        if (typeof evidence === 'string') verification = evidence;
        else if (row.kind === 'lark' && evidence.kind === row.kind && evidence.status === 'accepted' &&
            evidence.id === row.id && evidence.sender === row.sender && evidence.target === row.target &&
            evidence.fingerprint === row.fingerprint && /^om_[A-Za-z0-9_-]{4,128}$/u.test(evidence.providerId)) {
          this.db.prepare(`UPDATE pi_companion_outgoing SET status='accepted', providerId=?, checkedAt=?, verification=NULL
            WHERE owner=? AND id=? AND stopped=0 AND hidden=0 AND status='unknown'`)
            .run(evidence.providerId, this.now(), owner, id);
          return;
        }
      } catch { /* Verification failures are not evidence that a send failed. */ }
      context.check();
      this.db.prepare(`UPDATE pi_companion_outgoing SET checkedAt=?, verification=?
        WHERE owner=? AND id=? AND stopped=0 AND hidden=0`).run(this.now(), verification, owner, id);
    });
  }

  async command(owner: string, command: CompanionOutgoingCommand): Promise<string | void> {
    if (!isCompanionOutgoingCommand(command)) throw Error(invalid);
    this.syncDialogue(owner);
    if (command.op === 'outgoingInquiry') return this.prepareInquiry(owner, command);
    if (command.op === 'outgoingFindRecipients' || command.op === 'outgoingChooseRecipient' ||
        command.op === 'outgoingRestore' || command.op === 'outgoingDiscardCorrection') {
      if (this.operations.has(owner)) throw Error(actionRunning);
      onlyFields(command, command.op === 'outgoingChooseRecipient' ? ['op', 'location', 'id', 'draft'] : ['op', 'location']);
      const { location } = command;
      onlyFields(location, ['anchor', 'version']);
      if (command.op === 'outgoingFindRecipients') return this.findRecipients(owner, location);
      if (command.op === 'outgoingChooseRecipient') return this.chooseRecipient(owner, location, command.id, command.draft);
      this.cancelReview(owner, location.anchor);
      if (command.op === 'outgoingRestore') return this.drafts.restore(owner, location);
      this.db.exec('SAVEPOINT discard_outgoing_correction');
      try {
        const originalAnchor = this.drafts.discardCorrection(owner, location);
        if (linkedOutgoingAnchor(location.anchor)) this.opts.onDiscardLinkedCorrection?.(owner, location.anchor, originalAnchor);
        this.db.exec('RELEASE discard_outgoing_correction');
      } catch (error) {
        this.db.exec('ROLLBACK TO discard_outgoing_correction; RELEASE discard_outgoing_correction');
        throw error;
      }
      return;
    }
    if (command.op === 'outgoingSave' || command.op === 'outgoingRevise') {
      if (this.operations.has(owner)) throw Error(actionRunning);
      this.reviews.delete(owner);
      const location = command.location;
      this.drafts.check(owner, location);
      if (inquiryAnchor(location.anchor)) throw Error(invalid);
      if (this.previews.get(owner)?.view.anchor === location.anchor) this.previews.delete(owner);
      if (command.op === 'outgoingSave') {
        onlyFields(command, ['op', 'draft', 'location']);
        const details = this.draftDetails(owner, location.anchor);
        this.drafts.save(owner, location, command.draft, undefined, details);
        return;
      }
      onlyFields(command, ['op', 'body', 'instruction', 'location']);
      if (!this.opts.revise) throw Error('当前无法改写，请检查主对话模型。');
      const next = await this.opts.revise(owner, location.anchor, draftText(command.body), draftText(command.instruction, 1000));
      this.drafts.check(owner, location);
      return draftText(next);
    }
    if (command.op === 'outgoingPreview') {
      onlyFields(command, ['op', 'draft', 'location']);
      // Opening a replacement, even one with a bad address, withdraws the
      // previous consent before an asynchronous identity lookup can race it.
      this.cancelReview(owner);
      await this.preview(owner, normalizeDraft(command.draft), command.location);
      return;
    }
    onlyFields(command, ['op', 'id']);
    if (typeof command.id !== 'string' || !token.test(command.id)) throw Error(invalid);
    switch (command.op) {
      case 'outgoingCancel':
        if (this.previews.get(owner)?.view.id === command.id) this.previews.delete(owner);
        break;
      case 'outgoingConfirm': await this.confirm(owner, command.id); break;
      case 'outgoingVerify': await this.verify(owner, command.id); break;
      case 'outgoingStop': this.db.prepare(`UPDATE pi_companion_outgoing SET stopped=1
        WHERE owner=? AND id=? AND status IN ('queued','unknown') AND hidden=0`).run(owner, command.id); break;
    }
  }

  clearDraft(owner: string, kind?: CompanionOutgoingKind) {
    this.reviews.delete(owner);
    if (!kind || kind === 'lark') this.choices.delete(owner);
    const operation = this.operations.get(owner);
    if (operation && (!kind || operation.kind === kind)) operation.controller.abort(Error(authorizationChanged));
    if (!kind || this.previews.get(owner)?.view.draft.kind === kind) this.previews.delete(owner);
  }

  /** Erase previews and receipt metadata, preserving unresolved fingerprints. */
  beforeClear(owner: string, range: TimeRange = {}, rememberInquiry?: (anchor: string) => void) {
    const since = range.since ?? 0, until = range.until ?? Number.MAX_SAFE_INTEGER;
    this.clearDraft(owner);
    this.db.exec('SAVEPOINT clear_companion_outgoing');
    try {
      // Conversation history can be removed independently of the matter.
      // Pass only the anchor, never an address, message or receipt.
      if (rememberInquiry) {
        const submitted = this.db.prepare(`SELECT d.anchor FROM pi_companion_outgoing_drafts d
          JOIN pi_companion_outgoing r ON r.owner=d.owner AND r.id=d.receipt
          WHERE d.owner=? AND d.inquiryRevision IS NOT NULL AND r.status!='rejected'
            AND (d.at BETWEEN ? AND ? OR d.updated BETWEEN ? AND ? OR r.at BETWEEN ? AND ?)`)
          .all(owner, since, until, since, until, since, until);
        for (const row of submitted) rememberInquiry(String(row.anchor));
      }
      this.drafts.clear(owner, since, until);
      this.db.prepare(`DELETE FROM pi_companion_outgoing WHERE owner=? AND at BETWEEN ? AND ?
        AND status IN ('accepted','rejected')`).run(owner, since, until);
      this.db.prepare(`UPDATE pi_companion_outgoing SET hidden=1, stopped=1, providerId=NULL, checkedAt=NULL,
        verification=NULL, target='', sender='', binding='', mailAccount=NULL, inquiryKey=NULL, submission=NULL, at=0 WHERE owner=? AND at BETWEEN ? AND ?`)
        .run(owner, since, until);
      this.db.exec('RELEASE clear_companion_outgoing');
    } catch (error) {
      this.db.exec('ROLLBACK TO clear_companion_outgoing; RELEASE clear_companion_outgoing');
      throw error;
    }
  }
}
