export type CompanionOutgoingKind = 'mail' | 'lark';

export type CompanionOutgoingDraft =
  | { kind: 'mail'; to: string; subject: string; body: string; from?: string }
  | { kind: 'lark'; to: string; body: string };

export type CompanionOutgoingCommand =
  | { op: 'outgoingPreview'; draft: CompanionOutgoingDraft }
  | { op: 'outgoingConfirm' | 'outgoingCancel' | 'outgoingVerify' | 'outgoingStop'; id: string };

export interface CompanionOutgoingPreview {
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
  available: CompanionOutgoingKind[];
  larkChats: string[];
  mailScope?: string;
  preview?: CompanionOutgoingPreview;
  receipts: CompanionOutgoingReceipt[];
}

export const companionOutgoingBodyLimit = 12_000;
export const companionOutgoingSubjectLimit = 300;
