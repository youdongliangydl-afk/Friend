import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { parseCheckpoint } from './ptc-receipt';
import { displayMessage } from './engine-history';
import { safeReadTargetPath } from './shared';

const stale = '无法核对本轮的批处理回执，请回到原会话查看。';

// Only the active Pi branch is authoritative. A renderer cannot supply a new
// field, literal or file path through this read-only shortcut.
export function retryCheckpointArgs(
  branch: readonly SessionEntry[],
  entryId: string,
  selected: string[],
  prior: readonly string[] = [],
) {
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    selected.length > 64 ||
    new Set(selected).size !== selected.length ||
    !selected.every((path) => safeReadTargetPath(path) && path.length <= 1000 && path !== '(不安全路径)')
  )
    throw Error(stale);
  const index = branch.findIndex((entry) => entry.id === entryId);
  const entry = branch[index];
  if (index < 1 || !entry || entry.type !== 'message' || prior.includes(entry.id)) throw Error(stale);
  const receipt = displayMessage(entry);
  if (
    receipt?.role !== 'tool' ||
    receipt.tool !== 'ptc_checkpoint' ||
    !receipt.callId ||
    receipt.error ||
    receipt.truncated ||
    receipt.running ||
    receipt.failureKind
  )
    throw Error(stale);
  const result = parseCheckpoint(receipt);
  if (!result?.failed) throw Error(stale);
  for (let i = index - 1; i >= 0; i--) {
    const step = branch[i];
    if (step.type !== 'message') continue;
    const m = step.message;
    if (m.role === 'toolResult') continue;
    if (m.role !== 'assistant' || prior.includes(step.id)) break;
    const matching = m.content.filter((c) => c.type === 'toolCall' && c.id === receipt.callId);
    const call = matching[0];
    if (matching.length !== 1 || call?.type !== 'toolCall' || call.name !== 'ptc_checkpoint') break;
    const args = call.arguments;
    if (!args || !Array.isArray(args.paths) || args.paths.length !== result.items.length) break;
    const wanted = new Set(selected);
    const paths = args.paths.filter(
      (path, j) => wanted.has(path) && result.items[j]?.path === path && result.items[j]?.ok === false,
    );
    if (paths.length !== wanted.size || new Set(paths).size !== wanted.size) break;
    return { ...args, paths };
  }
  throw Error(stale);
}
