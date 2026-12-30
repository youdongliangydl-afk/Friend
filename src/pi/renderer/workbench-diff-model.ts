import { diffChars, diffLines, type ChangeObject } from 'diff';
import type { Message } from '../shared';

export interface ChangeTurn {
  id: string;
  number: number;
  changes: Message[];
  proposals: Message[];
}

/** Messages from before a workspace switch belong to the original project snapshot. */
export function isPriorWorkspaceMessage(message: Message): boolean {
  return message.priorWorkspace === true;
}

function isAppliedReceipt(message: Message) {
  return (
    message.role === 'tool' &&
    !!message.file &&
    message.applied === true &&
    !message.error &&
    !message.running &&
    (!message.outcome || message.outcome === 'ok')
  );
}

/** A finished native tool receipt is the evidence of an applied write. Receipts from
 * the previous working directory are snapshots only, never current project changes. */
export function isAppliedFileChange(message: Message): message is Message & { file: string } {
  return isAppliedReceipt(message) && !isPriorWorkspaceMessage(message);
}

/** An applied receipt from the previous working directory, readable as content only. */
export function isPriorFileSnapshot(message: Message): message is Message & { file: string } {
  return isPriorWorkspaceMessage(message) && isAppliedReceipt(message);
}

export function changedFiles(changes: Message[]) {
  const files = new Map<string, Message[]>();
  for (const message of changes) {
    if (!isAppliedFileChange(message)) continue;
    const versions = files.get(message.file) ?? [];
    if (versions.some((version) => version.id === message.id)) continue;
    versions.push(message);
    files.set(message.file, versions);
  }
  return files;
}

// Native Pi messages arrive in transcript order. Start a turn at a real user message,
// including an empty latest turn with no writes. Do not infer a turn from tool timestamps.
export function changeTurns(messages: Message[]): ChangeTurn[] {
  const turns: ChangeTurn[] = [];
  let turn: ChangeTurn = { id: 'initial', number: 0, changes: [], proposals: [] };
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role === 'user') {
      if (turn.number || turn.changes.length || turn.proposals.length) turns.push(turn);
      turn = { id: message.id, number: turn.number + 1, changes: [], proposals: [] };
    } else if (isAppliedFileChange(message)) {
      if (!seen.has(message.id)) {
        turn.changes.push(message);
        seen.add(message.id);
      }
    } else if (
      message.role === 'tool' &&
      message.file &&
      !isPriorWorkspaceMessage(message) &&
      (message.before !== undefined || message.after !== undefined)
    ) {
      turn.proposals.push(message);
    }
  }
  if (turn.number || turn.changes.length || turn.proposals.length) turns.push(turn);
  return turns.reverse();
}

export type SnapshotDiff = {
  plus: number;
  minus: number;
  parts: ChangeObject<string>[];
};
export type DiffUnavailable = { reason: string };
export type DiffResult = SnapshotDiff | DiffUnavailable;

export function compareSnapshot(message: Pick<Message, 'before' | 'after' | 'beforeHash'>): DiffResult {
  const before = message.before ?? (message.beforeHash === null ? '' : undefined);
  const after = message.after;
  if (before === undefined || after === undefined) return { reason: '缺少变更前或变更后快照' };
  if (before.length + after.length > 400_000) return { reason: '文件较大，暂不计算行差异' };
  const parts = diffLines(before, after, { maxEditLength: 1000, timeout: 25 });
  if (!parts) return { reason: '差异过大，暂不计算行差异' };
  let plus = 0;
  let minus = 0;
  for (const part of parts) {
    if (part.added) plus += part.count;
    if (part.removed) minus += part.count;
  }
  return { plus, minus, parts };
}

export interface DiffLine {
  number: number;
  text: string;
  newline: boolean;
  spans?: { text: string; changed: boolean }[];
}
export type DiffRow =
  | { kind: 'context' | 'change'; before?: DiffLine; after?: DiffLine }
  | { kind: 'gap'; count: number }
  | { kind: 'limit' };

