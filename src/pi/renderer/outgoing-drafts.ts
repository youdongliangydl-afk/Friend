import type { CompanionView, ScheduleConflict } from '../companion-contract';
import { outgoingEmail, type CompanionOutgoingDraft } from '../companion-outgoing-contract';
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
  return cards;
}

export function outgoingItems(messages?: Message[], view?: CompanionView): OutgoingItem[] {
  return [...outgoingCards(messages, view).values()].map(({ id, at, draft, receipt, saved }) => {
    const title = (draft.kind === 'mail' && draft.subject) || (draft.kind === 'lark' ? '飞书消息' : '邮件草稿');
    const missing = !draft.to.trim() ? draft.kind === 'lark' ? '还需选择收件会话' : '还需填写收件人邮箱'
      : draft.kind === 'mail' && !outgoingEmail(draft.to.trim()) ? '请检查收件人邮箱'
      : draft.kind === 'mail' && !draft.subject.trim() ? '还需填写主题'
      : draft.kind === 'lark' && !view?.outgoing?.larkChats.includes(draft.to) ? '请重新选择收件会话' : '';
    const status = receipt?.stopped ? '已停止跟进' : receipt?.status === 'accepted' ? '已接收' :
      receipt?.status === 'sending' ? '已提交' : receipt?.status === 'rejected' ? '未发送' :
      receipt ? '待查回执' : saved?.needsUpdate ? '待修改' : missing ? '待补充' : '待确认';
    const summary = receipt ? (receipt.kind === 'mail' ? 'Apple Mail' : '飞书') + ' · ' +
        (receipt.stopped ? '结果待核实，不会重发' : status) :
      saved?.needsUpdate ? '要求已变，旧确认已失效' :
      missing || draft.to + (view?.outgoing?.available.includes(draft.kind)
        ? ' · 核对对象和全文后发送' : ' · 发送前需连接并核对全文');
    return { id, at: receipt?.at ?? saved?.updated ?? at, title, status, summary, pending: status === '待确认' };
  }).sort((a, b) => b.at - a.at);
}
