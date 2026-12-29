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
