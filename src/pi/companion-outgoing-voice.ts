import { companionOutgoingSubjectLimit, outgoingEmail, type CompanionOutgoingKind } from './companion-outgoing-contract';
import type { DirectOutgoing } from './companion-outgoing-dialogue';
import { draftText } from './companion-outgoing-drafts';

export interface VoiceDraft {
  channel?: CompanionOutgoingKind;
  name?: string;
  email?: string;
  changeRecipient?: true;
  noEntryCode?: true;
}

type OutgoingAction =
  | { op: 'status'; channel: CompanionOutgoingKind | 'either' }
  | { op: 'draft' | 'revise'; draft: VoiceDraft }
  | { op: 'direct'; draft: VoiceDraft; delivery: DirectOutgoing };

const fields = new Set(['op', 'channel', 'recipient', 'changeRecipient', 'noEntryCode', 'subject', 'body']);

// The current voice model has already selected the operation. Check only the
// provenance and shape of data. A display label is never a provider address.
export function voiceOutgoingAction(text: string, args?: Record<string, unknown>): OutgoingAction | undefined {
  if (!args || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Reflect.ownKeys(args).some(key => typeof key !== 'string' || !fields.has(key))) return;
  const { op, channel, recipient, changeRecipient, noEntryCode, subject, body } = args;
  if (op === 'status') {
    if (Object.keys(args).some(key => key !== 'op' && key !== 'channel')) return;
    if (channel === undefined || channel === 'either' || channel === 'lark' || channel === 'mail')
      return { op, channel: channel ?? 'either' };
    return;
  }
  if (op !== 'draft' && op !== 'revise' && op !== 'direct') return;
  if (channel !== 'mail' && channel !== 'lark' && !(op === 'revise' && channel === undefined)) return;
  if (changeRecipient !== undefined && (changeRecipient !== true || op !== 'revise')) return;
  if (noEntryCode !== undefined && noEntryCode !== true) return;
  if (recipient !== undefined && (typeof recipient !== 'string' || !recipient.trim() || recipient !== recipient.trim() ||
      !text.includes(recipient) || (op === 'revise' && !changeRecipient))) return;
  const email = outgoingEmail(recipient);
  if (email && (channel === 'lark' || text.match(/@/gu)?.length !== 1 ||
      /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]$/u.test(text.slice(0, text.indexOf(recipient as string))) ||
      /^[a-zA-Z0-9.-]/u.test(text.slice(text.indexOf(recipient as string) + email.length)))) return;
  if (recipient && !email && !/^[\p{L}·]{1,16}$/u.test(recipient)) return;
  if (subject !== undefined && (channel === 'lark' || typeof subject !== 'string' || !subject.trim() ||
      subject.length > companionOutgoingSubjectLimit || /[\r\n\t]/u.test(subject))) return;
  if (body !== undefined && typeof body !== 'string') return;
  const draft: VoiceDraft = { channel, changeRecipient, noEntryCode, email, name: email ? undefined : recipient };
  if (op !== 'direct') return { op, draft };

  // Only a complete, literal payload from this final utterance can use the
  // existing direct-send path. Rewording and generated content stay drafts.
  if (!recipient || !body || !text.includes(body)) return;
  const literal = draftText(body);
  if (channel === 'mail') {
    if (!email || !subject || !text.includes(subject)) return;
    return { op, draft, delivery: { draft: { kind: 'mail', to: email, subject, body: literal } } };
  }
  if (channel === 'lark') return { op, draft, delivery: { name: recipient, draft: { kind: 'lark', to: '', body: literal } } };
}
