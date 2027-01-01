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

export function contractItems(value: unknown, input?: string, voice?: {development?:string[]}): string[] | undefined {
  if (value === undefined) return;
  const guidance = '请逐项引用本人原文中的功能名，每个可独立改向和验收的功能各列一个交付项。';
  if (!input || !Array.isArray(value) || !value.length || value.length > 12)
    throw Error(guidance);
  const seen = new Set<string>();
  const items = value.map((item) => {
    if (typeof item !== 'string' || item !== item.trim() || !label.test(item) ||
        !inRequest(input,item) || seen.has(fold(item)))
      throw Error(guidance + '仅用本轮原话，不补写、重复或包含路径与指令。');
    seen.add(fold(item));
    return item;
  });
  const keys = items.map(formatKey);
  if (voice) {
    // Preserve the exact independently extracted contract. The second
    // model cannot omit, merge, substitute or add a deliverable.
    const expected = voice.development;
    const formats = keys.filter(key=>Object.hasOwn(extensions,key));
    if (!expected || items.length!==expected.length || items.some(item=>!expected.includes(item)) ||
        items.some(item=>mergesExportFormats(item,Object.keys(extensions))) ||
        formats.length!==outputKinds(formats).size) throw Error(guidance);
    return items;
  }
  for (const formats of requestedExportGroups(input)) {
    // The same suffixes (e.g. Word and DOCX) are one acceptance check. Only
    // names in this export request can satisfy it, never incidental file names.
    const expected = outputKinds(formats);
    if (expected.size < 2) continue;
    const declared = keys.filter(key => formats.includes(key));
    if (declared.length !== expected.size || outputKinds(declared).size !== expected.size ||
        items.some(item => mergesExportFormats(item, formats)))
      throw Error(guidance + '多种导出格式不能合并、遗漏或重复。若已有交付，请先核对原分工。');
  }
  return items;
}

export type DeliveryChange = { kind: 'priority' | 'scope' | 'rework'; items: string[] };
export type DeliveryEdit = DeliveryChange & { id: string; version: number; note?: string };

export interface DeliveryPlan {
  required: string[];
  priority: string[];
  excluded: string[];
}

export function planRevision(original: string[], current: string[], change: DeliveryChange): DeliveryPlan {
  const required = change.kind === 'scope'
    ? change.items.length === original.length ? original : change.items
    : current;
  const allowed = change.kind === 'scope' ? original : current;
  if (!required.length || !change.items.length || change.items.length > allowed.length ||
      new Set(change.items).size !== change.items.length ||
      Array.from(change.items).some((item) => !original.includes(item) || !allowed.includes(item)))
    throw Error('范围不属于本次交付。');
  return {
    required: [...required],
    priority: change.kind === 'priority' ? [...change.items] : [],
    excluded: original.filter((item) => !required.includes(item)),
  };
}

// A Work selection is an explicit instruction. Never parse a displayed label back
// into an item list, or accept an edit for a different delivery or revision.
export function deliveryEditText(plan: DeliveryPlan & { id: string; version: number }, edit: DeliveryEdit): string {
  if (!edit || edit.id !== plan.id || edit.version !== plan.version ||
      !['priority','scope','rework'].includes(edit.kind) || !Array.isArray(edit.items) ||
      (edit.note !== undefined && (edit.kind !== 'rework' || typeof edit.note !== 'string' ||
        edit.note !== edit.note.trim() || !edit.note || edit.note.length > 240 || /[\p{Cc}\p{Cf}]/u.test(edit.note))))
    throw Error('本版交付或操作已变化，请重新选择。');
  const original = [...plan.required, ...plan.excluded];
  planRevision(original, plan.required, edit);
  const same = (names: string[]) => names.length === edit.items.length && names.every(name => edit.items.includes(name));
  if ((edit.kind === 'scope' && same(plan.required)) ||
      (edit.kind === 'priority' && (same(plan.required) || same(plan.priority))))
    throw Error('请选择需要调整的交付项。');
  const items = edit.items.map(name => '「' + name + '」').join('、');
  const text = '调整第 ' + plan.version + ' 版交付。' + (edit.kind === 'scope'
    ? '本次交付和验收' + items + '，保留已有工作。'
    : edit.kind === 'priority' ? '优先交付' + items + '，验收范围不变。'
    : '仅返工' + items + '，保留其余成果并整体验收。' + (edit.note ?? ''));
  return text;
}

