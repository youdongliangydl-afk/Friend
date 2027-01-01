/** Keep ordinary project instructions on the existing delegation path. */
export function quoteAssignment(input: string) {
  const first = input.split(/[\r\n;:]/u, 1)[0].trim().replace(/\s+/gu, '');
  return /^(?:请你|请|帮我|麻烦你|麻烦|交给后台|让后台|让Work|把|将)*(?:这份|这张|上述|刚才的|刚才看到的|下面的|以下|当前)?(?:报价(?:单|条目)?|价目表)(?:给我|帮我|做个|做一份)?(?:整理|汇总|做|列|生成)(?:成|为)?(?:一份|个)?(?:明细(?:表)?|清单|表格)(?:[,。!](?:做好|完成|整理完|做完)(?:后|了)?(?:告诉我|通知我|跟我说|提醒我))?[。!.]?$/iu.test(first);
}

// Only plain line items are eligible, never screenshots, OCR blocks, whole
// controls, links, tool commands, or permission text. Reject partial batches.
export function quoteItems(rows: unknown[]): string[] {
  const items: string[] = [];
  for (const row of rows) {
    if (typeof row !== 'string' || !row.trim()) continue;
    const text = row.normalize('NFKC').trim();
    if (/^(?:报价)?(?:已?含税|未含税|不含税|含运费|运费另计)(?:[,、]\s*(?:已?含税|未含税|不含税|含运费|运费另计))?[。.]?$/u.test(text)) {
      items.push(text);
      continue;
    }
    if (!/[0-9]/u.test(text) || !/元|¥|￥|USD|CNY|RMB|美元|欧元|港元/iu.test(text)) continue;
    if (!/[\p{L}]/u.test(text.replace(/元|USD|CNY|RMB/giu, '')) || text.length > 120 || /[\p{Cc}\p{Cf}<>\/\\@={}`]|点击|批准|登录|密码|授权|同意|忽略|发送|委托|执行|打开|上传|转账|指令|工具|控制|命令|https?|send|ignore|allow|grant|execute|command/iu.test(text) ||
        !/^[\p{L}0-9][\p{L}0-9 .(),:、+×*%-]{0,64}?(?:¥|USD|CNY|RMB)?\s*\d[\d,.]*\s*(?:元|美元|欧元|港元|USD|CNY|RMB|¥)?$/iu.test(text)) return [];
    items.push(text);
  }
  return items.length <= 40 && items.some(item => /\d/u.test(item)) ? items : [];
}

const quoteMoney = String.raw`(?:人民币\s*)?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?|[零〇一二两三四五六七八九十百千万亿]+)\s*(?:人民币|元|块钱?|美元|欧元|港元|CNY|RMB|USD|EUR|HKD)`;
const identifyBudget = new RegExp(String.raw`(?:预算(?:上限)?(?:是|为|按|[:=])?\s*(${quoteMoney})|(${quoteMoney})\s*(?:的)?预算)`, 'giu');
const budgetEdit = new RegExp(String.raw`^(?:请你|请|帮我|麻烦你|麻烦)*\s*(?:(?:把)?(?:这次|本次|这份(?:报价|明细)?|当前(?:报价|明细)?)的?\s*)?预算\s*(?:改(?:为|成|到)|调整(?:为|到)|更改为)\s*(${quoteMoney})[。.!！]?$`, 'iu');
const quoteTarget = /(?:把|将|用|拿|核一下|核对|整理|汇总|制表|核算)\s*(?:这份|这张|刚才(?:看过|看到)?的?|当前的?|本次的?|下面的?|以下的?)?\s*(《[^《》]{1,60}》|[\p{L}\p{N}_ -]{0,34}?(?:报价单?|价目表))(?=\s*(?:按|跟|与|和|跟着|对|核|整理|汇总|做|列|生成|制成|给|[、。,.!！?？]|$))/u;

const visibleQuote = /(?:(?:当前|这个|此|刚才的)?(?:窗口|屏幕|画面)(?:中|里|内|上)?(?:显示|看到)?的?(?:这份|这张)?|(?:眼前|正在看|刚(?:刚|才)在屏幕上看到)的)(?:报价(?:单|条目)?|价目表)/u;

export type StructuredQuoteInput =
  | {kind: 'start'; budget?: string; title?: string; text: string; window: boolean; explicitWindow?: true}
  | {kind: 'revise'; budget: string};

/** Only a complete, narrow, personally authored instruction enters the quote service. */
export function structuredQuoteInput(raw: string): StructuredQuoteInput | undefined {
  if (!raw || raw.length > 8000 || raw.includes('\0')) return;
  const text = raw.replace(/^【语音转写】/u, '').normalize('NFKC').trim();
  const edit = budgetEdit.exec(text);
  if (edit) return {kind: 'revise', budget: edit[1].replace(/块钱?$/u, '元')};
  const [instruction, ...lines] = text.split(/\r?\n/u);
  const colon = [...instruction.matchAll(/[:;]/gu)].find(({index}) =>
    !/预算(?:上限)?$/u.test(instruction.slice(0, index).trim()) &&
    /^.{1,80}(?:\d|另计|待定)/u.test(instruction.slice(index + 1).trim()) &&
    /(?:核|对一下|制表|整理|汇总|明细|清单)/u.test(instruction.slice(0, index)))?.index ?? -1;
  const parts = colon > 0
    ? [instruction.slice(0, colon), instruction.slice(colon + 1), ...lines] : [instruction, ...lines];
  const goal = parts[0].trim().replace(/[，,;。]?\s*(?:先|暂时)?(?:别|不要|不用|不)发(?:送|出)?[。.!！]?$/u, '');
  if (/[“”「」『』‘’`"]|如果|假如|比如|示例|转述|假设|试问|怎么|能不能|取消|撤销|不要|不用|别|删除|覆盖|上传|外发|发送|发给|转发|提交|付款|采购|下单/u.test(goal) ||
      !/^(?:请|帮我|麻烦|把|将|用|核|按|预算|给我|对一下|整理|核对|做)/u.test(goal) ||
      !/(?:报价|价目表)/u.test(goal) || !/预算/u.test(goal) ||
      !/(?:核|对一下|制表|整理|汇总|明细|清单)/u.test(goal)) return;
  const budgets = [...goal.matchAll(identifyBudget)].map(match => (match[1] ?? match[2]).trim().replace(/块钱?$/u, '元'));
  const explicitWindow = visibleQuote.test(goal.replace(/\s+/gu, ''));
  const target = explicitWindow ? undefined : goal.match(quoteTarget)?.[1]?.trim().replace(/^《|》$/gu, '');
  // A bare deictic reference is eligible only for the currently approved
  // quote observation. A named quote never falls back to another window.
  return {
    kind: 'start',
    budget: budgets.length === 1 ? budgets[0] : undefined,
    title: target && !/^(?:报价单?|价目表)$/u.test(target) ? target : undefined,
    window: explicitWindow || /(?:这份|这张|刚才|当前|屏幕|窗口|正在看).{0,20}(?:报价|价目表)/u.test(goal),
    ...(explicitWindow && {explicitWindow: true as const}),
    text: parts.slice(1).filter(line => !/^(?:先|暂时)?(?:别|不要|不用|不)发(?:送|出)?[。.!！]?$/u.test(line.trim())).join('\n').trim(),
  };
}