/** Visible hunks begin at the first contiguous changed row in either layout. */
export function diffHunkStarts(rows: DiffRow[]): number[] {
  return rows.flatMap((row, index) =>
    row.kind === 'change' && rows[index - 1]?.kind !== 'change' ? [index] : [],
  );
}

function splitLines(part: ChangeObject<string>) {
  const chunks = part.value.split('\n');
  const trailingNewline = chunks.at(-1) === '';
  if (trailingNewline) chunks.pop();
  return {
    count: chunks.length,
    at(i: number, start: number): DiffLine {
      return { number: start + i, text: chunks[i], newline: i < chunks.length - 1 || trailingNewline };
    },
  };
}

// Pair removed/added lines within each contiguous edit for side-by-side comparison.
// Character alignment has a separate budget because a replacement may be a minified line.
function highlightPair(before: DiffLine, after: DiffLine) {
  if (before.text.length + after.text.length > 1600) return;
  const parts = diffChars(before.text, after.text, { maxEditLength: 160, timeout: 2 });
  if (!parts) return;
  before.spans = parts.filter((p) => !p.added).map((p) => ({ text: p.value, changed: !!p.removed }));
  after.spans = parts.filter((p) => !p.removed).map((p) => ({ text: p.value, changed: !!p.added }));
}

export function diffRows({ parts }: SnapshotDiff, full = false): DiffRow[] {
  let oldNumber = 1;
  let newNumber = 1;
  const rows: DiffRow[] = [];
  const maxRows = 200;
  let inlineBudget = 40;
  let truncated = false;
  for (let i = 0; i < parts.length; i++) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const part = parts[i];
    if (!part.added && !part.removed) {
      const context = splitLines(part);
      const count = context.count;
      const first = full ? count : Math.min(2, count);
      const lastStart = Math.max(first, count - 2);
      for (let j = 0; j < count; j++) {
        if (j === first && j < lastStart) {
          rows.push({ kind: 'gap', count: lastStart - first });
          j = lastStart - 1;
        } else {
          const line = context.at(j, oldNumber);
          rows.push({ kind: 'context', before: line, after: { ...line, number: newNumber + j } });
        }
      }
      oldNumber += count;
      newNumber += count;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    // Accumulate the whole hunk so removals and additions align even if the diff library
    // emits them in a different order.
    for (; i < parts.length && (parts[i].removed || parts[i].added); i++) {
      const edit = parts[i];
      const batch = splitLines(edit);
      const output = edit.removed ? removed : added;
      const start = edit.removed ? oldNumber : newNumber;
      const limit = Math.min(batch.count, maxRows - output.length);
      for (let j = 0; j < limit; j++) output.push(batch.at(j, start));
      if (limit < batch.count) truncated = true;
      if (edit.removed) oldNumber += batch.count;
      else newNumber += batch.count;
    }
    i--;
    const count = Math.max(removed.length, added.length);
    if (rows.length + count > maxRows) truncated = true;
    for (let j = 0; j < count && rows.length < maxRows; j++) {
      const before = removed[j];
      const after = added[j];
      if (before && after && inlineBudget > 0) {
        inlineBudget--;
        highlightPair(before, after);
      }
      rows.push({ kind: 'change', before, after });
    }
  }
  if (truncated || rows.length > maxRows) return [...rows.slice(0, maxRows), { kind: 'limit' }];
  return rows;
}

export interface ChangeTreeNode {
  path: string;
  name: string;
  file: boolean;
  children: ChangeTreeNode[];
}
export function changeTree(paths: string[]): ChangeTreeNode[] {
  const roots: ChangeTreeNode[] = [];
  const nodes = new Map<string, ChangeTreeNode>();
  for (const path of new Set(paths)) {
    const segments = path.split('/');
    let children = roots;
    let prefix = '';
    for (let i = 0; i < segments.length; i++) {
      const name = segments[i];
      const file = i === segments.length - 1;
      const key = prefix + name + (file ? '' : '/');
      let node = nodes.get(key);
      if (!node) {
        node = { path: key, name: name || '/', file, children: [] };
        nodes.set(key, node);
        children.push(node);
      }
      children = node.children;
      prefix = key;
    }
  }
  return roots;
}
