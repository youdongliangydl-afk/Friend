import type { Message } from './shared';
import { voiceTurnId } from './personal-voice-contract';
import type { VoiceDraft } from './companion-outgoing-voice';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, outgoingEmail, outgoingReplyEligible,
  type CompanionOutgoingDraft, type CompanionOutgoingReceipt, type CompanionOutgoingView, type SavedOutgoingDraft,
} from './companion-outgoing-contract';
import { changesRecipient, localDraftOnly, outgoingDraftTurn } from './companion-outgoing-dialogue';
import { noOutgoingEntryCode } from './companion-outgoing-privacy';

export interface OutgoingCardData {
  id: string;
  at: number;
  draft: CompanionOutgoingDraft;
  // A revision changes the body on the original card. Its reply remains in chat.
  revisionId?: string;
  introduction?: string;
  addressee?: string;
  noEntryCode?: true;
  requiresVerifiedRecipient?: true;
  saved?: SavedOutgoingDraft;
  receipt?: CompanionOutgoingReceipt;
}

const request = /(?:写|起草|草拟|拟|准备|润色|改写|编辑|回复|发一|发送|代发|转告|发给|发条|发封).{0,48}(?:邮件|邀请函|邀请信|通知函|飞书|消息|短信|回信|致谢信|道歉信)|(?:邮件|邀请函|飞书消息|消息草稿|回信).{0,30}(?:起草|写一|改写|润色|改成)|(?:帮我|替我|请你)(?:问问|问一下|告诉|通知|回复|转告)|\b(?:draft|write|compose|send)\b.{0,60}\b(?:e-?mail|message|invitation|reply)\b/iu;
const specific = /(?:给|向|替|帮).{0,36}(?:写|发|问|说|改|约|邀请|通知|转告)|请(?:把|将|再|改|帮)|发(?:消息|邮件|飞书)|起草|草拟|改写|润色|更简洁|再短一点|改得|写一封|回一封|邀请函|这封信|改成|告知|告诉|转告|回复|写信|通知|\b(?:rewrite|revise|shorten|invite)\b/iu;
const unrelated = /(?:邮件|飞书|消息|短信).{0,10}(?:工具|功能|系统|程序|插件|代码|组件|脚本|应用|模板|测试用例)|(?:测试|介绍|研究|分析|总结|查询|阅读|检查|搜索|查找).{0,8}(?:邮件|飞书|消息)/u;
const discussion = /(?:不要|不用|不必|无需|别)(?:帮我|再)?(?:写|拟|起草)|如何(?:写|发|拟)|怎么(?:写|发|拟)|怎样写|举例|模拟收件箱|仅解释|只问|\b(?:how to|(?:do not|don't) (?:write|draft))\b/iu;
const marker = /(?:^|\n)(?:[ #*]*)(邮件草稿|飞书(?:消息)?草稿|消息草稿|Email draft|Message draft)[*：: \t]*\r?\n/iu;
const subjectLine = /^(?:[* ]*)(?:邮件主题|主题|Subject)[* ]*[:：][* \t]*([^\r\n]*)\r?\n/iu;
const recipientLine = /^[* ]*(?:收件人|收件地址|To)[* ]*[:：].*\r?\n/iu;
const bodyLine = /^[* ]*(?:正文|Body)[* ]*[:：][* \t]*(?:\r?\n)?/iu;

// Recognizing a writing request only changes presentation. A reply never specifies a
// destination, authorizes a channel, starts a model call or initiates a preview.
export function draftFromReply(user: string, reply: string): CompanionOutgoingDraft | undefined {
  let body = reply.trim();
  const heading = marker.exec(body);
  if (!user.trim() || !body || discussion.test(user) || (!request.test(user) && !(heading && (specific.test(user) || outgoingDraftTurn(user))))) return;
  // A combined action report must never become part of the message body.
  if (!heading && (unrelated.test(user) || (outgoingDraftTurn(user) && !localDraftOnly(user)))) return;
  return extractDraft(body, heading, user);
}

// Parse the existing assistant reply envelope only. No words in that reply can
// select the channel or destination of a voice draft.
export function voiceDraftFromReply(plan: VoiceDraft, reply: Message) {
  if (!outgoingReplyEligible(reply) || !plan.channel) return;
  const body = reply.text.trim();
  const heading = marker.exec(body);
  if (heading) return extractDraft(body, heading, '', plan);
}

function extractDraft(body: string, heading: RegExpExecArray | null, user: string, voice?: VoiceDraft): CompanionOutgoingDraft | undefined {
  if (heading) body = body.slice(heading.index + heading[0].length).trim();
  let subject = '';
  for (let index = 0; index < 2; index++) {
    const header = subjectLine.exec(body) ?? recipientLine.exec(body);
    if (!header) break;
    if (header[1]) subject = header[1].trim().replace(/\*\*$/u, '');
    body = body.slice(header[0].length).trim();
  }
  body = body.replace(bodyLine, '').trim();
  if (!body || body.length > companionOutgoingBodyLimit || subject.length > companionOutgoingSubjectLimit ||
      (!heading && !subject && /无法(?:写|起草)|请(?:先)?提供|还需要|已经?发送|已发出|请问.{0,20}(?:收件人|内容|写给谁)/u.test(body))) return;
  if (voice) return voice.channel === 'lark' ? { kind: 'lark', to: '', body } :
    { kind: 'mail', to: voice.email ?? '', subject, body };
  if (/飞书|\b(?:lark|feishu)\b/iu.test(user) || heading?.[1].startsWith('飞书'))
    return { kind: 'lark', to: '', body };
  // Do not guess an address from names, the model's reply, multiple addresses or quoted text.
  const addresses = user.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu) ?? [];
  const to = addresses.length === 1 && /(?:给|至|收件人|发往|\bto\b)[\s：:]*$/iu.test(user.split(addresses[0])[0])
    ? addresses[0] : '';
  return { kind: 'mail', to: outgoingEmail(to) ?? '', subject, body };
}

// A name in an instruction is a label, never a channel address. Even a
// matching display name is insufficient to select a Lark chat or mailbox.
export function addressedTo(text: string) {
  const name = /(?:给|向)\s*([\p{L}·]{1,16}?)\s*(?:拟|写|起草|草拟|准备|发|说|问)/u.exec(text)?.[1] ??
    /(?:飞书(?:消息)?[，,。\s]*|(?:发|发送)给)(?:跟|给|告诉|问问|通知|转告)?\s*([\p{L}·]{1,16}?)(?=[，,。；;：:\s]|$|(?:周[一二三四五六日天]|明天|后天|我|说|一条|个消息))/u.exec(text)?.[1] ??
    /(?:收件人|发给的人|接收人)\s*(?:改成|改为|换成|换为|调整为|设为)\s*([\p{L}·]{1,16})(?=[，,。；;\s]|$)/u.exec(text)?.[1];
  return name && !/[和与或]/u.test(name) ? name : undefined;
}

export function outgoingMarkedRevision(instruction: string, reply: Message) {
  return outgoingReplyEligible(reply) && marker.test(reply.text.trim()) ? draftFromReply(instruction, reply.text) : undefined;
}

/** Both Host and renderer project the same immutable transcript. A pending
 * turn or a subject change breaks the implicit reference to a draft. */
export function dialogueDrafts(messages: readonly Message[], outgoing: CompanionOutgoingView) {
  const cards = new Map<string, OutgoingCardData>();
  const saved = new Map(outgoing.drafts?.map(item => [item.anchor, item]));
  const revisions = new Map(outgoing.drafts?.flatMap(item => item.voiceRevisionId ? [[item.voiceRevisionId, item.anchor] as const] : []));
  const discarded = new Set(outgoing.discardedCorrections);
  const receipts = new Map(outgoing.receipts.map(item => [item.id, item]));
  function add(id: string, at: number, draft?: CompanionOutgoingDraft) {
    const record = saved.get(id);
    const current = record?.draft ?? draft;
    if (!current) return;
    const card: OutgoingCardData = { id, at, draft: current, saved: record,
      ...(record?.addressee && { addressee: record.addressee }),
      ...(record?.requiresVerifiedRecipient && { requiresVerifiedRecipient: true as const }),
      ...(record?.privacy && { noEntryCode: true as const }),
      receipt: record?.receipt ? receipts.get(record.receipt) : undefined };
    cards.set(id, card);
    return card;
  }

  let voice = false;
  let prompt: Message | undefined;
  let active: OutgoingCardData | undefined;
  let target: OutgoingCardData | undefined;
  for (const item of messages) {
    if (item.role === 'user') {
      prompt = item.personalTurn?.kind === 'coordination' || item.taskOrigin || item.priorWorkspace ||
        item.running || item.error || item.truncated || item.automaticChoice ? undefined : item;
      voice = !!item.voiceInput || voiceTurnId(item.personalTurn?.requestId);
      target = !voice && active && prompt && !item.replyTo && !item.companionRef && !item.materials?.length &&
        outgoingDraftTurn(item.text) === 'revise' ? active : undefined;
      active = undefined;
      continue;
    }
    if (!outgoingReplyEligible(item)) {
      if (item.role === 'assistant' && (item.error || item.lengthTruncated || item.finalAnswer)) {
        prompt = target = active = undefined;
      }
      continue;
    }
    if (discarded.has(item.id)) {
      active = target;
      prompt = target = undefined;
      continue;
    }
    if (voice) {
      // Voice cards and revisions are bound by the host to a consumed turn.
      // In particular, an unrelated answer with a draft-like heading is inert.
      const anchor = revisions.get(item.id);
      active = anchor ? cards.get(anchor) : add(item.id, item.at);
      if (active && !anchor) {
        const heading = marker.exec(item.text.trim());
        if (heading?.index) active.introduction = item.text.trim().slice(0, heading.index).trim();
      }
      prompt = target = undefined;
      voice = false;
      continue;
    }
    const draft = prompt ? draftFromReply(prompt.text, item.text) : undefined;
    const heading = marker.exec(item.text.trim());
    if (target && prompt && !saved.has(item.id)) {
      // Never treat a clarification or completion report as a replacement.
      const readdress = changesRecipient(prompt.text);
      if ((heading && draft) || readdress) {
        active = target;
        if (noOutgoingEntryCode(prompt.text)) target.noEntryCode = true;
        if (!target.saved || (!target.saved.receipt && target.saved.updated < prompt.at)) {
          // A spoken name (including a corrected one) is not an address.
          if (readdress) {
            target.addressee = undefined;
            target.draft = { ...target.draft, to: '' };
          }
          if (heading && draft) target.draft = { ...target.draft, body: draft.body };
          target.revisionId = item.id;
        }
      }
    } else {
      active = add(item.id, item.at, draft);
      if (active && prompt) {
        if (!active.saved?.voiceRevisionId) active.addressee = addressedTo(prompt.text) ?? active.addressee;
        if (active.addressee && draft?.kind === 'lark') active.requiresVerifiedRecipient = true;
        if (noOutgoingEntryCode(prompt.text)) active.noEntryCode = true;
        if (heading?.index) active.introduction = item.text.trim().slice(0, heading.index).trim();
      }
    }
    prompt = target = undefined;
  }
  for (const record of saved.values()) {
    if (record.correctionOf && !cards.has(record.anchor)) add(record.anchor, record.updated);
  }
  return { cards, active, add };
}
