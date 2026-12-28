import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { StoredSession } from './catalog';
import { displayMessage, readTranscript } from './engine-history';
import type { PiHost } from './host';
import { invalidBackup, itemId, maxDataBytes, record, rows, safeDirectory, timestamp, writeNewFile, type Redact } from './companion-data-format';

type History = ReturnType<typeof readTranscript>;
type HistoryEntry = History['entries'][number];

export interface DataRange { since?: number; until?: number }
export interface PortableMessage {
  id: string;
  at: number;
  role: 'user'|'assistant';
  text: string;
  materials?: { name: string; text?: string }[];
}

export function inRange(at: number, range: DataRange) {
  return at >= (range.since ?? 0) && at <= (range.until ?? Infinity);
}

export function readConversation(host: PiHost, owner: StoredSession) {
  if (!owner.file) {
    if (owner.piSessionId) throw Error('主对话文件缺失，已保留现有数据。');
    return;
  }
  const dir = host.catalog.dir(owner.id);
  if (dirname(owner.file) !== dir || !safeDirectory(dir)) throw Error('主对话文件位置无效。');
  const info = lstatSync(owner.file);
  if (!info.isFile() || info.size > maxDataBytes) throw Error('主对话文件无法安全读取或超过 64 MB。');
  if ([...host.catalog.sessions.values()].some(s => s.id !== owner.id && s.file === owner.file))
    throw Error('主对话文件被其他会话引用，当前无法安全修改。');
  let history: History;
  try {
    history = readTranscript(owner.file, dir, owner.transcriptCwd ?? owner.workspace, owner.piSessionId);
  } catch {
    throw Error('主对话记录损坏或无法读取，已保护原始文件。');
  }
  if (!itemId(history.header.id)) throw Error('主对话标识无效。');
  return history;
}

function visible(entry: HistoryEntry, events: ReadonlySet<string>) {
  if (entry.type !== 'message' || events.has(entry.id)) return;
  const message = displayMessage(entry);
  if (message && message.role !== 'tool' && !message.emptyFailure && !message.taskOrigin &&
      message.personalTurn?.kind !== 'coordination') return message;
}

export function exportConversation(history: History | undefined, events: ReadonlySet<string>, range: DataRange, redact: Redact) {
  const messages: PortableMessage[] = [];
  for (const entry of history?.branch ?? []) {
    const message = visible(entry, events);
    if (!message || message.role === 'tool' || !timestamp(message.at) || !inRange(message.at, range)) continue;
    messages.push({
      id: entry.id,
      at: message.at,
      role: message.role,
      text: redact(message.text),
      ...(message.materials?.length && {materials: message.materials.map(material => ({
        name: redact(material.name),
        ...(typeof material.text === 'string' && {text: redact(material.text)}),
      }))}),
    });
  }
  return messages;
}

export function readPortableMessage(value: unknown, redact: Redact): PortableMessage {
  if (!record(value) || !itemId(value.id) || !timestamp(value.at) ||
      (value.role !== 'user' && value.role !== 'assistant') || typeof value.text !== 'string') invalidBackup();
  return {
    id: value.id, at: value.at, role: value.role, text: redact(value.text),
    ...(value.materials !== undefined && {materials: rows(value.materials, material => {
      if (!record(material) || typeof material.name !== 'string' || (material.text !== undefined && typeof material.text !== 'string'))
        return invalidBackup();
      return { name: redact(material.name), ...(typeof material.text === 'string' && {text: redact(material.text)}) };
    })}),
  };
}

export function planConversation(history: History | undefined, events: ReadonlySet<string>, range: DataRange) {
  const removed = new Set<string>();
  const entries = history?.entries ?? [];
  if (!entries.length) return { removed, count: 0, kept: entries };
  const full = range.since === undefined && range.until === undefined;
  const turns = new Map<string, string>();
  const selected = new Set<string>();
  for (const entry of entries) {
    const turn = entry.type === 'message' && entry.message.role === 'user'
      ? entry.id : turns.get(entry.parentId ?? '') ?? entry.id;
    turns.set(entry.id, turn);
    const at = entry.type === 'message' ? entry.message.timestamp : Date.parse(entry.timestamp);
    if (full || entry.type === 'message' && timestamp(at) && inRange(at, range)) selected.add(turn);
  }
  if (!selected.size) return { removed, count: 0, kept: entries };
  const parents = new Map<string, string | null>();
  const kept: HistoryEntry[] = [];
  let count = 0;
  for (const entry of entries) {
    const parentId = parents.get(entry.parentId ?? '') ?? null;
    // All non-message entries are derived context. A summary can contain
    // facts from any earlier turn, regardless of its own timestamp.
    if (selected.has(turns.get(entry.id)!) || entry.type !== 'message') {
      removed.add(entry.id);
      parents.set(entry.id, parentId);
      if (visible(entry, events)) count++;
    } else {
      kept.push({ ...entry, parentId });
      parents.set(entry.id, entry.id);
    }
  }
  return { removed, count, kept };
}

export function transcriptSignature(history?: History) {
  return history && createHash('sha256').update(JSON.stringify(history)).digest('hex');
}

export function stageConversation(
  host: PiHost, owner: StoredSession, history: History | undefined, kept: HistoryEntry[],
  imported: PortableMessage[], register: (name: string) => void,
) {
  const dir = host.catalog.dir(owner.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!safeDirectory(dir)) throw Error('主对话目录无效。');
  const header = history?.header ?? {
    type: 'session', version: 3, id: randomUUID(), cwd: owner.workspace,
    timestamp: new Date(owner.created).toISOString(),
  };
  const records = [JSON.stringify(header), ...kept.map(entry => JSON.stringify(entry))];
  let parentId = kept.at(-1)?.id ?? null;
  for (const item of imported) {
    let content = item.text;
    const length = content.length;
    const files = item.materials?.map(material => {
      content += '\n\n[附件 ' + material.name.replace(/[\r\n]/g, ' ') + ']\n';
      const start = content.length;
      if (material.text) content += material.text;
      return { name: material.name, start, size: material.text?.length ?? 0 };
    });
    const message = item.role === 'user'
      ? { role: item.role, content, timestamp: item.at, ...(files?.length && {forestMaterials:{length,files}}) }
      : {
        role: item.role, content: [{type: 'text', text: item.text}], timestamp: item.at,
        api: 'openai-completions', provider: 'friend-import', model: 'friend-import', stopReason: 'stop',
        usage: {input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      };
    records.push(JSON.stringify({
      type: 'message', id: item.id, parentId, timestamp: new Date(item.at).toISOString(), message,
    }));
    parentId = item.id;
  }
  const file = join(dir, 'personal-' + randomUUID() + '_' + header.id + '.jsonl');
  register(basename(file));
  writeNewFile(file, records.join('\n') + '\n');
  return {
    file,
    name: basename(file),
    session: {
      ...owner, file, piSessionId: header.id, priorEntryIds: undefined,
      contextPercent: undefined, imageUsage: undefined,
    } satisfies StoredSession,
  };
}
