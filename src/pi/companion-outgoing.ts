import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, directOutgoingAnchor, inquiryAnchor, linkedOutgoingAnchor, outgoingReplyEligible, outgoingSentScope,
  type CompanionOutgoingCommand, type CompanionOutgoingDraft, type CompanionOutgoingKind, type LinkedOutgoingRules,
  type CompanionOutgoingPreview, type DraftLocation, type CompanionOutgoingReceipt, type CompanionOutgoingView, type OutgoingInquiry,
  type OutgoingSubmission, type SavedOutgoingDraft,
} from './companion-outgoing-contract';
import { addressedTo, dialogueDrafts, outgoingMarkedRevision, voiceDraftFromReply } from './companion-outgoing-cards';
import { changedOutgoingChannel, changesRecipient, directOutgoing, outgoingDraftTurn, type DirectOutgoing } from './companion-outgoing-dialogue';
import type { Message } from './shared';
import { voiceTurnId } from './personal-voice-contract';
import { voiceOutgoingAction, type VoiceDraft } from './companion-outgoing-voice';
import { OutgoingDraftStore, draftText, localDraft, type OutgoingDraftDetails } from './companion-outgoing-drafts';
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
const operations = ['outgoingInquiry', 'outgoingSave', 'outgoingRevise', 'outgoingPreview', 'outgoingSend', 'outgoingConfirm', 'outgoingCancel',
  'outgoingVerify', 'outgoingStop', 'outgoingRetry', 'outgoingFindRecipients', 'outgoingChooseRecipient', 'outgoingRestore', 'outgoingDiscardCorrection'] as const;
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
  inquiry?: InquiryReview; details: OutgoingDraftDetails; automatic?: AutomaticSend };
type AutomaticSend = { current: () => boolean; request?: { id: string; anchor: string }; details?: OutgoingDraftDetails };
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
  options: (OutgoingRecipientProof & { id: string })[]; unique?: string };

