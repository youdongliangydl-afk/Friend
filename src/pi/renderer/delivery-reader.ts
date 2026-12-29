import type { DeliveryContent, DeliveryDocument, DeliveryRef, DeliveryReworkInput } from '../delivery-view-contract';
import { traceDeliveryNumber, numericTokens, type SourceHit } from '../delivery-source';
import { safeReadTargetPath, type Message, type Task } from '../shared';
import type { PersonalDeliveryItem } from '../personal-delivery';
import type { ReceiptCard, TaskFile } from './assistant-desk';

export type EvidenceRow = SourceHit & { columns: number[] };
export type Body = NonNullable<DeliveryContent['body']>;
export type Target = DeliveryReworkInput['target'];
export type DocumentRef = Pick<DeliveryDocument, 'path' | 'version'>;
export type ReaderEntry = DeliveryRef & {
  file?: DocumentRef;
  source?: DocumentRef;
  sourceLine?: number;
  page?: number;
  bodyVersion?: string;
  /** Presentation-only information carried from the same frozen review. */
  material?: { subject?: string; superseded: boolean };
  selection?: Extract<Target, { kind: 'body' }>;
};

export type Reports = ReadonlyMap<string, ReceiptCard[]>;

export function resolveReceipt(entry: ReaderEntry, reports?: Reports) {
  const cards = reports?.get(entry.reportId)?.filter(({ task, runId, status }) =>
    task.id === entry.taskId && runId === entry.runId && status === 'done' &&
    !(task.projectParticipation && (task.projectParticipation.withdrawn || task.takeover)),
  );
  if (cards?.length !== 1) return;
  const card = cards[0];
  const file = entry.file;
  if (file && (!file.version || !safeReadTargetPath(file.path) || card.files.filter(saved =>
    saved.version === file.version && saved.path === file.path && saved.sessionId === card.task.sessionId &&
    saved.snapshotAvailable === true).length !== 1)) return;
  return card;
}

/** The rail has a snapshot, a message link also has a report. Neither may
 * fall through to another report, a same-name file, or the current workspace. */
export function reportFileEntry(reports: Reports, task: Task, file: TaskFile, reportId?: string): ReaderEntry | undefined {
  if (!task.id || !file.version || !file.snapshotAvailable || file.sessionId !== task.sessionId ||
      !safeReadTargetPath(file.path) || (task.projectParticipation && (task.projectParticipation.withdrawn || task.takeover))) return;
  let match: ReaderEntry | undefined;
  const entries = reportId === undefined ? reports : [[reportId, reports.get(reportId) ?? []] as const];
  for (const [id, cards] of entries) {
    for (const card of cards) {
      if (!card.runId || card.task.id !== task.id || card.task.sessionId !== file.sessionId ||
          card.task.matterId !== task.matterId || !card.files.some(saved =>
            saved.version === file.version && saved.path === file.path && saved.at === file.at &&
            saved.runId === file.runId && saved.sessionId === file.sessionId)) continue;
      const entry = { reportId: id, taskId: task.id, runId: card.runId, file: { path: file.path, version: file.version } };
      if (resolveReceipt(entry, reports) !== card) continue;
      if (match) return;
      match = entry;
    }
  }
  return match;
}

/** Only an explicit delivery version or a uniquely identified file revision
 * has an ordinal. Distinguish the first revision of this file from the report number. */
export function deliveryVersionLabel(card: ReceiptCard, file?: DocumentRef, showFirstFileVersion = false) {
  if (card.deliveryVersion) return '第 ' + card.deliveryVersion + ' 版';
  if (!file) return '本次交付';
  const versions = card.task.files?.filter(f => f.sessionId === card.task.sessionId && f.path === file.path);
  const matches = versions?.filter(f => f.version === file.version);
  if (!versions || matches?.length !== 1) return '交付快照';
  if (versions.length === 1) return showFirstFileVersion ? '文件第 1 版' : '交付快照';
  const saved = matches[0];
  if (versions.some(other => other !== saved && other.at === saved.at)) return '交付快照';
  return '文件第 ' + (1 + versions.filter(f => f.at < saved.at).length) + ' 版';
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
  if (!card?.runId || card.status !== 'done' ||
      (card.task.projectParticipation && (card.task.projectParticipation.withdrawn || card.task.takeover))) return;
  const item = report.items.find(i => i.taskId === card.task.id && i.runId === card.runId && i.sessionId === card.task.sessionId);
  if (!item || item.status === 'failed' || (!item.body && !hasSavedSources(item) && !card.files.some(f => f.version && f.snapshotAvailable))) return;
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

// Only a single, published, bounded text snapshot may headline a delivery.
// Never scrape numbers from prose or request a live source for this decoration.
export function figureEntry(message: Message, cards?: ReceiptCard[]) {
  const ref = summaryRef(message, cards);
  const report = message.personalDelivery;
  if (!ref || !report || report.items.length !== 1 || report.unstarted?.length || cards?.length !== 1) return;
  const item = report.items[0];
  const card = cards[0];
  if (item.status === 'failed' || item.failureEvidence || item.body || item.previous || card.presentation ||
      card.differences?.length || item.received || item.receivedInputs?.length || item.delivery ||
      item.files.length !== 1 || card.files.length !== 1 || (item.inputSources?.length ?? 0) > 4 ||
      item.inputSources?.some(pin => pin.identityHash || pin.previousRead || !(pin.size <= 65536))) return;
  const file = card.files[0];
  if (!file.version || !safeReadTargetPath(file.path) || file.sessionId !== item.sessionId ||
      file.path !== item.files[0].path || file.version !== item.files[0].version ||
      !file.snapshotAvailable || !/\.txt$/i.test(file.path) || file.lines !== 1 ||
      !file.characters || file.characters > 24) return;
  return { ...ref, file: { path: file.path, version: file.version } };
}

export function singleResultValue(doc?: DeliveryDocument) {
  if (!doc || doc.role !== 'result' || !doc.complete || doc.earlier ||
      doc.rows.length !== 1 || doc.rows[0].cells.length !== 1) return;
  const value = doc.rows[0].cells[0].trim();
  if (value.length > 24 || !/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return;
  return value;
}

export function deliveryFigure(content: DeliveryContent, file: DocumentRef) {
  const results = content.documents.filter(d => d.role === 'result');
  const doc = results[0];
  if (results.length !== 1 || doc.version !== file.version || doc.path !== file.path) return;
  const value = singleResultValue(doc);
  if (!value) return;
  // One matching total without result rows is only a possible explanation.
  const trace = traceDeliveryNumber(value, content.documents, file);
  const check = trace.checks.length === 1 && trace.checks[0];
  const formula = check && check.kind === 'possible-total' && check.expression.length <= 64 &&
    content.documents.length === 2 && !content.documents.some(d => d.earlier) ? check.expression : undefined;
  // Include labels only for a short, complete two-column source. Keep arithmetic
  // from the existing tracer and never guess a unit or infer what a column means.
  const terms = formula && check && check.sources.length >= 2 && check.sources.length <= 3 &&
    check.sources.every(hit => hit.cells.length === 2 && hit.column === 2 &&
      /^[\p{L}\p{N} -]{1,12}$/u.test(hit.cells[0]) && /^[+-]?\d+(?:\.\d+)?$/.test(hit.cells[1]))
    ? check.sources.map(hit => hit.cells[0] + ' ' + hit.cells[1]).join(' ＋ ') : undefined;
  return { value, formula, terms };
}
