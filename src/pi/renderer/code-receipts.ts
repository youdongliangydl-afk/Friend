import type { CodeLocation } from '../../renderer/markdown-location';
import { safeReadTargetPath, type Message } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';

// Only the last applied version of each file before this reply can be the one
// reportedFile() will open. Never look ahead to writes in a different turn.
export function replySources(messages: Message[]) {
  const sources = new Map<string, Message[]>();
  const files = new Map<string, Message>();
  for (const message of messages) {
    if (message.role === 'user') files.clear();
    else if (isAppliedFileChange(message)) files.set(message.file, message);
    else if (message.role === 'assistant' && !message.priorWorkspace && message.text.includes('```') &&
      files.size > 0 && files.size <= 32) {
      sources.set(message.id, [...files.values()]);
    }
  }
  return sources;
}

const normalize = (text: string) => text.replace(/\r\n?/g, '\n');

export function matchSnippet(source: string, receipts: Message[]): CodeLocation | undefined {
  // Match complete lines only. Short generic fragments, repeated blocks and
  // missing snapshots are not evidence for an original file or a line number.
  if (source.length > 256 * 1024 || source.trim().length < 12) return;
  const snippet = '\n' + normalize(source).replace(/\n$/, '') + '\n';
  let match: CodeLocation | undefined;
  for (const { file, before, after } of receipts) {
    if (!safeReadTargetPath(file) || after === undefined || after.length > 512 * 1024) return;
    const body = '\n' + normalize(after) + '\n';
    const offset = body.indexOf(snippet);
    if (offset < 0) continue;
    if (match || body.indexOf(snippet, offset + 1) >= 0) return;
    const first = body.slice(0, offset).split('\n').length;
    const lines = snippet.slice(1, -1).split('\n');
    match = { path: file, first, last: first + lines.length - 1 };
    if (before && before.length <= 512 * 1024) {
      const old = normalize(before).split('\n');
      const diff = lines.findIndex((line, index) => line !== old[first - 1 + index]);
      if (diff >= 0) match.focus = first + diff;
    }
  }
  return match;
}