export interface CompanionOutgoingOptions {
  grant: (owner: string, kind: CompanionOutgoingKind) => OutgoingGrant | undefined;
  automatic?: (owner: string) => boolean;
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
    if (!chatId.test(to)) throw Error('请选择已授权的飞书会话。');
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

function directRequest(owner: string, purpose: 'direct-outgoing' | 'direct-retry', key: string) {
  const digest = sourceDigest(purpose, owner, key);
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return { id, anchor: `direct-outgoing:${id}` };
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

export class CompanionOutgoing {
  private readonly drafts: OutgoingDraftStore;
  private readonly voiceSends = new Map<string, Promise<string | undefined>>();
  private readonly voiceDrafts = new Map<string, { owner: string; plan: VoiceDraft; location?: DraftLocation; expires: number }>();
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
    this.syncVoiceDrafts(owner);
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
    const currentPreview = this.livePreview(owner);
    const current = currentPreview?.view;
    if (current?.anchor && !drafts.some(draft => draft.anchor === current.anchor)) this.previews.delete(owner);
    const internal = this.previews.get(owner);
    const visible = internal?.automatic ? undefined : internal?.view;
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
    return { available, larkChats, drafts, ...(this.opts.automatic?.(owner) && { automatic: true as const }),
      ...(reviewNotice && { reviewNotice }), ...(preview && { preview }), ...(mail && { mailScope: mail.scope }),
      ...(recipientChoices && { recipientChoices }),
      ...(discardedCorrections.length && { discardedCorrections }),
      receipts: receipts.map(row => {
        const original = submitted.get(row.id) ?? (row.submission ? this.drafts.submission(owner, row.id) : undefined);
        return {
          ...publicReceipt(row, original),
          ...(row.inquiryKey && !this.canVerifyInquiry(owner, row) && { verificationBlocked: true as const }),
          ...(this.canRetryDirect(owner, row, original) && { canRetry: true as const }),
        };
      }) };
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
    if (linkedOutgoingAnchor(anchor) || inquiryAnchor(anchor) || details.voiceRevisionId) return details;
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

  // A model-context read must not materialize a pending reply, open a
  // preview or clear an expired one. The normal view handles those transitions.
  private voiceCard(owner: string) {
    return dialogueDrafts(this.opts.messages?.(owner) ?? [], {
      available: [], larkChats: [], receipts: [], drafts: this.drafts.list(owner),
      discardedCorrections: this.drafts.discardedCorrections(owner),
    }).active;
  }

  /** Only a non-identifying description goes to the voice model. */
  voiceContext(owner: string): string | undefined {
    const card = this.voiceCard(owner);
    if (!card) return;
    const receipt = card.saved?.receipt && this.row(owner, card.saved.receipt);
    return JSON.stringify({ outgoing: receipt ? receipt.status : card.saved?.needsUpdate ? 'obsolete' : 'draft',
      channel: card.draft.kind, hasRecipient: !!(card.draft.to || card.addressee),
      noEntryCode: card.noEntryCode, review: this.previews.get(owner)?.view.anchor === card.id });
  }

  /** Host-only equality check across model latency, not an authorization. */
  voiceScope(owner: string, linkedAnchor?: string): string | undefined {
    const card = linkedAnchor ? undefined : this.voiceCard(owner);
    const saved = linkedAnchor ? this.drafts.list(owner).find(row => row.anchor === linkedAnchor) : card?.saved;
    const preview = this.previews.get(owner)?.view;
    const draft = saved?.draft ?? card?.draft ?? preview?.draft;
    if (!draft) return;
    return sourceDigest(owner, linkedAnchor ?? card?.id, draft, saved?.version, saved?.receipt, saved?.needsUpdate,
      saved?.receipt && this.row(owner, saved.receipt)?.status, card?.revisionId, card?.addressee, card?.noEntryCode,
      preview && preview.expires > this.now() && preview.id, this.grant(owner, draft.kind), this.opts.automatic?.(owner));
  }

  /** Only the trusted voice host can enter this path. Undefined continues to
   * the restricted drafting turn, never to the text command interpreter. */
  async voiceTurn(owner: string, requestId: string, text: string, current: () => boolean,
    args: Record<string, unknown> | undefined, messages: readonly Message[], recentAnchor?: string) {
    if (!current() || !voiceTurnId(requestId)) throw Error(expired);
    const action = voiceOutgoingAction(text, args);
    if (!action) {
      this.cancelReview(owner);
      return '未发送。';
    }
    if (action.op === 'status') return this.showStatus(owner, messages, action.channel, recentAnchor);
    const plan = action.draft;
    if (action.op === 'direct' && this.opts.automatic?.(owner)) {
      // The receipt is durable only after lookup. During lookup, a duplicate
      // must join the same attempt rather than cancel it or start another.
      const key = directRequest(owner, 'direct-outgoing', requestId).id;
      const pending = this.voiceSends.get(key);
      if (pending) return await pending ?? '发送结果待核实。';
      const sending = this.sendDirect(owner, requestId, action.delivery, current, plan.noEntryCode);
      this.voiceSends.set(key, sending);
      try { return await sending ?? '发送结果待核实。'; }
      finally { this.voiceSends.delete(key); }
    }
    this.cancelReview(owner);
    let location: DraftLocation | undefined;
    if (action.op === 'revise') {
      const active = dialogueDrafts(messages, this.view(owner)).active;
      if (!active) return '请选择草稿。';
      if (active.saved?.receipt && active.receipt?.status !== 'accepted' && active.receipt?.status !== 'rejected')
        return '发送结果待核实。';
      plan.channel ??= active.draft.kind;
      if (plan.email && plan.channel !== 'mail') return recipientChanged;
      const details = this.draftDetails(owner, active.id);
      if (!active.saved) this.drafts.save(owner, { anchor: active.id, version: 0 }, active.draft, undefined, details);
      if (!active.receipt || active.receipt.status === 'rejected') this.drafts.invalidate(owner, active.id);
      const saved = this.drafts.list(owner).find(row => row.anchor === active.id);
      if (!saved) throw Error(expired);
      location = { anchor: active.id, version: saved.version };
      if (plan.noEntryCode) this.drafts.updateDetails(owner, active.id,
        { ...details, rules: { ...details.rules, noEntryCode: true } });
    }
    this.voiceDrafts.set(requestId, { owner, plan, location, expires: this.now() + previewLifetime });
    if (this.voiceDrafts.size > 64) this.voiceDrafts.delete(this.voiceDrafts.keys().next().value!);
  }

  // A visible Personal timeline drops internal turn ids. Resolve the exact
  // consumed owner/entry binding, never a text match or the last reply.
  private syncVoiceDrafts(owner: string) {
    if (!this.voiceDrafts.size) return;
    const messages = this.opts.messages?.(owner);
    if (!messages) return;
    for (const [requestId, item] of this.voiceDrafts) {
      if (item.expires <= this.now()) { this.voiceDrafts.delete(requestId); continue; }
      if (item.owner !== owner) continue;
      let position = messages.findIndex(message => message.role === 'user' &&
        message.personalTurn?.kind === 'user' && message.personalTurn.requestId === requestId);
      if (position < 0 && messages.some(message => message.voiceInput)) {
        const consumed = this.db.prepare(`SELECT h.entry_id FROM pi_input_handoffs h JOIN commands c
          ON h.request_id=c.id AND h.sid=c.sid WHERE h.sid=? AND h.request_id=? AND h.revision=1
          AND h.action='send' AND h.phase='received' AND c.state='consumed'`).get(owner, requestId);
        if (consumed) position = messages.findIndex(message => message.role === 'user' && message.voiceInput &&
          (message.entryId ?? message.id) === consumed.entry_id);
      }
      if (position < 0) continue;
      const user = messages[position];
      const reply = messages.slice(position + 1).find(message => message.role === 'user' ||
        (message.role === 'assistant' && message.finalAnswer && !message.running));
      if (!reply) continue;
      this.voiceDrafts.delete(requestId);
      if (user.taskOrigin || user.priorWorkspace || user.truncated || user.error || !outgoingReplyEligible(reply)) continue;
      if (this.opts.sources && this.opts.sources(owner).get(reply.id) !== reply.at) continue;
      const { plan, location } = item;
      const revised = voiceDraftFromReply(plan, reply);
      // Invalid generated text must never take down conversation projection.
      if (revised) {
        try { localDraft(revised); } catch { continue; }
      }
      if (location) {
        const original = this.drafts.list(owner).find(row => row.anchor === location.anchor && row.version === location.version);
        if (!original) continue;
        this.applyRevision(owner, original, this.drafts.details(owner, location.anchor), requestId, reply,
          !!plan.changeRecipient, revised, plan.channel, plan.name, true);
      } else if (revised && !this.drafts.list(owner).some(saved => saved.anchor === reply.id)) {
        // Generated recipients, channel changes and permissions are ignored.
        const rules: LinkedOutgoingRules = { addressee: plan.name, noEntryCode: plan.noEntryCode,
          ...(plan.channel === 'lark' && { requiresVerifiedRecipient: true }) };
        this.drafts.save(owner, { anchor: reply.id, version: 0 }, revised, undefined, { originRequest: requestId, rules });
      }
    }
  }

  /** Keyboard corrections only. Voice uses structured plans above. */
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
      if (user.voiceInput || voiceTurnId(user.personalTurn?.requestId)) continue;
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
      this.applyRevision(owner, original, details, pending.requestId, reply, addressed, revised, channel, addressedTo(pending.text));
    }
  }

