import { pdfProjection } from './pdf-projection';
import { deliveryPdfCount, deliveryPdfPage } from './delivery-pdf';
import { deliveryTableSummary } from './delivery-table-summary';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { batchSources, recheckBatchSource, type BatchSource } from './delivery-batch-source';
import { deliverySnapshot } from './delivery';
import { readArchivedDelivery } from './delivery-evidence';
import { isArchivedDeliveryVersion } from './delivery-document';
import { officeRows } from './delivery-office';
import { sourceRows } from './delivery-source';
import { documentPreviewKind, safeReadTargetPath, type Message } from './shared';
import type { PersonalDeliveryItem } from './personal-delivery';
import type { DeliveryContent, DeliveryDocument, DeliveryRef, DeliveryView } from './delivery-view-contract';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const inputLimit = 2 * 1024 * 1024;
const maxDocuments = 32;
const maxChunks = 64;
const badRef = () => new Error('这份交付已不可查看。请回到当前任务核对。');
export type DeliverySourceRef = {
  path: string;
  version: string;
  sha256: string;
  size: number;
  entries: string[];
  projection?: string;
  previousRead?: { runId: string; grant: string };
  identityHash?: string;
  scope?: string;
};

function readPart(m: Message) {
  if (
    m.role !== 'tool' ||
    m.tool !== 'read' ||
    m.outcome !== 'ok' ||
    !m.id ||
    m.id !== m.entryId ||
    !safeReadTargetPath(m.file) ||
    m.error ||
    m.running ||
    m.priorWorkspace ||
    !m.hash ||
    !/^[a-f0-9]{64}$/.test(m.hash) ||
    m.text.length > 400000
  )
    return;
  try {
    const r = JSON.parse(m.text);
    if (
      r.path !== m.file ||
      r.sha256 !== m.hash ||
      !Number.isSafeInteger(r.size) ||
      r.size < 0 ||
      r.size > inputLimit ||
      typeof r.content !== 'string' ||
      !Number.isSafeInteger(r.offset) ||
      r.offset < 0 ||
      r.offset + r.content.length > inputLimit ||
      (r.nextOffset !== undefined && r.nextOffset !== r.offset + r.content.length)
    )
      return;
    const kind = documentPreviewKind(m.file);
    const projection: string | undefined = r.documentText?.sha256;
    if (
      kind
        ? r.documentText?.kind !== kind ||
          typeof projection !== 'string' ||
          !/^[a-f0-9]{64}$/.test(projection)
        : r.documentText !== undefined
    )
      return;
    return {
      entry: m.id,
      path: m.file,
      sha256: m.hash,
      size: Number(r.size),
      offset: Number(r.offset),
      text: String(r.content),
      projection,
    };
  } catch {
    return;
  }
}

type Part = NonNullable<ReturnType<typeof readPart>>;

function readParts(m: Message): Part[] {
  if (m.tool !== 'read_batch') {
    const one = readPart(m);
    return one ? [one] : [];
  }
  if (
    m.role !== 'tool' ||
    m.outcome !== 'ok' ||
    !m.id ||
    m.id !== m.entryId ||
    m.error ||
    m.running ||
    m.truncated ||
    m.priorWorkspace ||
    m.text.length > 100000
  )
    return [];
  try {
    const { items, succeeded, failed } = JSON.parse(m.text);
    if (
      !Array.isArray(items) ||
      items.length > 24 ||
      items.filter((r) => r?.ok === true).length !== succeeded ||
      items.filter((r) => r?.ok === false).length !== failed ||
      succeeded + failed !== items.length
    )
      return [];
    const seen = new Set<string>(),
      unique = new Map<string, Part>();
    for (const r of items) {
      if (!safeReadTargetPath(r.path)) continue;
      if (seen.has(r.path)) {
        unique.delete(r.path);
        continue;
      }
      seen.add(r.path);
      if (
        r.ok !== true ||
        r.truncated ||
        typeof r.content !== 'string' ||
        r.content.length > 32000 ||
        Buffer.byteLength(r.content) !== r.size ||
        sha(r.content) !== r.sha256
      )
        continue;
      unique.set(r.path, {
        entry: m.id,
        path: r.path,
        sha256: r.sha256,
        size: r.size,
        offset: 0,
        text: r.content,
        projection: undefined,
      });
    }
    return [...unique.values()];
  } catch {
    return [];
  }
}

function nestedVersion(pin: BatchSource, scope: string, id: string) {
  return 'source-' + sha(JSON.stringify([pin.path, pin.sha256, pin.size, pin.identityHash, scope, id]));
}

