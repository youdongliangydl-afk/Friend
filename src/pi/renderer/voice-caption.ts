// Display-only. Neither TTS, conversation history nor a submission reads this formatter.
const han = '零一二三四五六七八九';
const factors: Record<string, number> = { 千: 1000, 百: 100, 十: 10 };
const formatter = new Intl.NumberFormat('zh-CN');

function explicitCount(text: string) {
  if (/^[1-9]\d{0,8}$/.test(text)) return Number(text);
  if (/^\d{1,3}(?:,\d{3}){1,2}$/.test(text)) return Number(text.replaceAll(',', ''));
  // Refuse colloquial or ambiguous readings such as 一千二 and 一百二.
  if (!/^(?:[一二两三四五六七八九]千)?(?:[一二两三四五六七八九]百|零)?(?:[一二三四五六七八九]?十|零)?[一二三四五六七八九]?$/u.test(text)) return;
  const digits = text.replaceAll('两','二');
  let result = 0, digit = 0;
  for (const char of digits) {
    if (factors[char]) {
      result += (digit || 1) * factors[char];
      digit = 0;
    } else digit = han.indexOf(char);
  }
  result += digit;
  if (!result) return;
  // Convert back to ensure a malformed phrase is never silently "corrected".
  let canonical = '', gap = false;
  for (const [unit, power] of Object.entries({ ...factors, '': 1 })) {
    const n = Math.floor(result / power) % 10;
    if (!n) { gap = !!canonical; continue; }
    if (gap) canonical += '零';
    if (!(power === 10 && n === 1 && !canonical)) canonical += han[n];
    canonical += unit;
    gap = false;
  }
  return canonical === digits ? result : undefined;
}

export function captionPhrases(text: string) {
  const segments = text.split(/(?<=[。！？；!?])(?=\S)/u);
  if (segments.length === 1 && text.length > 12) {
    const clauses = [...text.matchAll(/，/gu)].map(m => m.index + 1)
      .filter(i => i >= 5 && text.length - i >= 5)
      .sort((a,b) => Math.abs(a - text.length / 2) - Math.abs(b - text.length / 2));
    if (clauses.length) return [text.slice(0, clauses[0]), text.slice(clauses[0])];
  }
  return segments;
}

export function captionParts(text: string) {
  const chunks: { text:string; count?:boolean }[] = [];
  // Numeric identifiers, dates, decimal and approximate expressions remain verbatim.
  const quantities = /(?<![第约近超余多几点负零〇一二两三四五六七八九十百千万亿\d.,+-])([一二两三四五六七八九零十百千]{1,10}|\d[\d,]{0,10})[ \t]*(单|件|人|份|次|条|笔|台|家|册|名|场|张|个|套|箱|元|页)(?![位独纯一价词据号\w])/gu;
  let cursor = 0;
  for (const match of text.matchAll(quantities)) {
    const value = explicitCount(match[1]);
    if (!value || (value<10 && !/^\d/u.test(match[1]))) continue;
    if (match.index > cursor) chunks.push({ text:text.slice(cursor,match.index) });
    chunks.push({ text:formatter.format(value) + ' ' + match[2], count:true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) chunks.push({text:text.slice(cursor)});
  return chunks;
}