// Resolve *all* of an expression against the known deliverables. A partial match, including
// a trailing instruction, is never a reason to act on a second session.
function itemList(raw: string, original: string[]): string[] | undefined {
  const keys = original.flatMap((name) => {
    const key = fold(name);
    // A natural reference to “PDF” also identifies “PDF 导出” when unambiguous.
    const alias = formatKey(name);
    return key !== alias && Object.hasOwn(extensions,alias) && original.filter((other) => formatKey(other) === alias).length === 1
      ? [{ name, key }, { name, key:alias }] : [{ name, key }];
  }).sort((a, b) => b.key.length - a.key.length);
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

// A scope instruction often includes compatibility and regression constraints.
// Only consume the whole sentence if every clause is tied to a known format,
// preserves an existing format or asks for tests. Never infer permission to
// remove files, operate on another directory, or add a new delivery.
function compatibleClause(clause: string, kept: string[], original: string[], active: string[]) {
  const drop = clause.match(/^(.+?)(?:(?:这版|本版|这次|本次)?(?:先不做|暂不做|不做了)|移出(?:本次|本版|这次|这版)交付)$/u);
  if (drop) return itemList(drop[1],active)?.every((name) => !kept.includes(name)) === true;
  const preserve = clause.match(/^保留(?:原来|原有|已有|现有)的?([a-z0-9]+)(?:导出|功能)?$/u);
  if (preserve) return Object.hasOwn(extensions,preserve[1]) &&
    !original.some((item) => !kept.includes(item) && formatKey(item) === preserve[1]);
  const test = /^(?:并|再|然后)?(?:跑|运行|执行|重跑)(?:一下|一遍|一轮|完)?(?:原有|完整|全部)?(?:回归测试|回归|测试)$/u;
  if (test.test(clause)) return true;
  const output = clause.match(/^(?:按(?:项目说明|说明|要求))?(?:生成|输出)([\p{L}\p{N}_-]{1,80}\.[a-z0-9]{1,10})(.*)$/u);
  return !!output && (!output[2] || test.test(output[2])) &&
    kept.some((item) => Object.hasOwn(extensions,formatKey(item)) && matchesRequestedFormat(item,output[1]));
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
    // The remainder must be fully accounted for. Only accept a narrowing here.
    const parts = source.split(',');
    if (parts.length < 2) return;
    const first = keepClause(parts[0]);
    const kept = first && itemList(first[1],original);
    return kept && kept.every((item)=>active.includes(item)) &&
      parts.slice(1).every((part)=>compatibleClause(part,kept,original,active)) ? changed(kept) : undefined;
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
const formatKey = (name:string) => fold(name).replace(/(?:格式|导出|文件|报表|文档|版本)+$/u,'');

/** Recognize ordinary document work so the caller can reject development-only arguments. */
export function documentAssignment(input: string, proposed: unknown): boolean {
  if (!input || input.length > 12000 || !Array.isArray(proposed) || !proposed.length || proposed.length > 12 ||
      /(?:功能|程序|开发|新增.{0,12}导出|导出(?:器|模块)|修复|代码|实现|接入|重构|独立(?:核验|复验|复核|测试)|自动化|单元测试|回归|测试(?:用例|方案|脚本)|\b(?:implement|code|developer|independent|tests?)\b)/iu.test(input) ||
      requestedExportGroups(input).length ||
      !/(?:写|制作|做[一个份]|整理|对账|归档|起草|保存|撰写|生成|放一份|发我一份|汇总|列出|输出|做成)/u.test(input)) return false;
  // Requiring both an authored document request and file-like labels keeps
  // an ungrounded model suggestion from silently becoming an ordinary task.
  return proposed.every((value) => typeof value === 'string' && value.trim() === value &&
    label.test(value) && inRequest(input,value) &&
    /(?:^|\.)(?:csv|tsv|md|markdown|txt|json|jsonl|docx|xlsx|pdf|pptx|word|excel)$|(?:报告|周报|月报|文档|清单|对账单|纪要|公告|名单|说明书)$/iu.test(value));
}

const exportSeparator = /(?:和|与|及|、|以及|&)/u;
const exportRequest = /(?:新增|增加|添加|实现|开发|接入|支持|加上|加|做)\s*([a-z0-9]+(?:\s*(?:和|与|及|、|以及|&)\s*[a-z0-9]+)*)\s*(?:格式的?|的)?导出/giu;

function requestedExportGroups(input: string): string[][] {
  const groups: string[][] = [];
  // Keep separate requests separate. A compatibility clause is not a new target.
  const prose = input.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, ' ');
  for (const clause of prose.split(/[,。;!\n]/u)) {
    if (inquiryOnly(clause)) continue;
    for (const targets of clause.matchAll(exportRequest)) {
      const lead = clause.slice(0,targets.index).trimEnd();
      if (/(?:不|别|不要|不用|无需|不再|保留|保持|兼容|维持|已经|已|仍然|仍)$/u.test(lead) ||
          (targets[0].startsWith('支持') && /(?:旧版|原来|原有|已有|现有|之前|继续)$/u.test(lead))) continue;
      const formats = targets[1].split(exportSeparator).map(fold);
      if (formats.length <= 12 && new Set(formats).size === formats.length &&
          formats.every(name => Object.hasOwn(extensions,name))) groups.push(formats);
    }
  }
  return groups;
}

const outputKinds = (formats: string[]) => new Set(formats.map(name => extensions[name].join('|')));

// A separately named guide may mention both formats. Reject only a joined
// target list, including a duplicate list next to correctly split labels.
function mergesExportFormats(item: string, formats: string[]): boolean {
  const parts = fold(item).replace(/(?:格式的?|的)?(?:导出(?:功能)?)?$/u,'').split(exportSeparator);
  return parts.length > 1 && formats.includes(parts.at(-1)!) &&
    formats.some(name => inRequest(parts.at(-2)!,name));
}

export function matchesRequestedFormat(name: string, path: string) {
  const key = formatKey(name);
  const allowed = Object.hasOwn(extensions,key) ? extensions[key] : undefined;
  return !allowed || allowed.some((suffix) => path.toLowerCase().endsWith(suffix));
}

/** Implementations and regression fixtures can accompany a requested format.
 * They must never satisfy that format by themselves or revive an excluded one. */
export function deliverySupportFile(path:string, excluded:string[], request:string) {
  if (excluded.some((item) => Object.hasOwn(extensions,formatKey(item)) && matchesRequestedFormat(item,path)))
    return false;
  if (/\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|swift|m|mm|py|rb|java|kt|cs|rs|go|c|cc|cpp|h|hpp|php|sql|sh|dart|scala|lua|r)$/iu.test(path) ||
      /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig\.json|Cargo\.toml|pyproject\.toml|go\.mod|pom\.xml|Makefile)$/u.test(path)) return true;
  // A file produced to demonstrate backward compatibility (for example an
  // existing CSV export) is evidence, not an additional requested deliverable.
  return Object.keys(extensions).some((format) => matchesRequestedFormat(format,path) &&
    new RegExp('(?:保留|兼容|维持|保持)(?:(?:既有|原有|原来|现有|之前)的?)?'+format+'(?![a-z0-9])','u').test(fold(request)));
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

/** Only a complete return instruction naming known items can select a subset.
 * A free-form fix description is never used to infer which files to protect. */
export function namedReturn(text: string, original: string[]): DeliveryChange | undefined {
  if (!explicitRework(text)) return;
  const request = fold(text).replace(/[。.!]+$/u, '').match(/^(?:请)?返工(.+)$/u);
  const items = request && itemList(request[1],original);
  return items ? {kind:'rework',items} : undefined;
}