// Keep references to actual read receipts. For nested reads there is no archived text.
// A fresh, scoped read must still match both the original object and its bytes.
export function deliveryInputs(
  current: readonly Message[],
  files: PersonalDeliveryItem['files'],
  scope?: string,
): DeliverySourceRef[] {
  const written = new Set<string>();
  const groups = new Map<string, NonNullable<ReturnType<typeof readPart>>[]>();
  const nested = new Map<string, { pin: BatchSource; id: string }>();
  const ambiguous = new Set<string>();
  const output = new Set(files.map((f) => f.path));
  for (const m of current) {
    if (m.role === 'tool' && m.applied && m.file) written.add(m.file);
    if (m.projectChange?.status === 'integrated')
      for (const change of m.projectChange.changes) written.add(change.path);
    if (scope && m.batchEvidence)
      for (const pin of batchSources(m)) {
        if (written.has(pin.path) || output.has(pin.path)) continue;
        const previous = nested.get(pin.path)?.pin;
        if (!previous && nested.size >= maxDocuments) continue;
        if (previous && (pin.identityHash !== previous.identityHash ||
            pin.sha256 !== previous.sha256 || pin.size !== previous.size))
          ambiguous.add(pin.path);
        nested.set(pin.path, { pin, id: m.id });
      }
    for (const part of readParts(m)) {
      if (written.has(part.path)) continue;
      if (!groups.has(part.path) && groups.size >= maxDocuments) continue;
      const prev = groups.get(part.path);
      if (!prev || prev[0].sha256 !== part.sha256 || prev[0].projection !== part.projection)
        groups.set(part.path, [part]);
      else if (prev[0].size !== part.size) ambiguous.add(part.path);
      else if (prev.length < maxChunks && !prev.some((p) => p.offset === part.offset && p.text === part.text))
        prev.push(part);
    }
  }
  const records: DeliverySourceRef[] = [];
  let remaining = 8 * 1024 * 1024;
  function addNested({ pin, id }: { pin: BatchSource; id: string }) {
    if (!scope || records.length >= maxDocuments || pin.size > remaining) return false;
    remaining -= pin.size;
    records.push({ ...pin, scope, version: nestedVersion(pin, scope, id), entries: [id] });
    return true;
  }
  for (const [path, parts] of groups) {
    if (output.has(path) && !written.has(path)) continue;
    const { sha256, size, projection } = parts[0];
    const batch = nested.get(path);
    if (ambiguous.has(path) || (batch && (batch.pin.sha256 !== sha256 || batch.pin.size !== size))) continue;
    // Prefer an archived original. A sliced read of the same bytes may defer
    // to a complete nested read, but contradictory or corrupted evidence cannot.
    if (batch && !projection) {
      const archive = assemble(parts);
      if (!archive || (archive.partial && addNested(batch))) continue;
    }
    const entries = parts.map((x) => x.entry);
    records.push({
      path,
      sha256,
      size,
      entries,
      version: 'source-' + sha(JSON.stringify([path, sha256, size, projection, entries])),
      ...(projection && { projection }),
    });
  }
  for (const [path, batch] of nested) {
    if (!groups.has(path) && !ambiguous.has(path)) addNested(batch);
  }
  return records;
}

export function sourceText(pin: DeliverySourceRef, entries: Map<string, Message | null>) {
  if (
    !Array.isArray(pin.entries) ||
    !pin.entries.length ||
    pin.entries.length > maxChunks ||
    pin.version !==
      'source-' + sha(JSON.stringify([pin.path, pin.sha256, pin.size, pin.projection, pin.entries]))
  )
    return;
  const parts = [];
  for (const id of pin.entries) {
    const msg = entries.get(id);
    const piece = msg && readParts(msg).find((part) => part.path === pin.path);
    if (
      !piece ||
      piece.path !== pin.path ||
      piece.sha256 !== pin.sha256 ||
      piece.size !== pin.size ||
      piece.projection !== pin.projection
    )
      return;
    parts.push(piece);
  }
  return assemble(parts)?.text;
}

function assemble(parts: Part[]): { text?: string; partial?: true } | undefined {
  const pin = parts[0];
  let text = '';
  for (const { offset, text: segment } of [...parts].sort((a, b) => a.offset - b.offset)) {
    if (offset > text.length) return { partial: true };
    const overlap = Math.min(text.length - offset, segment.length);
    if (text.slice(offset, offset + overlap) !== segment.slice(0, overlap)) return;
    text += segment.slice(overlap);
  }
  if (pin.projection) return sha(text) === pin.projection ? { text } : undefined;
  const bytes = Buffer.byteLength(text);
  if (bytes < pin.size) return { partial: true };
  return bytes === pin.size && sha(text) === pin.sha256 ? { text } : undefined;
}
export async function deliveryRows(
  path: string,
  bytes: Buffer,
): Promise<Pick<DeliveryDocument, 'rows' | 'complete' | 'pageCount' | 'reason'>> {
  if (!safeReadTargetPath(path)) throw badRef();
  if (documentPreviewKind(path)) return officeRows(path, bytes);
  if (bytes.length > inputLimit || bytes.includes(0))
    return { rows: [], complete: false, reason: '内容过大或不是纯文本，请打开交付原件。' };
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return sourceRows(path, text);
}

