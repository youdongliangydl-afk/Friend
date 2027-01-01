import type { CompanionOutgoingDraft, CompanionOutgoingKind } from './companion-outgoing-contract';
import { companionLarkUser, runCompanionLarkCli, verifyLarkContactRecipient, type CompanionLarkCli } from './companion-sources-lark';
import { larkTargets } from './companion-sources-scope';
import { sourceDigest, sourceRecord, sourceTime } from './companion-sources-process';

export type OutgoingGrant = { scope: string; binding: string; revision: number };
export type OutgoingActor = { identity: string; sender: string; label: string };
export type OutgoingRecipientProof = { to: string; peer: string; label: string; detail?: string };
export type OutgoingResult = {
  status: 'accepted' | 'queued' | 'unknown' | 'rejected';
  providerId?: string;
};
// A content search alone is not an acknowledgement. Only a transport with
// an original submission receipt can attest to the exact attempt and version.
export type OutgoingAcknowledgement = Pick<OutgoingAttempt, 'id' | 'kind' | 'fingerprint' | 'sender' | 'target'> & {
  status: 'accepted';
  providerId: string;
};
export type Verification = 'matching' | 'missing' | 'unavailable' | OutgoingAcknowledgement;

export interface OutgoingContext {
  grant: OutgoingGrant;
  signal: AbortSignal;
  check: () => void;
  checkActor: (actor: OutgoingActor) => void;
}

export interface OutgoingAttempt {
  id: string;
  kind: CompanionOutgoingKind;
  fingerprint: string;
  target: string;
  sender: string;
  at: number;
  providerId?: string;
  mail?: { from: string; to: string; subject: string };
}

export interface OutgoingTransport {
  actor(draft: CompanionOutgoingDraft, context: OutgoingContext): Promise<OutgoingActor>;
  send(draft: CompanionOutgoingDraft, actor: OutgoingActor, id: string, context: OutgoingContext): Promise<OutgoingResult>;
  verify(attempt: OutgoingAttempt, context: OutgoingContext): Promise<Verification>;
  recipient?(to: string, context: OutgoingContext): Promise<OutgoingRecipientProof | undefined>;
}

export const outgoingFingerprint = (draft: CompanionOutgoingDraft) => sourceDigest(
  draft.kind, draft.to, draft.kind === 'mail' ? draft.subject : '', draft.body,
);
export const outgoingTarget = (to: string) => sourceDigest(to);
export const outgoingSender = (sender: string) => sourceDigest(sender);

export function outgoingLarkChats(scope: string): string[] {
  return larkTargets(scope).flatMap((target) => target.type === 'chat' ? [target.id] : []);
}

const larkUnavailable = '飞书未返回可核对结果，请检查已连接的飞书账号、会话和发送权限。';
const larkMessageId = /^om_[A-Za-z0-9_-]{4,128}$/;
const explicitLarkRejections = new Set([230001, 230018, 230022, 230025, 230028, 230029, 230034, 230035, 230038, 232009]);

export function companionOutgoingLark(cli: CompanionLarkCli = runCompanionLarkCli): OutgoingTransport {
  const actor = async (context: OutgoingContext) => {
    const user = await companionLarkUser(cli, context.signal, context.check);
    const bound = { identity: user.identity, sender: user.openId, label: user.name || '飞书用户' };
    context.checkActor(bound);
    return bound;
  };

  return {
    async recipient(to, context) {
      if (!outgoingLarkChats(context.grant.scope).includes(to)) return;
      const self = await actor(context);
      const choice = await verifyLarkContactRecipient(to, { identity: self.identity, openId: self.sender },
        context.signal, () => context.checkActor(self), cli);
      if (!choice) return;
      return { to, peer: choice.sender, label: choice.name, ...(choice.label !== choice.name && { detail: choice.label }) };
    },
    async actor(draft, context) {
      if (draft.kind !== 'lark' || !outgoingLarkChats(context.grant.scope).includes(draft.to))
        throw Error('请选择设置中已授权的飞书会话。');
      return actor(context);
    },
    async send(draft, sender, id, context) {
      context.checkActor(sender);
      const result = sourceRecord(await cli([
        'im', '+messages-send', '--as', 'user', '--chat-id', draft.to, '--msg-type', 'text',
        '--content', JSON.stringify({ text: draft.body }), '--idempotency-key', id, '--format', 'json',
      ], context.signal, larkUnavailable, { readRejection: true }));
      const data = sourceRecord(result.data);
      const failure = sourceRecord(result.error);
      if (result.ok === false && result.identity === 'user' && data.message_id === undefined &&
          typeof failure.code === 'number' && explicitLarkRejections.has(failure.code)) return { status: 'rejected' };
      if (result.ok !== true || result.identity !== 'user' || data.chat_id !== draft.to ||
          typeof data.message_id !== 'string' || !larkMessageId.test(data.message_id)) return { status: 'unknown' };
      const returnedSender = sourceRecord(data.sender);
      if (returnedSender.id !== undefined && returnedSender.id !== sender.sender) return { status: 'unknown' };
      return { status: 'accepted', providerId: data.message_id };
    },
    async verify(attempt, context) {
      const to = outgoingLarkChats(context.grant.scope).find((chat) => outgoingTarget(chat) === attempt.target);
      if (!to) return 'unavailable';
      const sender = await actor(context);
      if (outgoingSender(sender.sender) !== attempt.sender) return 'unavailable';
      context.check();
      const result = sourceRecord(await cli([
        'im', '+chat-messages-list', '--as', 'user', '--chat-id', to,
        '--start', new Date(attempt.at).toISOString(), '--end', new Date(attempt.at + 120_000).toISOString(),
        '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json',
      ], context.signal, larkUnavailable));
      const data = sourceRecord(result.data);
      if (result.ok !== true || result.identity !== 'user' || !Array.isArray(data.messages) ||
          (data.chat_id !== undefined && data.chat_id !== to)) return 'unavailable';
      await actor(context);
      const matches = data.messages.slice(0, 50).some((item) => {
        const message = sourceRecord(item);
        const at = sourceTime(message.create_time);
        if (message.msg_type !== 'text' || message.deleted === true || message.updated === true ||
            (message.chat_id !== undefined && message.chat_id !== to) ||
            sourceRecord(message.sender).id !== sender.sender || at === undefined ||
            at < attempt.at || at > attempt.at + 120_000) return false;
        const body = typeof message.content === 'string' ? message.content : sourceRecord(message.content).text;
        return typeof body === 'string' && outgoingFingerprint({ kind: 'lark', to, body }) === attempt.fingerprint;
      });
      return matches ? 'matching' : 'missing';
    },
  };
}
