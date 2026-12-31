import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, inquiryAnchor, outgoingSentScope,
  type CompanionOutgoingCommand, type CompanionOutgoingDraft, type CompanionOutgoingKind,
  type CompanionOutgoingPreview, type DraftLocation, type CompanionOutgoingReceipt, type CompanionOutgoingView, type OutgoingInquiry,
} from './companion-outgoing-contract';
import { dialogueDrafts } from './companion-outgoing-cards';
import type { Message } from './shared';
import { OutgoingDraftStore, draftText } from './companion-outgoing-drafts';
import { checkInquiry, checkInquiryRecipient, inquiryChanged, inquiryDraft, inquiryUnavailable } from './companion-outgoing-inquiry';
import { companionOutgoingMail, outgoingEmail } from './companion-outgoing-mail';
import {
  companionOutgoingLark, outgoingFingerprint, outgoingLarkChats, outgoingSender, outgoingTarget,
  type OutgoingActor, type OutgoingAttempt, type OutgoingContext, type OutgoingGrant, type OutgoingTransport,
} from './companion-outgoing-transport';
import { companionSourceBinding } from './companion-sources';
import { sourceDigest } from './companion-sources-process';
import { validateSourceScope } from './companion-sources-scope';

const previewLifetime = 10 * 60_000;
const operations = ['outgoingInquiry', 'outgoingSave', 'outgoingRevise', 'outgoingPreview', 'outgoingConfirm', 'outgoingCancel', 'outgoingVerify', 'outgoingStop'] as const;
const invalid = '外发请求无效，请重新预览。';
const expired = '这次预览已失效，请重新核对并确认。';
const authorizationChanged = '连接范围或发送身份已变化，请重新预览。';
const revoked = '请在「应用与服务」中确认该连接和读取范围。';
const actionRunning = '正在处理当前外发操作，请稍候。';
const duplicate = '同一内容的前一次外发仍在核实，请先查看回执。';
const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;
const chatId = /^oc_[A-Za-z0-9_-]{4,125}$/;
const token = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

type InquiryReview = Pick<OutgoingInquiry, 'revision' | 'expires' | 'at' | 'addressee'> & { anchor: string };
type Preview = { location?: DraftLocation; view: CompanionOutgoingPreview; grant: OutgoingGrant; actor: OutgoingActor; inquiry?: InquiryReview };
type ReceiptRow = OutgoingAttempt & {
  binding: string;
  mailAccount: string | null;
  inquiryKey: string | null;
  status: CompanionOutgoingReceipt['status'];
  checkedAt: number | null;
  verification: CompanionOutgoingReceipt['verification'] | null;
  stopped: number;
  hidden: number;
};
type TimeRange = { since?: number; until?: number };

export interface CompanionOutgoingOptions {
  grant: (owner: string, kind: CompanionOutgoingKind) => OutgoingGrant | undefined;
  transports?: Partial<Record<CompanionOutgoingKind, OutgoingTransport>>;
  now?: () => number;
  sources?: (owner: string) => ReadonlyMap<string, number>;
  inquiry?: (owner: string, anchor: string) => OutgoingInquiry | undefined;
  beforeInquiryConfirm?: (owner: string, anchor: string) => Promise<void>;
  revise?: (owner: string, anchor: string, body: string, instruction: string) => Promise<string>;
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

// A folder grant may be changed from Inbox to Sent. Verification may only
// follow that change when the exact sending account is still authorized.
function mailAccount(owner: string, identity: string) {
  return sourceDigest('outgoing-mail-account-v1', owner, identity);
}

function publicReceipt(row: ReceiptRow): CompanionOutgoingReceipt {
  return {
    id: row.id, kind: row.kind, status: row.status, at: row.at,
    ...(row.providerId && { providerId: row.providerId }),
    ...(row.stopped === 1 && { stopped: true }),
    ...(row.checkedAt !== null && { checkedAt: row.checkedAt }),
    ...(row.verification && { verification: row.verification }),
  };
}

/** Only the explicitly confirmed Personal main-chat command calls a transport's send. */
export class CompanionOutgoing {
  private readonly drafts: OutgoingDraftStore;
  private readonly previews = new Map<string, Preview>();
  private readonly reviews = new Map<string, { id: string; anchor?: string; text: string; expires: number }>();
  private readonly previewRequests = new Map<string, { anchor?: string }>();
  private readonly operations = new Map<string, { controller: AbortController; kind: CompanionOutgoingKind }>();
  private readonly now: () => number;
  private readonly transports: Record<CompanionOutgoingKind, OutgoingTransport>;

