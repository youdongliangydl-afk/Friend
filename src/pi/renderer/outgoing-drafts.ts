import type { CompanionView, ScheduleConflict } from '../companion-contract';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit,
  type CompanionOutgoingDraft, type CompanionOutgoingReceipt, type SavedOutgoingDraft,
} from '../companion-outgoing-contract';
import type { Message } from '../shared';

export interface OutgoingCardData {
  id: string;
  at: number;
  draft: CompanionOutgoingDraft;
  saved?: SavedOutgoingDraft;
  receipt?: CompanionOutgoingReceipt;
}

export type OutgoingItem = {
  id: string; title: string; status: string; summary: string; pending: boolean; at: number;
};

const request = /(?:写|起草|草拟|拟|准备|润色|改写|编辑|回复|发一?|代发|转告|发给).{0,48}(?:邮件|邀请函|邀请信|通知函|飞书|消息|短信|回信|致谢信|道歉信)|(?:邮件|邀请函|飞书消息|消息草稿|回信).{0,30}(?:起草|写一|改写|润色|改成)|(?:帮我|替我|请你)(?:问问|问一下|告诉|通知|回复|转告)|\b(?:draft|write|compose|send)\b.{0,60}\b(?:e-?mail|message|invitation|reply)\b/iu;
const discussion = /(?:不要|不用|不必|无需|别)(?:帮我|再)?(?:写|拟|起草)|如何(?:写|发|拟)|怎么(?:写|发|拟)|怎样写|举例|模拟收件箱|仅解释|只问|\b(?:how to|(?:do not|don't) (?:write|draft))\b/iu;
const marker = /^(?:[ #*]*)(邮件草稿|飞书(?:消息)?草稿|消息草稿|Email draft|Message draft)[*：: \t]*\r?\n/iu;
const subjectLine = /^(?:[* ]*)(?:邮件主题|主题|Subject)[* ]*[:：][* \t]*([^\r\n]*)\r?\n/iu;
const recipientLine = /^[* ]*(?:收件人|收件地址|To)[* ]*[:：].*\r?\n/iu;
const bodyLine = /^[* ]*(?:正文|Body)[* ]*[:：][* \t]*(?:\r?\n)?/iu;

// Recognizing a writing request only changes presentation. A reply never specifies a
// destination, authorizes a channel, starts a model call or initiates a preview.
export function draftFromReply(user: string, reply: string): CompanionOutgoingDraft | undefined {
  let body = reply.trim();
  const heading = marker.exec(body);
  if (!user.trim() || !body || discussion.test(user) || (!heading && !request.test(user))) return;
  if (heading) body = body.slice(heading[0].length).trim();
  let subject = '';
  for (let index = 0; index < 2; index++) {
    const header = subjectLine.exec(body) ?? recipientLine.exec(body);
    if (!header) break;
    if (header[1]) subject = header[1].trim().replace(/\*\*$/u, '');
    body = body.slice(header[0].length).trim();
  }
  body = body.replace(bodyLine, '').trim();
  if (!body || body.length > companionOutgoingBodyLimit || subject.length > companionOutgoingSubjectLimit ||
      (!heading && !subject && /[?？]$|无法(?:写|起草)|请(?:先)?提供|还需要|已经?发送|已发出/u.test(body))) return;
  if (/飞书|\b(?:lark|feishu)\b/iu.test(user) || heading?.[1].startsWith('飞书'))
    return { kind: 'lark', to: '', body };
  // Do not guess an address from names, the model's reply, multiple addresses or quoted text.
  const addresses = user.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu) ?? [];
  const to = addresses.length === 1 && /(?:给|至|收件人|发往|\bto\b)[\s：:]*$/iu.test(user.split(addresses[0])[0])
    ? addresses[0] : '';
  return { kind: 'mail', to, subject, body };
}

export const localSlot = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function coordinationDraft(conflict: ScheduleConflict): CompanionOutgoingDraft {
  const slot = conflict.suggestion;
  const change = slot && slot.start > Date.now() ? '方便改到 ' + localSlot.formatRange(slot.start, slot.end) + ' 吗？'
    : '可以另约一个方便的时间吗？';
  return { kind: 'mail', subject: '协商会议时间', to: '', body: '你好，这个时段我已有安排。' + change + '谢谢。' };
}

export function outgoingCards(messages?: Message[], view?: CompanionView) {
  const result = new Map<string, OutgoingCardData>();
  if (!view?.outgoing) return result;
  const saved = new Map(view.outgoing.drafts?.map(item => [item.anchor, item]));
  const receipts = new Map(view.outgoing.receipts.map(item => [item.id, item]));
  function add(id: string, at: number, draft?: CompanionOutgoingDraft) {
    const record = saved.get(id);
    const current = record?.draft ?? draft;
    if (!current) return;
    result.set(id, { id, at, draft: current, saved: record,
      receipt: record?.receipt ? receipts.get(record.receipt) : undefined });
  }
  let prompt: string | undefined;
  for (const message of messages ?? []) {
    if (message.role === 'user') {
      prompt = message.personalTurn?.kind === 'coordination' || message.taskOrigin || message.priorWorkspace ||
        message.running || message.error || message.truncated ? undefined : message.text.trim();
      continue;
    }
    if (message.role !== 'assistant' || !message.finalAnswer || message.running || message.error ||
        message.priorWorkspace || message.emptyFailure || message.planDocument || message.backgroundStart ||
        message.truncated || message.lengthTruncated || message.widget || message.personalDelivery ||
        message.localDeliveryReport || message.taskOrigin || message.tool || message.sources?.length) continue;
    if (!prompt && !saved.has(message.id)) continue;
    add(message.id, message.at, prompt ? draftFromReply(prompt, message.text) : undefined);
    prompt = undefined;
  }
  for (const alert of view.alerts ?? []) {
    if (alert.conflict?.decision === 'draft')
      add('companion-alert-' + alert.id, alert.at, coordinationDraft(alert.conflict));
  }
  return result;
}

export function outgoingItems(messages?: Message[], view?: CompanionView): OutgoingItem[] {
  return [...outgoingCards(messages, view).values()].map(({ id, at, draft, receipt, saved }) => {
    const title = (draft.kind === 'mail' && draft.subject) || (draft.kind === 'lark' ? '飞书消息' : '邮件草稿');
    const missing = !draft.to.trim() ? draft.kind === 'lark' ? '还需选择收件会话' : '还需填写收件人邮箱'
      : draft.kind === 'mail' && !draft.subject.trim() ? '还需填写主题' : '';
    const status = receipt?.stopped ? '已停止跟进' : receipt?.status === 'accepted' ? '已接收' :
      receipt?.status === 'sending' ? '已提交' : receipt?.status === 'rejected' ? '未发送' :
      receipt ? '待查回执' : missing ? '待补充' : '待确认';
    const summary = receipt ? (receipt.kind === 'mail' ? 'Apple Mail' : '飞书') + ' · ' + status :
      missing || draft.to + ' · 核对对象和全文后发送';
    return { id, at: receipt?.at ?? saved?.updated ?? at, title, status, summary, pending: status === '待确认' };
  }).sort((a, b) => b.at - a.at);
}
