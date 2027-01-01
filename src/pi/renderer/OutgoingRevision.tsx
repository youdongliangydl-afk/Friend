import type { CompanionOutgoingDraft } from '../companion-outgoing-contract';
import { outgoingRecipient } from './outgoing-drafts';

export function outgoingBodyChange(previous: string, body: string) {
  if (previous === body) return undefined;
  const old = Array.from(previous);
  const next = Array.from(body);
  let head = 0;
  let tail = 0;
  while (head < old.length && old[head] === next[head]) head++;
  while (tail < Math.min(old.length, next.length) - head && old.at(-1 - tail) === next.at(-1 - tail)) tail++;
  // Keep a changed time or number legible as one value.
  const numeric = (char?: string) => char !== undefined && /[\p{Nd}:：]/u.test(char);
  if (numeric(old[head]) || numeric(next[head])) {
    while (head > 0 && numeric(old[head - 1])) head--;
    while (tail > 0 && numeric(old[old.length - tail])) tail--;
  }
  return {
    prefix: next.slice(0, head).join(''),
    before: old.slice(head, old.length - tail).join(''),
    after: next.slice(head, next.length - tail).join(''),
    suffix: next.slice(next.length - tail).join(''),
  };
}

export function OutgoingRevision({ previous, draft, currentName, previousName, body }: {
  previous: CompanionOutgoingDraft; draft: CompanionOutgoingDraft;
  currentName?: string; previousName?: string; body?: ReturnType<typeof outgoingBodyChange>;
}) {
  const rows = [];
  if (previous.to !== draft.to || previous.kind !== draft.kind) {
    rows.push({ label: '收件对象', before: outgoingRecipient(previous, previousName), after: outgoingRecipient(draft, currentName) });
  }
  const oldSubject = previous.kind === 'mail' ? previous.subject : '';
  const subject = draft.kind === 'mail' ? draft.subject : '';
  if (oldSubject !== subject) rows.push({ label: '主题', before: oldSubject, after: subject });
  if (body) rows.push({ label: '正文', before: body.before, after: body.after });
  if (!rows.length) return null;
  return <dl className="companion-outgoing-revision" aria-label="本轮改动">
    {rows.map(row => <div key={row.label}>
      <dt>{row.label}</dt>
      <dd><del>{row.before || '空白'}</del><span aria-hidden="true">→</span><ins>{row.after || '已删除'}</ins></dd>
    </div>)}
  </dl>;
}

export function OutgoingBody({ text, change }: { text: string; change?: ReturnType<typeof outgoingBodyChange> }) {
  return <div className="companion-outgoing-body" role="region" aria-label="完整正文" tabIndex={0}>
    {change?.after ? <>{change.prefix}<mark>{change.after}</mark>{change.suffix}</> : text}
  </div>;
}
