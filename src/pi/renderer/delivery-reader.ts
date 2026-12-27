import type { DeliveryContent, DeliveryDocument, DeliveryRef, DeliveryReworkInput } from '../delivery-view-contract';
import { numericTokens, type SourceHit } from '../delivery-source';
import type { Message } from '../shared';
import type { PersonalDeliveryItem } from '../personal-delivery';
import type { ReceiptCard } from './assistant-desk';

export type EvidenceRow = SourceHit & { columns: number[] };
export type Body = NonNullable<DeliveryContent['body']>;
export type Target = DeliveryReworkInput['target'];
export type DocumentRef = Pick<DeliveryDocument, 'path' | 'version'>;
export type ReaderEntry = DeliveryRef & {
  file?: DocumentRef;
  bodyVersion?: string;
  number?: string;
  selection?: Extract<Target, { kind: 'body' }>;
};

export function resolveReceipt(entry: ReaderEntry, reports?: ReadonlyMap<string, ReceiptCard[]>) {
  const card = reports?.get(entry.reportId)?.find(({ task, runId, status }) =>
    task.id === entry.taskId && runId === entry.runId && status === 'done' &&
    !(task.projectParticipation && (task.projectParticipation.withdrawn || task.takeover)),
  );
  const file = entry.file;
  if (file && !card?.files.some(saved => saved.version === file.version && saved.path === file.path &&
    saved.snapshotAvailable !== false)) return;
  return card;
}

export function hasSavedSources(item: PersonalDeliveryItem) {
  return Array.isArray(item.inputSources) && item.inputSources.some(pin =>
    !!pin?.version && !!pin.path && Array.isArray(pin.entries) && pin.entries.length > 0);
}

/** A combined review has one producer. A multi-task summary has no unique numeric provenance. */
export function summaryRef(message: Message, cards?: ReceiptCard[]): DeliveryRef | undefined {
  const report = message.personalDelivery;
  if (!report || report.id !== message.id || !cards?.length) return;
  const card = cards[0].presentation?.build ?? (report.items.length === 1 ? cards[0] : undefined);
  if (!card?.runId || card.status !== 'done') return;
  const item = report.items.find(i => i.taskId === card.task.id && i.runId === card.runId);
  if (!item || (!item.body && !hasSavedSources(item) && !card.files.some(f => f.version && f.snapshotAvailable !== false))) return;
  return { reportId: report.id, taskId: item.taskId, runId: item.runId };
}

// Limit interactive annotations on dense data. Text beyond the bound is always preserved.
export function numericParts(text: string, limit = 40) {
  const result: { text: string; number?: true }[] = [];
  let end = 0;
  for (const { index, text: number } of numericTokens(text).slice(0, limit)) {
    if (index > end) result.push({ text: text.slice(end, index) });
    result.push({ text: number, number: true });
    end = index + number.length;
  }
  if (end < text.length) result.push({ text: text.slice(end) });
  return result;
}

export function bodyTarget(body: Body, start: number, end: number): Extract<Target, {kind:'body'}> | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.text.length) return;
  const splitsCharacter = (index: number) => /[\ud800-\udbff]/.test(body.text.charAt(index - 1)) &&
    /[\udc00-\udfff]/.test(body.text.charAt(index));
  if (splitsCharacter(start) || splitsCharacter(end)) return;
  const text = body.text.slice(start, end);
  if (!text.trim()) return;
  return { kind: 'body', version: body.version, start, end, text };
}

/** Textareas expose LF offsets. The saved selection must still identify the original UTF-16 slice. */
export function savedOffset(text: string, offset: number) {
  let index = offset;
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index >= index) break;
    ++index;
  }
  return index;
}

export function sourceLocation(hit: Pick<SourceHit, 'page' | 'sheet' | 'row' | 'record'>) {
  return [hit.page ? '第 ' + hit.page + ' 页' : hit.sheet, '第 ' + hit.row + ' 行',
    hit.record && '第 ' + hit.record + ' 条'].filter(Boolean).join(' · ');
}

export function targetLabel(target: Target) {
  if (target.kind === 'body') return '选中的正文';
  if (target.kind === 'page') return '第 ' + target.page + ' 页';
  return sourceLocation(target);
}

export function columnName(index: number): string {
  return (index > 26 ? columnName(Math.floor((index - 1) / 26)) : '') +
    String.fromCharCode(65 + (index - 1) % 26);
}

export function priorDocument(previous: DeliveryContent, doc: DeliveryDocument) {
  const matches = previous.documents.filter(d => d.role === doc.role &&
    (doc.previousVersion ? d.version === doc.previousVersion : d.path === doc.path));
  return matches.length === 1 ? matches[0] : undefined;
}
