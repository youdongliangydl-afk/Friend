/** A label must be a literal part of the current user's request. It carries no execution rights. */
const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const label = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_+. -]{0,47}$/u;

function inRequest(input: string, name: string) {
  // Avoid turning "DOCX" into a distinct "DOC" contract. CJK prose commonly
  // touches the name directly, so only demand boundaries for Latin tokens.
  const source = input.normalize('NFKC').toLowerCase();
  const key = name.normalize('NFKC').toLowerCase();
  const literal = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g,'\\s+');
  return new RegExp((/^[a-z0-9_]/.test(key) ? '(?<![a-z0-9_])' : '') + literal +
    (/[a-z0-9_]$/.test(key) ? '(?![a-z0-9_])' : ''), 'u').test(source);
}

export function contractItems(value: unknown, input?: string): string[] | undefined {
  if (value === undefined) return;
  if (!input || !Array.isArray(value) || !value.length || value.length > 12)
    throw Error('请列出本次委托原文中的交付项。');
  const seen = new Set<string>();
  return value.map((item) => {
    if (typeof item !== 'string' || item !== item.trim() || !label.test(item) ||
        !inRequest(input,item) || seen.has(fold(item)))
      throw Error('交付项必须来自本轮原文，名称不重复，不含路径或指令。');
    seen.add(fold(item));
    return item;
  });
}

export type DeliveryChange = { kind: 'priority' | 'scope' | 'rework'; items: string[] };
export interface DeliveryPlan {
  required: string[];
  priority: string[];
  excluded: string[];
}

export function planRevision(original: string[], current: string[], change: DeliveryChange): DeliveryPlan {
  const required = change.kind === 'scope' ? change.items : current;
  if (!required.length || change.items.some((item) => !original.includes(item)))
    throw Error('范围不属于本次交付。');
  return {
    required: [...required],
    priority: change.kind === 'priority' ? [...change.items] : [],
    excluded: original.filter((item) => !required.includes(item)),
  };
}

// Resolve *all* of an expression against the known deliverables. A partial match, including
// a trailing instruction, is never a reason to act on a second session.
function itemList(raw: string, original: string[]): string[] | undefined {
  const keys = original.map((name) => ({ name, key: fold(name) })).sort((a, b) => b.key.length - a.key.length);
  const found: string[] = [];
  let rest = raw;
  while (rest) {
    const item = keys.find(({ key }) => rest.startsWith(key));
    if (!item || found.includes(item.name)) return;
    found.push(item.name);
    rest = rest.slice(item.key.length);
    if (!rest || /^(?:导出|格式|版本|功能|的导出|的导出功能|导出功能)$/.test(rest)) break;
    const separated = rest.replace(/^(?:和|与|及|、|,|以及|还有|and|&)/, '');
    if (!separated || rest === separated) return;
    rest = separated;
  }
  return found.length ? found : undefined;
}

/**
 * This intentionally recognizes a bounded language of complete, unambiguous instructions.
 * The caller supplies a *consumed personal message*, never a model transcript, quote or file.
 * Normal discussion and local edits remain in the Work thread. Unclear risky changes can
 * be proposed through the decision panel, but never silently widen the manifest.
 */
export function classifyDeliveryChange(
  text: string,
  original: string[],
  active: string[],
): DeliveryChange | undefined {
  if (!original.length || text.length > 250 || /[\n\r\p{Cf}]/u.test(text)) return;
  const source = fold(text).replace(/[。.!]+$/u, '').replace(/^(?:麻烦|请|please)/, '')
    .replace(/^(?:这版|这次|本次|本版|这个版本|当前版本|本轮|这轮|这一次|本次交付|这一版),?/, '');
  const changed = (items: string[] | undefined): DeliveryChange | undefined =>
    items?.length && (items.length !== active.length || items.some((item) => !active.includes(item)))
      ? { kind: 'scope', items } : undefined;
  if (/^(?:恢复|重新做|都做)(?:全部|所有|原有|原来(?:的)?|最初(?:的)?)(?:范围|交付项|格式|功能|导出)?$/.test(source) ||
      (original.length === 2 && /^(?:恢复两种|两种都做|两种都恢复|恢复两项|两个都做|两者都要)(?:格式|导出)?$/.test(source)))
    return changed([...original]);
  const keepClause = (phrase: string) =>
    phrase.match(/^(?:(?:把范围改成|改为|改成|范围改为)?(?:只|仅)(?:要|做|交付|交|保留|提供|支持|实现)|恢复|only(?:deliver|keep|support))(.+?)(?:thisrelease)?$/) ??
    phrase.match(/^(.+?)(?:都做|都要|都恢复|全部恢复)$/);
  const keep = keepClause(source);
  if (keep) {
    const names = itemList(keep[1], original);
    if (names) return changed(names);
    // A second clause can confirm the removal, but not add new instructions.
    const parts = source.split(',');
    if (parts.length !== 2) return;
    const first = keepClause(parts[0]);
    const kept = first && itemList(first[1],original);
    const clause = parts[1].match(/^(.+?)(?:这版|本版|这次|本次)?(?:先不做|暂不做|不做了)$/);
    const omit = clause && itemList(clause[1],active);
    return kept && omit && omit.every((item)=>!kept.includes(item)) ? changed(kept) : undefined;
  }
  const remove = source.match(/^(?:取消|暂不做|移除|去掉|不再做|不做|先不做|cancel|drop)(.+)$/) ??
    source.match(/^(.+?)(?:先不做|暂不做|不做了|取消了?)$/);
  if (remove) {
    const items = itemList(remove[1], active);
    return items && changed(active.filter((name) => !items.includes(name)));
  }
  const [first, keepRest, ...extra] = source.split(',');
  if (extra.length) return;
  const priority = first.match(/^(?:先把|优先把)(.+?)(?:做出来|完成|交付|做好)$/) ??
    first.match(/^(?:先|优先)(?:交付|完成|做|交|提供|实现|支持)(.+)$/) ??
    first.match(/^(.+?)(?:优先交付|优先完成|优先|先做|先交|first)$/);
  const items = priority && itemList(priority[1], active);
  if (items && keepRest !== undefined) {
    const retained = keepRest.match(/^(.+?)(?:(?:依旧|仍然|仍|继续)?保留|(?:后续|之后|接着)?继续做)$/) ??
      keepRest.match(/^(?:同时)?保留(.+)$/);
    const rest = retained && itemList(retained[1], active);
    if (!rest || rest.some((item)=>items.includes(item))) return;
  }
  return items && items.length < active.length ? { kind: 'priority', items } : undefined;
}