  private applyRevision(owner: string, original: SavedOutgoingDraft, details: OutgoingDraftDetails, requestId: string,
    reply: Message, addressed: boolean, revised?: CompanionOutgoingDraft, channel?: CompanionOutgoingKind,
    name?: string, voice = false) {
    const channelChanged = !!channel && channel !== original.draft.kind;
    const routingChanged = addressed || channelChanged;
    const receipt = original.receipt ? this.row(owner, original.receipt) : undefined;
    const status = receipt?.status;
    this.drafts.updateDetails(owner, original.anchor, { ...details, pendingTurn: undefined });
    if ((!revised && !routingChanged) || (original.receipt && status !== 'accepted' && status !== 'rejected')) return;
    const body = revised?.body ?? original.draft.body;
    const draft: CompanionOutgoingDraft = channelChanged ? channel === 'mail'
      ? { kind: 'mail', to: '', subject: revised?.kind === 'mail' ? revised.subject : '', body }
      : { kind: 'lark', to: '', body }
      : { ...original.draft, body, ...(addressed && { to: '' }) };
    if (voice && draft.kind === 'mail' && revised?.kind === 'mail') {
      if (revised.subject) draft.subject = revised.subject;
      if (addressed && revised.to && revised.to !== original.draft.to) draft.to = revised.to;
    }
    const updated: OutgoingDraftDetails = { ...details, pendingTurn: undefined, originRequest: requestId,
      ...(voice && { voiceRevisionId: reply.id }),
      ...(routingChanged && { recipient: undefined, rules: { ...details.rules,
        addressee: addressed ? name : details.rules?.addressee,
        requiresVerifiedRecipient: draft.kind === 'lark' ? true : undefined,
      } }) };
    if (status === 'accepted') {
      const subjectChanged = voice && draft.kind === 'mail' && original.draft.kind === 'mail' &&
        draft.subject !== original.draft.subject;
      if ((routingChanged || subjectChanged || draft.body !== original.draft.body) && !this.drafts.details(owner, reply.id).correctionOf) {
        const prior = routingChanged ? undefined : this.reusableRecipient(owner, receipt, original.draft, details.recipient);
        const keepRoute = !routingChanged && (draft.kind === 'lark' ? !!prior : this.grant(owner, 'mail')?.binding === receipt?.binding);
        const correction = { ...draft, to: keepRoute ? draft.to : '', body: routingChanged ? draft.body : `更正：${draft.body}` };
        this.drafts.save(owner, { anchor: reply.id, version: 0 }, correction, undefined, {
          ...updated, voiceRevisionId: undefined, displayVersion: undefined, revision: undefined, correctionOf: original.anchor,
          recipient: prior,
          rules: { ...updated.rules, requiresVerifiedRecipient: draft.kind === 'lark' ? true : undefined },
        });
      }
    } else {
      this.drafts.save(owner, original, draft, undefined, updated);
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
    const direct = card ? undefined : this.db.prepare(`SELECT * FROM pi_companion_outgoing WHERE owner=? AND hidden=0
      AND json_extract(submission,'$.anchor') GLOB 'direct-outgoing:*' AND at>? ORDER BY at DESC LIMIT 1`)
      .get(owner, this.now() - previewLifetime) as ReceiptRow | undefined;
    const text = !card ? direct && (kind === 'either' || kind === direct.kind) ? this.receiptText(owner, direct) : '查看原消息的回执。' :
      status === 'accepted' ? '飞书已接收。' :
      status === 'queued' ? 'Apple Mail 已接手，发送待核实。' :
      status === 'sending' ? '正在提交。' :
      status === 'unknown' || (card.saved?.receipt && !status) ? '发送待核实。' : '草稿未发送。';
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
    if (!active) notice.text = '请选择草稿。';
    else if (active.saved?.needsUpdate) notice.text = '草稿待更新。';
    else if (active.saved?.receipt && active.receipt?.status !== 'rejected') {
      notice.text = active.receipt?.status === 'accepted' ? '已提交。' : '发送待核实。';
    } else {
      const { draft, id: anchor, saved } = active;
      if (draft.kind === 'lark' && !view.larkChats.includes(draft.to))
        notice.text = '请选择收件人。';
      else if (draft.kind === 'mail' && (!outgoingEmail(draft.to.trim()) || !draft.subject.trim()))
        notice.text = '请补充收件地址和主题。';
      else if (!view.available.includes(draft.kind))
        notice.text = '发送渠道未连接。';
      else {
        try {
          await this.preview(owner, normalizeDraft(draft), { anchor, version: saved?.version ?? 0 }, check);
          return '请核对收件人和正文。';
        } catch (error) {
          check();
          notice.text = error instanceof Error && error.message === duplicate ? duplicate :
            '发件身份或草稿待核对。';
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

  private receiptText(owner: string, receipt: ReceiptRow): string {
    const sent = submittedVersion(receipt, this.drafts.submission(owner, receipt.id));
    const who = sent?.recipient ?? sent?.draft.to;
    const status: Record<CompanionOutgoingReceipt['status'], string> = {
      sending: '正在提交', accepted: receipt.kind === 'lark' ? '飞书已接收' : '邮件已提交',
      queued: 'Apple Mail 已接手，发送待核实', unknown: '发送待核实', rejected: '未发送',
    };
    return (who ? `发给${who}，` : '') + status[receipt.status] + '。';
  }

  async deliverDirect(owner: string, requestId: string, text: string, current: () => boolean) {
    const parsed = directOutgoing(text);
    if (!parsed || !current()) return;
    if (parsed === 'blocked') {
      this.cancelReview(owner);
      return '未发送。';
    }
    if (!this.opts.automatic?.(owner)) return;
    return this.sendDirect(owner, requestId, parsed, current);
  }

  private async sendDirect(owner: string, requestId: string, parsed: DirectOutgoing, current: () => boolean, noEntryCode?: true) {
    const request = directRequest(owner, 'direct-outgoing', requestId);
    const previous = this.row(owner, request.id);
    if (previous) return this.receiptText(owner, previous);
    const automatic: AutomaticSend = { current, request, ...(noEntryCode && { details: { rules: { noEntryCode } } }) };
    this.cancelReview(owner);
    let draft = parsed.draft;
    if (draft.kind === 'lark') {
      const grant = this.grant(owner, 'lark');
      if (!grant) return '飞书未连接。';
      let recipient: OutgoingDraftDetails['recipient'];
      try {
        await this.exclusive(owner, 'lark', async signal => {
          // Cancellation must also invalidate the initial recipient lookup,
          // before a preview exists. A late lookup cannot start a new send.
          this.previewRequests.set(owner, request);
          const context = this.context(owner, 'lark', grant, signal, () => {
            if (this.previewRequests.get(owner) !== request) throw Error(expired);
            this.checkAutomatic(owner, automatic);
          });
          const { matches, complete } = await this.lookupRecipients(grant, context, parsed.name);
          const picked = complete && matches.length === 1 ? matches[0] : undefined;
          if (picked) recipient = { ...picked, binding: grant.binding, revision: grant.revision };
        });
      } catch (error) {
        return error instanceof Error ? error.message : actionRunning;
      }
      if (!recipient) return '收件人待核对，未发送。';
      draft = { ...draft, to: recipient.to };
      automatic.details = { rules: { noEntryCode, addressee: recipient.label, requiresVerifiedRecipient: true }, recipient };
    }
    return this.sendAutomatically(owner, draft, automatic);
  }

  hasDirectReceipt(owner: string, requestId: string) {
    return !!this.row(owner, directRequest(owner, 'direct-outgoing', requestId).id);
  }

  private canRetryDirect(owner: string, row: ReceiptRow, original?: SavedOutgoingDraft) {
    return row.status === 'rejected' && !!original && directOutgoingAnchor(original.anchor) &&
      !!this.opts.automatic?.(owner) && this.grant(owner, row.kind)?.binding === row.binding &&
      !this.row(owner, directRequest(owner, 'direct-retry', row.id).id) &&
      !this.unresolved(owner, row.kind, row.fingerprint) &&
      !this.db.prepare(`SELECT 1 FROM pi_companion_outgoing WHERE owner=? AND kind=? AND binding=? AND fingerprint=?
        AND status='accepted' AND rowid > (SELECT rowid FROM pi_companion_outgoing WHERE id=?) LIMIT 1`)
        .get(owner, row.kind, row.binding, row.fingerprint, row.id);
  }

  private async retryDirect(owner: string, id: string) {
    const request = directRequest(owner, 'direct-retry', id);
    if (this.row(owner, request.id)) return;
    const row = this.row(owner, id);
    const original = row && this.drafts.submission(owner, id);
    if (!row || !original || !this.canRetryDirect(owner, row, original) || !submittedVersion(row, original)) throw Error(expired);
    const current = () => this.grant(owner, row.kind)?.binding === row.binding;
    const result = await this.sendAutomatically(owner, original.draft,
      { current, request, details: this.drafts.details(owner, original.anchor) });
    if (!this.row(owner, request.id) && result) throw Error(result);
  }

  async deliverPrepared(owner: string, current: () => boolean, linkedAnchor?: string) {
    if (!this.opts.automatic?.(owner) || !current()) return;
    const view = this.view(owner);
    const card = linkedAnchor ? undefined : dialogueDrafts(this.opts.messages?.(owner) ?? [], view).active;
    const anchor = linkedAnchor ?? card?.id;
    if (!anchor || (linkedAnchor && !linkedOutgoingAnchor(linkedAnchor))) return;
    let saved = view.drafts?.find(row => row.anchor === anchor);
    const id = saved?.receipt ?? card?.receipt?.id;
    const existing = id && this.row(owner, id);
    if (existing && existing.status !== 'rejected') return this.receiptText(owner, existing);
    if (saved?.needsUpdate) return;
    let draft = saved?.draft ?? card?.draft;
    if (!draft) return;
    const automatic: AutomaticSend = { current };
    if (draft.kind === 'lark') {
      const details = this.draftDetails(owner, anchor);
      if (!details.recipient) {
        if (!details.rules?.addressee) return;
        await this.findRecipients(owner, { anchor, version: saved?.version ?? 0 }, current);
        const options = this.choices.get(owner);
        if (!options?.unique) return;
        this.checkAutomatic(owner, automatic);
        this.chooseRecipient(owner, options.location, options.unique, draft);
        saved = this.view(owner).drafts?.find(row => row.anchor === anchor);
        if (!saved) return;
        draft = saved.draft;
      }
    } else if (!outgoingEmail(draft.to.trim()) || !draft.subject.trim()) return;
    return this.sendAutomatically(owner, draft, automatic, { anchor, version: saved?.version ?? 0 });
  }

  private checkAutomatic(owner: string, automatic: AutomaticSend) {
    if (!this.opts.automatic?.(owner) || !automatic.current()) throw Error(expired);
  }

  private async sendAutomatically(owner: string, draft: CompanionOutgoingDraft, automatic: AutomaticSend,
    location?: DraftLocation, inquiry?: InquiryReview) {
    this.checkAutomatic(owner, automatic);
    this.cancelReview(owner);
    try {
      const previewId = await this.preview(owner, normalizeDraft(draft), location, undefined, inquiry, automatic);
      await this.confirm(owner, previewId, automatic);
      const receipt = this.row(owner, previewId);
      if (receipt) return this.receiptText(owner, receipt);
    } catch (error) {
      this.checkAutomatic(owner, automatic);
      return error instanceof Error ? error.message : '未发送。';
    } finally {
      if (this.previews.get(owner)?.automatic === automatic) this.previews.delete(owner);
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
    if (this.opts.automatic?.(owner)) {
      const result = await this.sendAutomatically(owner, draft, { current: () => true }, saved, inquiry);
      if (!this.drafts.list(owner).find(row => row.anchor === anchor)?.receipt && result) throw Error(result);
      return;
    }
    await this.preview(owner, normalizeDraft(draft), saved, undefined, inquiry);
  }

  private async lookupRecipients(grant: OutgoingGrant, context: OutgoingContext, name?: string) {
    const lookup = this.transports.lark.recipient;
    if (!lookup) throw Error(revoked);
    const found = await Promise.allSettled(outgoingLarkChats(grant.scope).map(async to => {
      const item = await lookup(to, context);
      return item?.to === to ? { ...item, id: randomUUID() } : undefined;
    }));
    context.check();
    const options = found.flatMap(item => item.status === 'fulfilled' && item.value ? [item.value] : []);
    const matches = options.filter(item => item.label.normalize('NFKC') === name?.normalize('NFKC'));
    return { options, matches, complete: options.length === found.length };
  }

  private async findRecipients(owner: string, location: DraftLocation, current: () => boolean = () => true) {
    this.drafts.check(owner, location);
    if (inquiryAnchor(location.anchor)) throw Error(invalid);
    const grant = this.grant(owner, 'lark');
    if (!grant) throw Error(revoked);
    this.cancelReview(owner, location.anchor);
    await this.exclusive(owner, 'lark', async signal => {
      const request = { anchor: location.anchor };
      this.previewRequests.set(owner, request);
      const context = this.context(owner, 'lark', grant, signal, () => {
        if (this.previewRequests.get(owner) !== request || !current()) throw Error(expired);
        this.drafts.check(owner, location);
      });
      const name = this.draftDetails(owner, location.anchor).rules?.addressee?.normalize('NFKC');
      const { options, matches: exact, complete } = await this.lookupRecipients(grant, context, name);
      const priority = exact.length ? exact : options;
      const distinct = priority.filter(item => priority.filter(other => other.label === item.label && other.detail === item.detail).length === 1);
      this.choices.set(owner, { location, grant, expires: this.now() + previewLifetime, options: distinct,
        ...(complete && exact.length === 1 && { unique: exact[0].id }) });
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
    dialogueCheck?: () => void, inquiry?: InquiryReview, automatic?: AutomaticSend): Promise<string> {
    if (!source && this.opts.sources && !automatic?.request) throw Error(invalid);
    if (!!(source && inquiryAnchor(source.anchor)) !== !!inquiry) throw Error(invalid);
    if (source) this.drafts.checkReview(owner, source, draft);
    const details = source && !inquiry ? this.draftDetails(owner, source.anchor) : automatic?.details ?? {};
    if (automatic && draft.kind === 'lark' && !details.recipient && !inquiry) throw Error(recipientChanged);
    const privacy = outgoingPrivacy(draft, details.rules);
    if (privacy?.blocked) {
      if (source) this.drafts.save(owner, source, draft, undefined, details);
      throw Error(privateDraft);
    }
    const grant = this.grant(owner, draft.kind);
    if (!grant) throw Error(revoked);
    const fingerprint = outgoingFingerprint(draft);
    const id = automatic?.request?.id ?? randomUUID();
    await this.exclusive(owner, draft.kind, async signal => {
      if (this.unresolved(owner, draft.kind, fingerprint)) throw Error(duplicate);
      const request = { anchor: source?.anchor };
      this.previewRequests.set(owner, request);
      const context = this.context(owner, draft.kind, grant, signal, () => {
        if (this.previewRequests.get(owner) !== request) throw Error(expired);
        if (automatic) this.checkAutomatic(owner, automatic);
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
      this.previews.set(owner, { location, grant, actor, inquiry, details: saved ?? details, automatic, view: {
        ...(dialogueCheck && { fromDialogue: true }), ...(location && { anchor: location.anchor }),
        addressee: inquiry?.addressee ?? (saved ?? details).recipient?.label ?? (draft.kind === 'mail' ? saved?.rules?.addressee : undefined),
        ...(saved?.displayVersion && { displayVersion: saved.displayVersion }),
        ...(saved?.revision && { revision: saved.revision }), ...(privacy && { privacy }),
        id, draft, sender: actor.sender, senderLabel: actor.label,
        expires: Math.min(this.now() + previewLifetime, inquiry?.expires ?? Infinity),
      } });
    });
    return id;
  }

  private async confirm(owner: string, id: string, automatic?: AutomaticSend) {
    if (this.row(owner, id)) return;
    const preview = this.livePreview(owner);
    if (preview?.view.id !== id || preview.automatic !== automatic) throw Error(expired);
    const { draft } = preview.view;
    if (preview.location) this.drafts.check(owner, preview.location);
    await this.exclusive(owner, draft.kind, async signal => {
      const checkPreview = () => {
        if (this.livePreview(owner) !== preview) throw Error(expired);
        if (automatic) this.checkAutomatic(owner, automatic);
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
        anchor: preview.location?.anchor ?? automatic?.request?.anchor,
        version: preview.view.displayVersion, recipient: preview.view.addressee,
      };
      this.db.exec('SAVEPOINT submit_outgoing');
      try {
        this.db.prepare(`INSERT INTO pi_companion_outgoing
          (id, owner, kind, binding, fingerprint, target, sender, status, at, mailAccount, inquiryKey, submission)
          VALUES (?,?,?,?,?,?,?,'sending',?,?,?,?)`)
          .run(id, owner, draft.kind, preview.grant.binding, fingerprint, outgoingTarget(draft.to),
            outgoingSender(actor.sender), this.now(), draft.kind === 'mail' ? mailAccount(owner, actor.identity) : null,
            preview.inquiry ? sourceDigest(owner, preview.inquiry.anchor) : null, submission.anchor ? JSON.stringify(submission) : null);
        if (preview.location) this.drafts.submitted(owner, preview.location, id, actor);
        else if (automatic?.request) this.drafts.submittedDirect(owner, automatic.request.anchor, id, draft, actor, preview.details);
        this.db.exec('RELEASE submit_outgoing');
      } catch (error) {
        this.db.exec('ROLLBACK TO submit_outgoing; RELEASE submit_outgoing');
        throw error;
      }
      this.previews.delete(owner);
      this.reviews.delete(owner);
      const sendContext = this.context(owner, draft.kind, preview.grant, signal, () => {
        if (automatic) this.checkAutomatic(owner, automatic);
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
      if (saved.changes === 1 && status === 'accepted' && this.opts.announce && !automatic) {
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
    this.syncVoiceDrafts(owner);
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
    if (command.op === 'outgoingSend') {
      onlyFields(command, ['op', 'draft', 'location']);
      const { location, draft } = command;
      onlyFields(location, ['anchor', 'version']);
      if (!this.opts.automatic?.(owner) || inquiryAnchor(location.anchor)) throw Error(invalid);
      const result = await this.sendAutomatically(owner, draft, { current: () => true }, location);
      if (!this.drafts.list(owner).find(row => row.anchor === location.anchor)?.receipt && result) throw Error(result);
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
      case 'outgoingRetry': await this.retryDirect(owner, command.id); break;
      case 'outgoingStop': this.db.prepare(`UPDATE pi_companion_outgoing SET stopped=1
        WHERE owner=? AND id=? AND status IN ('queued','unknown') AND hidden=0`).run(owner, command.id); break;
    }
  }

  clearDraft(owner: string, kind?: CompanionOutgoingKind) {
    for (const [id, item] of this.voiceDrafts)
      if (item.owner === owner && (!kind || kind === item.plan.channel)) this.voiceDrafts.delete(id);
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