export function validateDeliveryRef(input: unknown): DeliveryRef {
  const ref = input as DeliveryRef;
  if (
    !ref ||
    typeof ref !== 'object' ||
    Array.isArray(ref) ||
    ![ref.reportId, ref.taskId, ref.runId].every(
      (v) => typeof v === 'string' && v.length > 0 && v.length <= 160 && v.trim() === v,
    )
  )
    throw badRef();
  return { reportId: ref.reportId, taskId: ref.taskId, runId: ref.runId };
}

export type DeliveryBinding = {
  item: PersonalDeliveryItem;
  messages: Message[];
  stamp: string;
  canRework: boolean;
  previousRead?: DeliverySourceRef['previousRead'];
  recheck?: { workspace: string; scope: string };
};
type Bound = (ref: DeliveryRef) => DeliveryBinding | undefined;
export async function loadDeliveryView(
  db: DatabaseSync,
  request: unknown,
  bind: Bound,
): Promise<DeliveryView> {
  const ref = validateDeliveryRef(request);
  const summaryOnly = (request as { summaryOnly?: boolean }).summaryOnly === true;
  const binding = bind(ref);
  if (!binding) throw badRef();
  const { item } = binding;
  const guards: (() => boolean)[] = [];
  let budget = 24 * 1024 * 1024,
    characters = 500000;
  const issues = new Set<string>();
  async function snapshot(id: DeliveryRef, source: DeliveryBinding): Promise<DeliveryContent> {
    const { item, messages } = source;
    const stamp = JSON.stringify(item);
    const valid = () => {
      const now = bind(id);
      return !!now && source.stamp === now.stamp && stamp === JSON.stringify(now.item) &&
        source.previousRead?.runId === now.previousRead?.runId && source.previousRead?.grant === now.previousRead?.grant &&
        source.recheck?.scope === now.recheck?.scope && source.recheck?.workspace === now.recheck?.workspace;
    };
    guards.push(valid);
    const documents: DeliveryDocument[] = [];
    const entries = new Map<string, Message | null>();
    for (const m of messages) entries.set(m.id, entries.has(m.id) ? null : m);
    function append(doc: DeliveryDocument) {
      const n = doc.rows.reduce(
        (total, row) => total + row.cells.reduce((sum, c) => sum + c.length + 1, 1),
        0,
      );
      if (n > characters) {
        issues.add('部分材料超出本次预览上限。');
        documents.push({ ...doc, rows: [], complete: false, reason: '内容过长，请打开原件。' });
      } else {
        characters -= n;
        documents.push(doc);
      }
    }
    for (const file of item.files.slice(0, maxDocuments)) {
      const { path, version } = file;
      if (summaryOnly && !/\.(pdf|csv|tsv)$/iu.test(path)) continue;
      if (
        !safeReadTargetPath(path) ||
        !version ||
        file.sessionId !== item.sessionId ||
        !file.snapshotAvailable
      )
        continue;
      const base = {
        role: 'result' as const,
        version,
        path,
        ...(item.previousFile?.path === path && { previousVersion: item.previousFile.version }),
      };
      try {
        let bytes: Buffer;
        if (isArchivedDeliveryVersion(version)) {
          const record = readArchivedDelivery(db, item.sessionId, version);
          if (!record || record.path !== path) throw badRef();
          bytes = record.bytes;
        } else {
          const m = entries.get(version);
          if (
            !m ||
            !deliverySnapshot(file, [m]).snapshotAvailable ||
            typeof m.after !== 'string' ||
            m.truncated
          )
            throw badRef();
          bytes = Buffer.from(m.after);
          const digest = m.afterHash ?? m.hash;
          if (!digest || sha(bytes) !== digest) throw badRef();
        }
        if (bytes.length > budget) throw badRef();
        budget -= bytes.length;
        // A visible file card needs counts only. Do not read live sources,
        // render bitmaps or disclose the body, other fields or prior reports.
        if (summaryOnly) {
          const count = /\.pdf$/iu.test(path) ? await deliveryPdfCount(bytes) : undefined;
          const previewLabel = count ? count + ' 页' :
            /\.(csv|tsv)$/iu.test(path) ? deliveryTableSummary(await deliveryRows(path, bytes))?.label : undefined;
          append({ ...base, rows: [], complete: false, previewLabel });
          continue;
        }
        const result = await deliveryRows(path, bytes);
        const preview=(request as {preview?:{version:string;page:number;thumbnails?:boolean}}).preview;
        const page=preview?.page;
        const raster=source===binding && preview?.version===version && /\.pdf$/i.test(path) && page &&
          Number.isSafeInteger(page) && page>0 && page<=(result.pageCount??0) && valid()
          ? await deliveryPdfPage(bytes, page, preview.thumbnails === true).catch(()=>undefined) : undefined;
        append({ ...base, ...result, sha256: sha(bytes),
          ...(raster && { pageImage: { page: raster.page, data: raster.data } }),
          ...(raster?.thumbnails && { thumbnails: raster.thumbnails }) });
      } catch {
        append({ ...base, rows: [], complete: false, reason: '该版本没有可验证的预览，请查看原始记录。' });
      }
    }
    if (summaryOnly) return { documents };
    for (const pin of (item.inputSources ?? []).slice(0, maxDocuments)) {
      if (!safeReadTargetPath(pin.path)) continue;
      if (pin.previousRead && (!source.previousRead || pin.previousRead.runId !== source.previousRead.runId ||
          pin.previousRead.grant !== source.previousRead.grant || pin.identityHash)) continue;
      let text: string | undefined;
      if (pin.identityHash) {
        if (!pin.scope || source.recheck?.scope !== pin.scope) {
          const reason = '来源的读取授权已失效，无法读取原文。';
          issues.add(reason);
          append({ role: 'source', path: pin.path, version: pin.version, rows: [], complete: false, reason });
          continue;
        }
        const msg = Array.isArray(pin.entries) && pin.entries.length === 1 && entries.get(pin.entries[0]);
        const anchored = { ...pin, identityHash: pin.identityHash };
        if (
          msg &&
          !pin.projection &&
          pin.version === nestedVersion(anchored, pin.scope, msg.id) &&
          Number.isSafeInteger(pin.size) &&
          pin.size > 0 &&
          pin.size <= budget &&
          valid()
        ) {
          budget -= pin.size;
          text = recheckBatchSource(source.recheck.workspace, msg, anchored);
        }
      } else text = sourceText(pin, entries);
      const base = { role: 'source' as const, version: pin.version, path: pin.path, sha256: pin.sha256 };
      if (text === undefined) {
        if (pin.previousRead) continue;
        append({
          ...base,
          rows: [],
          complete: false,
          reason: pin.identityHash
            ? '原文件、权限或读取记录已变化，无法核实来源。'
            : '原读取记录不完整，无法核实来源。',
        });
        continue;
      }
      const result = sourceRows(pin.path, text);
      if (pin.identityHash && result.complete)
        result.reason = '已按原读取的文件身份与内容摘要核对，未另存原文。';
      if (pin.projection) {
        const pages = !pin.previousRead && result.complete && /\.pdf$/iu.test(pin.path) && pdfProjection(text);
        if (pages) {
          const rows = pages.flatMap((value, i) => value.split(/\r\n?|\n/u)
            .map((line, j) => ({page: i + 1, row:j + 1, cells:[line]})));
          append({ ...base, rows, pageCount: pages.length, complete:false,
            reason:'仅显示当时逐页提取的文字，不包含原件版式或图片。' });
          continue;
        }
        result.complete = false;
        result.reason = '仅保留当时提取的文字，行号为提取顺序，不能据此确认原件版式或公式。';
      }
      if (pin.previousRead) {
        if (!result.complete) continue;
        append({ ...base, rows:result.rows, earlier:true, complete:false,
          reason:'前轮读取，仅供查看。补做时没有重新读取，不用这份记录核对本轮数字。' });
      } else append({ ...base, ...result });
    }
    if ((item.inputSources?.length ?? 0) > maxDocuments || item.files.length > maxDocuments)
      issues.add('部分材料超出本次预览上限。');
    return { documents, ...(item.body && { body: { version: item.body.version, text: item.body.text } }) };
  }
  const content = await snapshot(ref, binding);
  let previous: DeliveryContent | undefined;
  if (!summaryOnly && item.previous) {
    const before = validateDeliveryRef(item.previous);
    const old = bind(before);
    if (
      old &&
      old.item.matterId === item.matterId &&
      old.item.taskId === item.taskId &&
      before.reportId !== ref.reportId
    ) {
      previous = await snapshot(before, old);
    } else issues.add('之前的版本已不可查看。');
  }
  if (!guards.every((guard) => guard())) throw badRef();
  const canRework = !summaryOnly && binding.canRework && !!bind(ref)?.canRework;
  return { ...content, previous, canRework, ...(issues.size && { limitation: [...issues].join('') }) };
}