/** Exact format labels name separate, inspectable artifacts. A draft or shared source
 * file can be staged but cannot satisfy several unrelated output formats by assertion. */
const extensions: Record<string, string[]> = {
  pdf: ['.pdf'], excel: ['.xlsx'], xlsx: ['.xlsx'], csv: ['.csv'], word: ['.docx'], docx:['.docx'],
  pptx:['.pptx'], powerpoint:['.pptx'], json:['.json'], png:['.png'], markdown:['.md','.markdown'],
};
export function matchesRequestedFormat(name: string, path: string) {
  const key = fold(name).replace(/(?:格式|导出|文件|报表|文档|版本)+$/u,'');
  const allowed = Object.hasOwn(extensions,key) ? extensions[key] : undefined;
  return !allowed || allowed.some((suffix) => path.toLowerCase().endsWith(suffix));
}

/** An explicit future instruction or an inquiry does not create a new delivery run. */
export function inquiryOnly(text: string) {
  const input = text.trim();
  return !!input && (/[?？]$/.test(input) ||
    /(?:怎么(?:没|会|又|还|突然)|为什么|是不是|改了哪里|改了哪些|还有多久|修好没|完了没有|做完没有)/u.test(input) ||
    /^(?:下一轮|下轮|下一版|下版|下次|以后再|下个版本|若|假如|如果|引用|他说|例如|上次|旧要求|[“「>]|what\b|when\b|how\b|why\b|if\b)/iu.test(input) ||
    /(?:吗|呢|到哪了|到哪里了|进展如何|怎么回事|什么进度|如何了|做完没|是什么|多少了)[。！!]*$/.test(input) ||
    /^(?:现在|请问|帮我看看|看看|查一下|查询|告诉我)?(?:当前|最新|项目的|任务的)?(?:进度|情况|状态|进展)(?:怎样|如何|怎么样)?[。！!]*$/.test(input));
}

/** The model may suggest task_continue on a mere mention of a past fix. Require
 * a request in the user's actual turn before a completed pair resumes writing. */
export function explicitRework(text: string): boolean {
  const input = text.normalize('NFKC').trim();
  if (!input || input.length > 600 || inquiryOnly(input) ||
      /[\n\r\p{Cf}?“「">]|(?:多少|怎么|能否|是否|要不要|别再|不需要|不要|先不|不用|如果|假如|下轮|下次|下一版|引述|引用|他说|已经|无需|不必|别改|别修)/u.test(input))
    return false;
  if (/^(?:please\s+)?(?:fix|repair|revise|redo)\b(?!ed)/i.test(input)) return true;
  const clause = input.split(/[,。!]/u).filter(Boolean).at(-1)?.trim() ?? '';
  const request = clause.replace(/^(?:麻烦|请|劳烦)?(?:你)?(?:帮我)?(?:现在)?(?:再)?/u, '');
  return /^(?:修复|修改|修正|修补|修好|修一下|调整|纠正|更正|补齐|重新做|返工|重做)(?!记录|历史|过程|方案|说明|进度|情况|完|了|过|的)/u.test(request) ||
    /^把[^,。!?]{1,80}(?:改成|改为|调成|换成|修好|修复|补齐|调整|重新做|重做)/u.test(request);
}
