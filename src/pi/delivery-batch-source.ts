import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { WorkspaceFiles } from '../tools/files';
import { safeReadTargetPath, type Message } from './shared';
import { excerpt } from './trajectory-summary';

export interface BatchSource {
  path: string;
  sha256: string;
  size: number;
  identityHash: string;
}
export interface BatchEvidence {
  tool: 'codemode';
  callId: string;
  files: BatchSource[];
}

const maxFiles = 32;
const maxBytes = 8 * 1024 * 1024;
const maxFile = 2 * 1024 * 1024;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const restricted =
  /(?:^|[/\\])(?:\.[^/]*|node_modules|credentials?|secrets?|private|passwords?|tokens?)(?:[/\\]|[._-]|$)/iu;
const hex = /^[a-f0-9]{64}$/u;

function valid(pin: BatchSource) {
  return (
    safeReadTargetPath(pin?.path) &&
    pin.path.length <= 1000 &&
    !restricted.test(pin.path) &&
    /\.(?:csv|tsv|md|markdown|txt|text|json|jsonl)$/iu.test(pin.path) &&
    typeof pin.sha256 === 'string' &&
    hex.test(pin.sha256) &&
    typeof pin.identityHash === 'string' &&
    hex.test(pin.identityHash) &&
    Number.isSafeInteger(pin.size) &&
    pin.size > 0 &&
    pin.size <= maxFile
  );
}

function samePin(a: BatchSource, b: BatchSource) {
  return a.path === b.path && a.sha256 === b.sha256 && a.identityHash === b.identityHash && a.size === b.size;
}

/** Project only the four host-derived fields. The Pi tool's script and its
 * output, even if they contain JSON resembling a read, are never inspected. */
export function batchEvidence(tool: string, callId: string, raw: unknown): BatchEvidence | undefined {
  const stamp = raw as BatchEvidence | undefined;
  if (
    tool !== 'codemode' ||
    typeof callId !== 'string' ||
    !callId ||
    callId.length > 256 ||
    stamp?.tool !== tool ||
    stamp.callId !== callId ||
    !Array.isArray(stamp.files) ||
    !stamp.files.length ||
    stamp.files.length > maxFiles
  )
    return;
  let total = 0;
  const files = new Map<string, BatchSource>();
  for (const item of stamp.files) {
    if (!valid(item) || files.has(item.path) || (total += item.size) > maxBytes) return;
    const { path, sha256, size, identityHash } = item;
    files.set(path, { path, sha256, size, identityHash });
  }
  return { tool, callId, files: [...files.values()] };
}

export function batchSources(message: Message): BatchSource[] {
  if (
    message.role !== 'tool' ||
    !message.id ||
    message.id !== message.entryId ||
    !message.tool ||
    !message.callId ||
    message.error !== false ||
    message.running ||
    message.priorWorkspace ||
    message.truncated ||
    (message.outcome !== undefined && message.outcome !== 'ok')
  )
    return [];
  return batchEvidence(message.tool, message.callId, message.batchEvidence)?.files ?? [];
}

/** Only the Manager may supply the currently authorised workspace and message.
 * Check the original object identity BEFORE opening, then verify the descriptor,
 * byte length and digest. Nothing from a replacement is returned or archived. */
export function recheckBatchSource(
  workspace: string,
  message: Message,
  pin: BatchSource,
): string | undefined {
  if (
    typeof workspace !== 'string' ||
    !isAbsolute(workspace) ||
    !valid(pin) ||
    !batchSources(message).some((item) => samePin(item, pin))
  )
    return;
  try {
    const file = new WorkspaceFiles(workspace, { canonicalRoot: true }).readVersionedSnapshot(
      pin.path,
      pin.size,
      { identityHash: pin.identityHash },
    );
    if (
      file.path !== pin.path ||
      file.hash !== pin.sha256 ||
      digest(file.identity) !== pin.identityHash ||
      file.bytes.length !== pin.size ||
      file.bytes.includes(0)
    )
      return;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes);
  } catch {
    return;
  }
}

export type ReadWindow = { path: string; hash: string; size: number; content: string };
type Page = { pin: BatchSource; offset: number; end: number; length: number };
type NestedCall = { id: string; name: string; status: string };

// Reuse the transcript's sensitive-content rules across the entire file,
// including matches spanning a page boundary. No preview is saved.
function sensitive(content: string) {
  for (let offset = 0; offset < content.length; offset += 3072) {
    if (excerpt(content.slice(offset, offset + 4096)) === '[已隐藏]') return true;
  }
  return false;
}

/** Pi keeps nested call status and arguments, not the actual result. Correlate
 * the host reader with the active parent and successful native calls. Retain
 * only lengths and identities while the script runs. */
export class NestedBatchReads {
  private parent = '';
  private readonly pending = new Set<string>();
  private readonly pages = new Map<string, Page>();
  private readonly checked = new Map<string, boolean>();
  private checkedBytes = 0;

  constructor(private readonly redacted: (value: string) => boolean) {}

  start(parent: string) {
    this.parent = parent;
    this.pending.clear();
    this.pages.clear();
    this.checked.clear();
    this.checkedBytes = 0;
  }

  nested(parent: string, id: string) {
    if (parent && this.parent === parent && id.startsWith(parent + '/') && this.pending.size < 256)
      this.pending.add(id);
  }

  capture(id: string, identity: string, file: ReadWindow, offset: number, end: number) {
    if (!this.pending.delete(id) || this.pages.size >= 256) return;
    const pin = { path: file.path, sha256: file.hash, size: file.size, identityHash: digest(identity) };
    const length = file.content.length;
    if (
      !valid(pin) ||
      sensitive(file.path) ||
      this.redacted(file.path) ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(end) ||
      offset < 0 ||
      end <= offset ||
      end > length
    )
      return;
    if (!this.checked.has(pin.sha256)) {
      if ((this.checkedBytes += pin.size) > maxBytes) return this.start('');
      this.checked.set(pin.sha256, !this.redacted(file.content) && !sensitive(file.content));
    }
    if (!this.checked.get(pin.sha256)) return;
    if (this.pages.has(id)) return this.start('');
    this.pages.set(id, { pin, offset, end, length });
  }

  finish(parent: string, nested?: { complete: boolean; calls: readonly NestedCall[] }) {
    try {
      if (!parent || parent !== this.parent || !nested?.complete || nested.calls.length > 256) return;
      const groups = new Map<string, Page[]>();
      for (const call of nested.calls) {
        if (call.name !== 'read' || call.status !== 'ok') continue;
        const page = this.pages.get(call.id);
        if (!page) continue;
        const group = groups.get(page.pin.path) ?? [];
        if (group.length && (!samePin(group[0].pin, page.pin) || group[0].length !== page.length)) return;
        group.push(page);
        groups.set(page.pin.path, group);
      }
      const files: BatchSource[] = [];
      for (const group of groups.values()) {
        let end = 0;
        for (const page of group.sort((a, b) => a.offset - b.offset)) {
          if (page.offset > end) break;
          end = Math.max(end, page.end);
        }
        if (end === group[0].length) files.push(group[0].pin);
      }
      return batchEvidence('codemode', parent, { tool: 'codemode', callId: parent, files });
    } finally {
      this.start('');
    }
  }
}
