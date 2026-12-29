/** A literal, unique match can identify a sentence. Keep only its ending
 * offset in the public receipt. A paraphrase stays in the overall evidence. */
export function conclusionEnd(conclusion: string, value?: string) {
  const term = value?.trim().replace(/[。！？]+$/u, '');
  if (!term || term.length < 2 || !/[\p{L}\p{N}]/u.test(term) || /[。！？\n]/u.test(term)) return;
  const at = conclusion.indexOf(term);
  if (at < 0 || conclusion.indexOf(term, at + 1) !== -1) return;
  const left = conclusion.slice(0, at);
  const right = conclusion.slice(at + term.length);
  if ((/^\d/u.test(term) && /(?:[\d+−\-]|\d[.,])$/u.test(left)) ||
      (/\d$/u.test(term) && /^(?:[\d%％]|[.,]\d)/u.test(right))) return;
  const stop = /[。！？!?]+[”’」』]?|\.(?=\s|$)|\r?\n/u.exec(right);
  return stop ? at + term.length + stop.index + stop[0].length : conclusion.length;
}

export function sourceParagraph(text: string, lines: number[]) {
  const all = text.split(/\r\n?|\n/u);
  if (!lines.length || !lines.every(n => all[n - 1]?.trim())) return;
  let paragraph = 0;
  for (let i = 0; i < lines[0]; i++)
    if (all[i].trim() && !all[i-1]?.trim()) paragraph++;
  return paragraph;
}
