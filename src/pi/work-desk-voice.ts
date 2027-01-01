import type {StructuredQuoteInput} from './desktop-dialogue-work';

// Only data crosses this boundary. Source grants, card tokens, request IDs,
// project paths and the current test/quote are all resolved by the host.
function fields(args: Record<string, unknown>, ...keys: string[]) {
  return Object.hasOwn(args, 'op') && Object.keys(args).every(key => key === 'op' || keys.includes(key));
}
function line(value: unknown, limit: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= limit &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

export function voiceLookup(args: Record<string, unknown> | undefined, now: number) {
  if (!args || Array.isArray(args) || (args.subject !== undefined && !line(args.subject, 100))) return;
  const subject = args.subject?.trim() ?? '';
  if (args.op === 'lookup' && fields(args, 'subject')) return {subject};
  const {hour, minute} = args;
  if (args.op !== 'watchTest' || !fields(args, 'subject', 'hour', 'minute') ||
      typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23 ||
      typeof minute !== 'number' || !Number.isInteger(minute) || minute < 0 || minute > 59) return;
  const date = new Date(now);
  const until = date.setHours(hour, minute, 0, 0);
  if (!Number.isFinite(until) || date.getHours() !== hour || date.getMinutes() !== minute) return;
  return {subject, until};
}

export function voiceQuote(args: Record<string, unknown> | undefined): StructuredQuoteInput | undefined {
  if (!args || Array.isArray(args)) return;
  const {budget, title, rows} = args;
  if (budget !== undefined && !line(budget, 64)) return;
  if (args.op === 'reviseBudget' && fields(args, 'budget') && budget)
    return {kind: 'revise', budget};
  if (args.op !== 'quote') return;
  const base = {kind: 'start' as const, budget, window: false, text: ''};
  switch (args.source) {
    case 'files':
      if (!fields(args, 'source', 'title', 'budget') ||
          (title !== undefined && (!line(title, 60) || /[/\\]/u.test(title)))) return;
      return {...base, title: title?.trim()};
    case 'window':
      if (!fields(args, 'source', 'budget')) return;
      return {...base, window: true, explicitWindow: true};
    case 'dictated': {
      if (!fields(args, 'source', 'budget', 'rows') || !Array.isArray(rows) || !rows.length ||
          rows.length > 200 || !rows.every(row => line(row, 256))) return;
      const text = rows.join('\n');
      if (text.length <= 8000) return {...base, text};
    }
  }
}
