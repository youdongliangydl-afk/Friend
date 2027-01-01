import type { CompanionView, ScheduleConflict } from '../companion-contract';
import { directOutgoingAnchor, linkedOutgoingAnchor, outgoingEmail, type CompanionOutgoingDraft, type CompanionOutgoingReceipt } from '../companion-outgoing-contract';
import { dialogueDrafts, type OutgoingCardData } from '../companion-outgoing-cards';
import type { Message } from '../shared';

export { draftFromReply, type OutgoingCardData } from '../companion-outgoing-cards';

export type OutgoingItem = {
  id: string; title: string; status: string; summary: string; pending: boolean; at: number;
};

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
  if (!view?.outgoing) return new Map<string, OutgoingCardData>();
  const { cards, add } = dialogueDrafts(messages ?? [], view.outgoing);
  for (const alert of view.alerts ?? []) {
    if (alert.conflict?.decision === 'draft')
      add('companion-alert-' + alert.id, alert.at, coordinationDraft(alert.conflict));
  }
  for (const saved of view.outgoing.drafts ?? []) {
    if (!cards.has(saved.anchor) && linkedOutgoingAnchor(saved.anchor))
      add(saved.anchor, saved.updated, saved.draft);
  }
  for (const { id, card } of directOutgoingCards(view)) cards.set(id, card);
  return cards;
}

export function directOutgoingCards(view?: CompanionView) {
  return (view?.outgoing?.receipts ?? []).flatMap(receipt => {
    const record = receipt.submission;
    if (!record?.anchor || !directOutgoingAnchor(record.anchor)) return [];
    const { draft } = record;
    const id = record.anchor;
    const title = draft.kind === 'mail' ? draft.subject : '飞书消息';
    const card: OutgoingCardData = { id, at: receipt.at, draft, receipt };
    return [{ id, at: receipt.at, title, card }];
  });
}

export function receiptPending(item: CompanionOutgoingReceipt) {
  return item.status === 'queued' || item.status === 'unknown';
}

export function outgoingRecipient(draft: CompanionOutgoingDraft, name?: string) {
  return draft.kind === 'mail' ? draft.to : name || (draft.to ? '飞书会话' : '');
}

export function outgoingVersion(version?: number) {
  return version === undefined ? '' : `第 ${version} 版`;
}

export function outgoingItems(messages?: Message[], view?: CompanionView): OutgoingItem[] {
  return [...outgoingCards(messages, view).values()].map(({ id, at, draft, receipt, saved }) => {
    const title = (draft.kind === 'mail' && draft.subject) || (draft.kind === 'lark' ? '飞书消息' : '邮件草稿');
    const missing = !draft.to.trim() ? draft.kind === 'lark' ? '还需选择收件会话' : '还需填写收件人邮箱'
      : draft.kind === 'mail' && !outgoingEmail(draft.to.trim()) ? '请检查收件人邮箱'
      : draft.kind === 'mail' && !draft.subject.trim() ? '还需填写主题'
      : draft.kind === 'lark' && (!view?.outgoing?.larkChats.includes(draft.to) ||
        saved?.requiresVerifiedRecipient && !saved.recipient) ? '请重新选择收件会话' : '';
    const status = receipt?.stopped ? '已停止跟进' : receipt?.status === 'accepted' ? '已接收' :
      receipt?.status === 'sending' ? '正在提交' : receipt?.status === 'rejected' ? '未发送' :
      receipt ? '待查回执' : saved?.needsUpdate || saved?.privacy?.blocked ? '待修改' : missing ? '待补充' : '待确认';
    const target = outgoingRecipient(draft, receipt?.submission?.recipient || saved?.recipient?.label);
    const version = outgoingVersion(receipt?.submission?.version ?? saved?.displayVersion);
    const summary = receipt ? [target, version, status].filter(Boolean).join(' · ') :
      saved?.privacy?.blocked ? '入场码待核对' : saved?.needsUpdate ? '旧确认已失效' : missing ||
      [target, version, view?.outgoing?.available.includes(draft.kind) ? '' : '需连接'].filter(Boolean).join(' · ');
    return { id, at: receipt?.at ?? saved?.updated ?? at, title, status, summary, pending: status === '待确认' };
  }).sort((a, b) => b.at - a.at);
}
