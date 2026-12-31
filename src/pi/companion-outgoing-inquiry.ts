import { outgoingEmail, type CompanionOutgoingDraft, type OutgoingInquiry } from './companion-outgoing-contract';
import { draftText } from './companion-outgoing-drafts';
import { outgoingLarkChats, type OutgoingGrant } from './companion-outgoing-transport';

export const inquiryChanged = '跟进已变化或结束，原确认已失效。请核对最新回复。';
export const inquiryUnavailable = '当前没有可核实的单人发送渠道，已保留草稿。';

export function checkInquiry(item: OutgoingInquiry | undefined, revision: string, now: number): asserts item is OutgoingInquiry {
  if (!item || !revision || typeof revision !== 'string' || item.revision !== revision || item.canAsk !== true ||
      !Number.isSafeInteger(item.expires) || item.expires <= now) throw Error(inquiryChanged);
}

// A participant's label, a pasted address and a group chat are never recipients.
// The connector has to prove a direct conversation or an exact sender address.
export function inquiryDraft(item: OutgoingInquiry, body: string): CompanionOutgoingDraft {
  const text = draftText(body).trim();
  const target = item.target;
  return target?.kind === 'lark'
    ? { kind: 'lark', to: target.direct === true ? target.to : '', body: text }
    : { kind: 'mail', to: outgoingEmail(target?.to) ?? '', subject: '核对活动时间', body: text };
}

function compact(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function withoutTime(value: string) {
  return compact(value.normalize('NFKC')
    .replace(/\d{4}-\d{2}-\d{2}/gu, ' ')
    .replace(/\d{1,2}:\d{2}(?:\s*(?:至|到|to|[-~–—])\s*\d{1,2}:\d{2})?/giu, ' '));
}

// An agreed time can occur in every reply. Check identities and quoted prose
// separately, so that reusing the proposed interval alone remains possible.
function quotesPrivateText(prose: string, quote: string) {
  for (const part of quote.normalize('NFKC').split(/[\r\n，,。；;！？!?]/u)) {
    const fragment = withoutTime(part);
    if (fragment.length < 4) continue;
    const length = Math.min(fragment.length, 8);
    for (let i = 0; i + length <= fragment.length; i++)
      if (prose.includes(fragment.slice(i, i + length))) return true;
  }
  return false;
}

export function checkInquiryRecipient(item: OutgoingInquiry, grant: OutgoingGrant | undefined, draft: CompanionOutgoingDraft) {
  const target = item.target;
  if (!target || !grant || target.kind !== draft.kind || !draft.to || target.binding !== grant.binding ||
      target.revision !== grant.revision || (draft.kind === 'mail' ? outgoingEmail(target.to) !== draft.to :
        target.direct !== true || target.to !== draft.to || !outgoingLarkChats(grant.scope).includes(draft.to)))
    throw Error(inquiryUnavailable);
  const text = compact(draft.body);
  const prose = withoutTime(draft.body);
  if (!Array.isArray(item.privateTerms) || !Array.isArray(item.privateQuotes) ||
      item.privateTerms.some(value => { const term = compact(value); return !!term && text.includes(term); }) ||
      item.privateQuotes.some(value => quotesPrivateText(prose, value)) ||
      /(?:@|https?:\/\/|(?:ou|oc|om)_[A-Za-z0-9_-]{4,})/iu.test(draft.body.normalize('NFKC')))
    throw Error('询问中含有他人的信息，请只保留要核对的时间。');
}