  constructor(private readonly db: DatabaseSync, private readonly opts: CompanionOutgoingOptions) {
    this.now = opts.now ?? Date.now;
    this.drafts = new OutgoingDraftStore(db, this.now, opts.sources, (owner, anchor) => opts.inquiry?.(owner, anchor)?.at);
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
      if (preview.inquiry) this.checkInquiryReview(owner, preview.inquiry, preview.view.draft);
    } catch {
      this.previews.delete(owner);
      return;
    }
    return preview;
  }

  view(owner: string): CompanionOutgoingView {
    const mail = this.grant(owner, 'mail');
    const lark = this.grant(owner, 'lark');
    const larkChats = lark ? outgoingLarkChats(lark.scope) : [];
    const available: CompanionOutgoingKind[] = [];
    if (mail) available.push('mail');
    if (larkChats.length) available.push('lark');
    const drafts = this.drafts.list(owner);
    const current = this.livePreview(owner)?.view;
    if (current?.anchor && !drafts.some(draft => draft.anchor === current.anchor)) this.previews.delete(owner);
    const visible = this.previews.get(owner)?.view;
    const preview = visible && { ...visible, draft: { ...visible.draft } };
    // Older unresolved operations still need their verify and stop controls.
    const receipts = this.db.prepare(`SELECT * FROM pi_companion_outgoing
      WHERE owner=? AND hidden=0 AND (
        (stopped=0 AND status IN ('sending','queued','unknown')) OR
        id IN (SELECT receipt FROM pi_companion_outgoing_drafts WHERE owner=?) OR rowid IN (
          SELECT rowid FROM pi_companion_outgoing WHERE owner=? AND hidden=0 ORDER BY at DESC, rowid DESC LIMIT 24
        )
      ) ORDER BY at DESC, rowid DESC`).all(owner, owner, owner) as unknown as ReceiptRow[];
    const notice = this.reviews.get(owner);
    const reviewNotice = notice?.text && this.now() < notice.expires ?
      { id: notice.id, anchor: notice.anchor, text: notice.text } : undefined;
    return { available, larkChats, drafts, ...(reviewNotice && { reviewNotice }), ...(preview && { preview }), ...(mail && { mailScope: mail.scope }),
      receipts: receipts.map(row => ({
        ...publicReceipt(row),
        ...(row.inquiryKey && !this.canVerifyInquiry(owner, row) && { verificationBlocked: true as const }),
      })) };
  }

