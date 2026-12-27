import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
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

// Keep only references to the actual read receipts. Never save another copy of a source
// document or reopen today's file in order to explain a previous calculation.
export function deliveryInputs(
  current: readonly Message[],
  files: PersonalDeliveryItem['files'],
): DeliverySourceRef[] {
  const written = new Set<string>();
  const groups = new Map<string, NonNullable<ReturnType<typeof readPart>>[]>();
  const output = new Set(files.map((f) => f.path));
  for (const m of current) {
    if (m.role === 'tool' && m.applied && m.file) written.add(m.file);
    if (m.projectChange?.status === 'integrated')
      for (const change of m.projectChange.changes) written.add(change.path);
    if (!m.file || written.has(m.file)) continue;
    const part = readPart(m);
    if (!part) continue;
    if (!groups.has(part.path) && groups.size >= maxDocuments) continue;
    const prev = groups.get(part.path);
    if (!prev || prev[0].sha256 !== part.sha256 || prev[0].projection !== part.projection)
      groups.set(part.path, [part]);
    else if (prev.length < maxChunks && !prev.some((p) => p.offset === part.offset && p.text === part.text))
      prev.push(part);
  }
  const records: DeliverySourceRef[] = [];
  for (const [path, parts] of groups) {
    if (output.has(path) && !written.has(path)) continue;
    const { sha256, size, projection } = parts[0];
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
    const piece = msg && readPart(msg);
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
  let text = '';
  for (const { offset, text: segment } of parts.sort((a, b) => a.offset - b.offset)) {
    if (offset > text.length) return;
    const overlap = Math.min(text.length - offset, segment.length);
    if (text.slice(offset, offset + overlap) !== segment.slice(0, overlap)) return;
    text += segment.slice(overlap);
  }
  if (pin.projection) return sha(text) === pin.projection ? text : undefined;
  return Buffer.byteLength(text) === pin.size && sha(text) === pin.sha256 ? text : undefined;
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
};
type Bound = (ref: DeliveryRef) => DeliveryBinding | undefined;
export async function loadDeliveryView(
  db: DatabaseSync,
  request: unknown,
  bind: Bound,
): Promise<DeliveryView> {
  const ref = validateDeliveryRef(request);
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
      return !!now && source.stamp === now.stamp && stamp === JSON.stringify(now.item);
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
        const result = await deliveryRows(path, bytes);
        append({ ...base, ...result, sha256: sha(bytes) });
      } catch {
        append({ ...base, rows: [], complete: false, reason: '该版本没有可验证的预览，请查看原始记录。' });
      }
    }
    for (const pin of (item.inputSources ?? []).slice(0, maxDocuments)) {
      if (!safeReadTargetPath(pin.path)) continue;
      const text = sourceText(pin, entries);
      const base = { role: 'source' as const, version: pin.version, path: pin.path, sha256: pin.sha256 };
      if (text === undefined) {
        append({ ...base, rows: [], complete: false, reason: '原读取记录不完整，无法核实来源。' });
        continue;
      }
      const result = sourceRows(pin.path, text);
      if (pin.projection) {
        result.complete = false;
        result.reason = '仅保留当时提取的文字，行号为提取顺序，不能据此确认原件版式或公式。';
      }
      append({ ...base, ...result });
    }
    if ((item.inputSources?.length ?? 0) > maxDocuments || item.files.length > maxDocuments)
      issues.add('部分材料超出本次预览上限。');
    return { documents, ...(item.body && { body: { version: item.body.version, text: item.body.text } }) };
  }
  const content = await snapshot(ref, binding);
  let previous: DeliveryContent | undefined;
  if (item.previous) {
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
  const canRework = binding.canRework && !!bind(ref)?.canRework;
  return { ...content, previous, canRework, ...(issues.size && { limitation: [...issues].join('') }) };
}
