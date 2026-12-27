import type { Message } from '../shared';
import { isAppliedFileChange, type ChangeTurn } from './workbench-diff-model';

// The grouped card replaces only the duplicate presentations of a single,
// immutable receipt. Do not merge different versions by filename or time.
export function focusReceipt(turn: ChangeTurn): Message | undefined {
  if (!turn.number || turn.changes.length !== 1 || turn.proposals.length) return;
  const [entry] = turn.changes;
  if (
    !isAppliedFileChange(entry) ||
    entry.truncated ||
    !entry.id ||
    !['write', 'edit'].includes(entry.tool ?? '') ||
    !entry.afterHash ||
    entry.hash !== entry.afterHash ||
    entry.after === undefined ||
    !(entry.beforeHash === null || (entry.beforeHash && entry.before !== undefined))
  )
    return;
  return entry;
}
