import type { Message } from './shared';

export function outgoingReplyEligible(item: Message) {
  return item.role === 'assistant' && item.finalAnswer && item.text.trim().length > 0 &&
    !item.running && !item.error && !item.emptyFailure && !item.truncated && !item.lengthTruncated &&
    !item.priorWorkspace && !item.planDocument && !item.widget && !item.personalDelivery &&
    !item.localDeliveryReport && !item.taskOrigin && !item.tool && !item.sources?.length && item.backgroundStart === undefined;
}

const emailPattern = /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

export function outgoingEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 254 || !emailPattern.test(raw)) return;
  const at = raw.lastIndexOf('@');
  if (at > 64) return;
  return raw.slice(0, at + 1) + raw.slice(at + 1).toLowerCase();
}

// A valid mailbox can also be a substring of a different valid mailbox.
// Check boundaries against the unmodified utterance before normalizing it.
export function spokenMailbox(text: string, address: unknown): address is string {
  if (typeof address !== 'string' || !outgoingEmail(address) || text.match(/@/gu)?.length !== 1) return false;
  const at = text.indexOf(address);
  return at >= 0 && !/[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]$/u.test(text.slice(0,at)) &&
    !/^[a-zA-Z0-9.-]/u.test(text.slice(at+address.length));
}

/** Only an explicitly granted sent mailbox may be used for a receipt check.
 * Unknown local aliases remain manual, even when the account can send. */
export function outgoingSentScope(scope?: string): boolean {
  const [, ...folders] = (scope ?? '').split('/').map(part => part.trim());
  if (folders.length !== 1 && !(folders.length === 2 && /^\[(?:Gmail|Google Mail)\]$/iu.test(folders[0]))) return false;
  return /^(?:Sent(?: Mail| Messages| Items)?|已发送(?:邮件)?|已傳送(?:郵件)?|寄件備份|已寄出)$/iu.test(folders.at(-1) ?? '');
}

export type CompanionOutgoingKind = 'mail' | 'lark';

export type CompanionOutgoingDraft =
  | { kind: 'mail'; to: string; subject: string; body: string; from?: string }
  | { kind: 'lark'; to: string; body: string };

/** Host only. Neither the evidence nor a destination is accepted from a command. */
export interface OutgoingInquiry {
  at: number;
  revision: string;
  expires: number;
  canAsk: boolean;
  target?: { kind: CompanionOutgoingKind; to: string; binding: string; revision: number; direct?: true };
  subject?: string;
  addressee?: string;
  privateTerms: readonly string[];
  privateQuotes: readonly string[];
}

export const inquiryAnchor = (anchor: string) => anchor.startsWith('meeting:');
export const linkedOutgoingAnchor = (anchor: string) => anchor.startsWith('invitation:');
export const directOutgoingAnchor = (anchor: string) => anchor.startsWith('direct-outgoing:');

export type OutgoingRevision = { previous: CompanionOutgoingDraft; canRestore: boolean };
export type OutgoingPrivacy = { noEntryCode: true; blocked: boolean };
export type OutgoingRecipientLabel = { label: string };

/** Supplied only by the host. Private values are never projected to the client. */
export interface LinkedOutgoingRules {
  noEntryCode?: true;
  privateTerms?: readonly string[];
  addressee?: string;
  requiresVerifiedRecipient?: true;
  summary?: string;
}

export interface SavedOutgoingDraft {
  voiceRevisionId?: string;
  anchor: string;
  version: number;
  updated: number;
  draft: CompanionOutgoingDraft;
  receipt?: string;
  submittedBy?: { sender: string; label: string };
  needsUpdate?: true;
  inquiryRevision?: string;
  displayVersion?: number;
  revision?: OutgoingRevision;
  privacy?: OutgoingPrivacy;
  correctionOf?: string;
  addressee?: string;
  recipient?: OutgoingRecipientLabel;
  requiresVerifiedRecipient?: true;
}

export type DraftLocation = { anchor: string; version: number };

export type CompanionOutgoingCommand =
  | { op: 'outgoingInquiry'; location: DraftLocation; revision: string; body: string; review: boolean }
  | { op: 'outgoingSave'; location: DraftLocation; draft: CompanionOutgoingDraft }
  | { op: 'outgoingRevise'; location: DraftLocation; body: string; instruction: string }
  | { op: 'outgoingRestore'; location: DraftLocation }
  | { op: 'outgoingDiscardCorrection'; location: DraftLocation }
  | { op: 'outgoingFindRecipients'; location: DraftLocation }
  | { op: 'outgoingChooseRecipient'; location: DraftLocation; id: string; draft: CompanionOutgoingDraft }
  | { op: 'outgoingPreview'; location?: DraftLocation; draft: CompanionOutgoingDraft }
  | { op: 'outgoingSend'; location: DraftLocation; draft: CompanionOutgoingDraft }
  | { op: 'outgoingConfirm' | 'outgoingCancel' | 'outgoingVerify' | 'outgoingStop' | 'outgoingRetry'; id: string };

export interface CompanionOutgoingPreview {
  /** Opened by a local command, not by the editor. Local edits must take precedence. */
  fromDialogue?: true;
  anchor?: string;
  addressee?: string;
  id: string;
  draft: CompanionOutgoingDraft;
  sender: string;
  senderLabel: string;
  expires: number;
  displayVersion?: number;
  revision?: OutgoingRevision;
  privacy?: OutgoingPrivacy;
}

export interface OutgoingSubmission {
  anchor?: string;
  version?: number;
  draft: CompanionOutgoingDraft;
  recipient?: string;
  sender: string;
  senderLabel: string;
  summary?: string;
}

export interface CompanionOutgoingReceipt {
  id: string;
  kind: CompanionOutgoingKind;
  status: 'sending' | 'accepted' | 'queued' | 'unknown' | 'rejected';
  at: number;
  providerId?: string;
  stopped?: boolean;
  verificationBlocked?: true;
  canRetry?: true;
  checkedAt?: number;
  verification?: 'matching' | 'missing' | 'unavailable';
  submission?: OutgoingSubmission;
}

export interface CompanionOutgoingView {
  drafts?: SavedOutgoingDraft[];
  /** Returned only to the initiating editor, never included in a refresh. */
  revisionText?: string;
  available: CompanionOutgoingKind[];
  automatic?: true;
  larkChats: string[];
  recipientChoices?: { anchor: string; options: { id: string; label: string; detail?: string }[] };
  discardedCorrections?: string[];
  mailScope?: string;
  preview?: CompanionOutgoingPreview;
  /** Short-lived navigation feedback. Never used as a delivery authorization. */
  reviewNotice?: { id: string; anchor?: string; text: string };
  receipts: CompanionOutgoingReceipt[];
}

export const companionOutgoingBodyLimit = 12_000;
export const companionOutgoingSubjectLimit = 300;
