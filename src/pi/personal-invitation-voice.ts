import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { outgoingEmail, spokenMailbox } from './companion-outgoing-contract';
import { invitationDayOf } from './personal-invitation-language';

const field = (maxLength: number, description?: string) =>
  Type.Optional(Type.String({ minLength: 1, maxLength, ...(description && { description }) }));
const clock = (description: string) =>
  Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description }));

export const voiceInvitationSchema = Type.Object({
  op: Type.Enum(['create', 'update', 'hold', 'resume', 'restore'], { type: 'string',
    description: '单人邀约。补问或改约用 update，只给本轮明确的字段。暂停、继续、撤销修改只给 op。' }),
  day: field(10, '当地 YYYY-MM-DD'),
  time: clock('见面时间 HH:mm'),
  location: field(80, '明确地点，不猜入口'),
  activity: field(60),
  recipient: field(60, '唯一收件人姓名'),
  channel: Type.Optional(Type.Enum(['mail', 'lark'], { type: 'string' })),
  email: field(254),
  leadMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 720, description: '入场前分钟数，与 time 互斥' })),
  mailHint: field(60, '预约邮件主题线索'),
  mail: Type.Optional(Type.Boolean({ description: '查预约邮件，false 表示明确拒绝' })),
  calendar: Type.Optional(Type.Boolean({ description: '查日历，false 表示明确拒绝' })),
  omitCode: Type.Optional(Type.Literal(true, { description: '不带入场码' })),
  available: Type.Optional(Type.Literal(true, { description: '本人明确表示该时段有空' })),
  acceptSuggestion: Type.Optional(Type.Literal(true, { description: '本人接受当前冲突建议时段' })),
  admission: clock('在已有预约中选定入场时间'),
  unrelatedCancellation: Type.Optional(Type.Literal(true, { description: '本人确认待核取消通知与本次预约无关' })),
  delivery: Type.Optional(Type.Enum(['send', 'draft'], { type: 'string',
    description: '仅本人明确要求发到指定渠道和对象时 send，暂不发或只拟用 draft。' })),
}, { additionalProperties: false });

export type VoiceInvitation = Static<typeof voiceInvitationSchema>;

export function spokenInvitee(text: string, args?: {email?: unknown; recipient?: unknown}) {
  return (args?.email === undefined || spokenMailbox(text,args.email)) &&
    (args?.recipient === undefined || (typeof args.recipient === 'string' && !!args.recipient.trim() && text.includes(args.recipient)));
}

export function privacyOnlyVoiceUpdate(args: VoiceInvitation) {
  return !!args.omitCode && Object.keys(args).every(key => key === 'op' || key === 'omitCode' || key === 'delivery');
}

export function voiceInvitation(value: unknown, now: number): VoiceInvitation | undefined {
  if (!Check(voiceInvitationSchema, value)) return;
  const args = { ...value };
  const size = Object.keys(args).length;
  if (args.op !== 'create' && args.op !== 'update') return size === 1 ? args : undefined;
  if (size === 1 || Object.values(args).some(item => typeof item === 'string' &&
      (!item.trim() || item.trim() !== item || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(item)))) return;
  if (args.day && (args.day !== invitationDayOf(new Date(args.day + 'T00:00:00')) ||
      args.day < invitationDayOf(new Date(now)))) return;
  if (args.email) {
    const email = outgoingEmail(args.email);
    if (!email || args.channel === 'lark') return;
    args.email = email;
    args.channel = 'mail';
  }
  if (args.recipient && !/^[\p{L}\p{M}][\p{L}\p{M} .·'-]*$/u.test(args.recipient)) return;
  if (args.time && args.leadMinutes || args.acceptSuggestion && (args.time || args.leadMinutes) ||
      args.op === 'create' && (args.available || args.acceptSuggestion || args.admission || args.unrelatedCancellation)) return;
  if (args.delivery === 'send' && !(args.channel === 'mail' && args.email || args.channel === 'lark' && args.recipient)) return;
  return args;
}
