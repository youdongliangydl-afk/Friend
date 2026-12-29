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

export type CompanionOutgoingKind = 'mail' | 'lark';

export type CompanionOutgoingDraft =
  | { kind: 'mail'; to: string; subject: string; body: string; from?: string }
  | { kind: 'lark'; to: string; body: string };

export interface SavedOutgoingDraft {
  anchor: string;
  version: number;
  updated: number;
  draft: CompanionOutgoingDraft;
  receipt?: string;
}

export type DraftLocation = { anchor: string; version: number };

export type CompanionOutgoingCommand =
  | { op: 'outgoingSave'; location: DraftLocation; draft: CompanionOutgoingDraft }
  | { op: 'outgoingRevise'; location: DraftLocation; body: string; instruction: string }
  | { op: 'outgoingPreview'; location?: DraftLocation; draft: CompanionOutgoingDraft }
  | { op: 'outgoingConfirm' | 'outgoingCancel' | 'outgoingVerify' | 'outgoingStop'; id: string };

export interface CompanionOutgoingPreview {
  /** Opened by a local command, not by the editor. Local edits must take precedence. */
  fromDialogue?: true;
  anchor?: string;
  id: string;
  draft: CompanionOutgoingDraft;
  sender: string;
  senderLabel: string;
  expires: number;
}

export interface CompanionOutgoingReceipt {
  id: string;
  kind: CompanionOutgoingKind;
  status: 'sending' | 'accepted' | 'queued' | 'unknown' | 'rejected';
  at: number;
  providerId?: string;
  stopped?: boolean;
  checkedAt?: number;
  verification?: 'matching' | 'missing' | 'unavailable';
}

export interface CompanionOutgoingView {
  drafts?: SavedOutgoingDraft[];
  /** Returned only to the initiating editor, never included in a refresh. */
  revisionText?: string;
  available: CompanionOutgoingKind[];
  larkChats: string[];
  mailScope?: string;
  preview?: CompanionOutgoingPreview;
  /** Short-lived navigation feedback. Never used as a delivery authorization. */
  reviewNotice?: { id: string; anchor?: string; text: string };
  receipts: CompanionOutgoingReceipt[];
}

export const companionOutgoingBodyLimit = 12_000;
export const companionOutgoingSubjectLimit = 300;
