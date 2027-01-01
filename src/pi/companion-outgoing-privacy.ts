import type { CompanionOutgoingDraft, LinkedOutgoingRules, OutgoingPrivacy } from './companion-outgoing-contract';

const entryCode = /(?:入场|入馆|取票|验票|票务|二维码|二维码链接|核验|核销|兑换|领取|门票|票券)(?:码|号|编码|密码|口令|二维码)?|(?:qr\s*code|access\s*code|ticket\s*code|pin\s*code)/iu;
const exclusion = /(?:别|不要|不用|不能|不必|请勿|禁止|无需|不许|勿)(?:再)?(?:把|将|提及|透露|分享|转发|带上|发|发送|给|附上|写入|包含|提供)*\s*(?:入场码|入馆码|取票码|验票码|验证码|二维码|核验码|核销码|兑换码|票码|票号)|(?:do not|don't|never)\s+(?:send|include|share)\s+(?:the\s+)?(?:ticket|access|entry|qr)\s*code/iu;
const markedSecret = /(?:入场码|入馆码|取票码|验票码|验证码|二维码|核验码|核销码|兑换码|票码|票号|口令|密码|(?:access|ticket|entry|qr|pin)\s*code)/iu;
const linkOrIdentifier = /(?:\b[a-z][a-z\d+.-]{1,16}:\/\/|\bwww\.|data:image|(?:\d[ \t._-]*){4,}|\p{Cf})/iu;
const codeWord = /\b[A-Z0-9]{4,}\b|\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{4,}\b/u;
const localizedCode = /[零〇一二三四五六七八九壹贰叁肆伍陆柒捌玖幺]{4,}/u;

export function noOutgoingEntryCode(text: string) {
  return exclusion.test(text.normalize('NFKC')) ? true : undefined;
}

// Strip verified clock spellings before looking for standalone codes. A
// label like “14:00 入场” is allowed, while an arbitrary four-digit string,
// link, or an explicit code label needs a fresh draft.
export function outgoingPrivacy(draft: CompanionOutgoingDraft, rules?: LinkedOutgoingRules): OutgoingPrivacy | undefined {
  if (!rules?.noEntryCode) return;
  const text = (draft.kind === 'mail' ? `${draft.subject}\n${draft.body}` : draft.body).normalize('NFKC');
  const compact = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const plain = compact(text);
  const includesPrivate = rules.privateTerms?.some(term => {
    const value = compact(term);
    return value.length > 0 && plain.includes(value);
  });
  const withoutClocks = text.replace(/(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/gu, ' ');
  const contextualCode = text.split(/[\n。！!？?；;]/u)
    .some(line => entryCode.test(line) && /(?:[:：=]\s*[\w-]{3,}|[^\p{L}\p{N}][A-Z0-9-]{5,})/u.test(line.replace(/\d{1,2}:[0-5]\d/gu, ' ')));
  return { noEntryCode: true, blocked: !!includesPrivate || contextualCode || markedSecret.test(text) ||
    linkOrIdentifier.test(withoutClocks) || codeWord.test(withoutClocks) || localizedCode.test(withoutClocks) };
}