  private row(owner: string, id: string) {
    return this.db.prepare('SELECT * FROM pi_companion_outgoing WHERE owner=? AND id=? AND hidden=0')
      .get(owner, id) as unknown as ReceiptRow | undefined;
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
  cancelReview(owner: string) {
    this.reviews.delete(owner);
    this.previewRequests.delete(owner);
    this.previews.delete(owner);
  }

  /** Called only for an explicit change to this exact linked instruction. */
  invalidateDraft(owner: string, anchor: string, initial?: CompanionOutgoingDraft) {
    if (this.reviews.get(owner)?.anchor === anchor) this.reviews.delete(owner);
    if (this.previewRequests.get(owner)?.anchor === anchor) this.previewRequests.delete(owner);
    if (this.previews.get(owner)?.view.anchor === anchor) this.previews.delete(owner);
    return this.drafts.invalidate(owner, anchor, initial);
  }

  showStatus(owner: string, messages: readonly Message[], kind: CompanionOutgoingKind | 'either') {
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

  private async preview(owner: string, draft: CompanionOutgoingDraft, source?: DraftLocation,
    dialogueCheck?: () => void, inquiry?: InquiryReview) {
    if (!source && this.opts.sources) throw Error(invalid);
    if (!!(source && inquiryAnchor(source.anchor)) !== !!inquiry) throw Error(invalid);
    if (source) this.drafts.checkReview(owner, source, draft);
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
      if (inquiry && source) this.drafts.check(owner, source);
      const location = inquiry ? source : source && this.drafts.save(owner, source, draft);
      this.previews.set(owner, { location, grant, actor, inquiry, view: {
        ...(dialogueCheck && { fromDialogue: true }), ...(location && { anchor: location.anchor }),
        ...(inquiry?.addressee && { addressee: inquiry.addressee }),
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
        actor = await transport.actor(draft, context);
        context.checkActor(actor);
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
      this.db.exec('SAVEPOINT submit_outgoing');
      try {
        this.db.prepare(`INSERT INTO pi_companion_outgoing
          (id, owner, kind, binding, fingerprint, target, sender, status, at, mailAccount, inquiryKey) VALUES (?,?,?,?,?,?,?,'sending',?,?,?)`)
          .run(id, owner, draft.kind, preview.grant.binding, fingerprint, outgoingTarget(draft.to),
            outgoingSender(actor.sender), this.now(), draft.kind === 'mail' ? mailAccount(owner, actor.identity) : null,
            preview.inquiry ? sourceDigest(owner, preview.inquiry.anchor) : null);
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
      });
      let status: CompanionOutgoingReceipt['status'] = 'unknown';
      let providerId: string | undefined;
      try {
        sendContext.checkActor(actor);
        const result = await transport.send(draft, actor, id, sendContext);
        status = result.status;
        providerId = result.providerId;
      } catch { /* A transport failure can follow an accepted send. Preserve the replay guard. */ }
      this.db.prepare(`UPDATE pi_companion_outgoing SET status=?, providerId=?
        WHERE owner=? AND id=? AND status='sending' AND hidden=0`).run(status, providerId ?? null, owner, id);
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
        const saved = kind === 'mail' ? this.drafts.list(owner).find(d => d.receipt === id) : undefined;
        const mail = saved?.draft.kind === 'mail' && saved.submittedBy &&
          outgoingSender(saved.submittedBy.sender) === sender && outgoingFingerprint(saved.draft) === fingerprint
          ? { from: saved.submittedBy.sender, to: saved.draft.to, subject: saved.draft.subject } : undefined;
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
    if (command.op === 'outgoingInquiry') return this.prepareInquiry(owner, command);
    if (command.op === 'outgoingSave' || command.op === 'outgoingRevise') {
      if (this.operations.has(owner)) throw Error(actionRunning);
      this.reviews.delete(owner);
      const location = command.location;
      this.drafts.check(owner, location);
      if (inquiryAnchor(location.anchor)) throw Error(invalid);
      if (this.previews.get(owner)?.view.anchor === location.anchor) this.previews.delete(owner);
      if (command.op === 'outgoingSave') {
        onlyFields(command, ['op', 'draft', 'location']);
        this.drafts.save(owner, location, command.draft);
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
        verification=NULL, target='', sender='', binding='', mailAccount=NULL, inquiryKey=NULL, at=0 WHERE owner=? AND at BETWEEN ? AND ?`)
        .run(owner, since, until);
      this.db.exec('RELEASE clear_companion_outgoing');
    } catch (error) {
      this.db.exec('ROLLBACK TO clear_companion_outgoing; RELEASE clear_companion_outgoing');
      throw error;
    }
  }
}
