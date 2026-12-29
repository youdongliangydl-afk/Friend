import { ComputerStopUnknown } from './computer-launch';
import type { MacReceipts } from './mac-receipts';

const notes = 'com.apple.Notes';
type Path = { account: string; folder: string; title: string };
export type MacNoteArgs = {
  action: 'append' | 'check'; bundleId: string; account?: string; folder?: string; title: string; text: string;
};
type Payload = Record<string, unknown>;
type Host = {
  owner: string;
  request: string;
  args: Payload;
  target: { pid: number; bundleId: string; window: string };
  writes: MacReceipts;
  signal: AbortSignal;
  guard: () => void;
  native: (action: 'noteInspect' | 'noteAppend', args: Payload) => Promise<Payload>;
  prepare: () => Promise<{ marker: number; freefall: string }>;
};
type Result = {
  ok: boolean;
  verified: boolean;
  state: 'choose' | 'changed' | 'unknown' | 'observed' | 'notFound' | 'rejected' | 'unchecked';
  next: string;
  candidates?: Path[];
  receiptId?: string;
};

function label(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value && value.length <= 120 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

export function validateMacNote(args: Payload): MacNoteArgs {
  const fields = ['action', 'bundleId', 'account', 'folder', 'title', 'text'];
  if (!args || typeof args !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Reflect.ownKeys(args).some(key => typeof key !== 'string' || !fields.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key)!, 'value'))) throw Error('笔记参数无效。');
  const { action, bundleId, account, folder, title, text } = args;
  if ((action !== 'append' && action !== 'check') || typeof bundleId !== 'string' || bundleId.length > 255 ||
      !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(bundleId) || !label(title) ||
      (account !== undefined && !label(account)) || (folder !== undefined && !label(folder)) ||
      (bundleId !== notes && (account !== undefined || folder !== undefined)) ||
      typeof text !== 'string' || !text.trim() || text.length > 4000 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', '')))
    throw Error('请核对目标应用、笔记位置和待追加的完整文字。');
  // Discovery must never become a write when there happens to be just one hit.
  return { action: bundleId === notes && (!account || !folder) ? 'check' : action,
    bundleId, title, text, ...(account && { account }), ...(folder && { folder }) };
}

const stopped = (state: Exclude<Result['state'], 'observed'>, next: string): Result =>
  ({ ok: false, verified: false, state, next });
const changed = () => stopped('changed', '本次未追加。窗口、笔记或原文无法核实，请本人选中原笔记后重新确认。');
const unknown = (receiptId: string): Result => ({
  ...stopped('unknown', '尚未核实原笔记的追加结果。只可重新授权核对原记录，不要重复写入。'), receiptId,
});
const observed = (receiptId: string, recovery: boolean): Result => ({
  ok: true, verified: true, state: 'observed', receiptId,
  next: recovery ? '已核对原记录，原文与末尾追加内容一致。本次没有再写。'
    : '已读回同一笔记，原文保留，末尾完整追加一次。仅核实窗口内容，未核实磁盘或云端保存。',
});

type Candidate = Path & { selected: boolean; targetId: string; element?: string; originalHash?: string;
  endsInNewline?: boolean; empty?: boolean; expectedHash?: string; alreadyAppended?: boolean };
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pathOf = ({ account, folder, title }: Path): Path => ({ account, folder, title });

function locate(reply: Payload, args: MacNoteArgs, target: Host['target']): Candidate | Result {
  if (reply.pid !== target.pid || reply.bundleId !== target.bundleId || reply.window !== target.window ||
      !Array.isArray(reply.notes) || reply.notes.length > 500 || reply.interrupted || reply.foregroundBlocked)
    return changed();
  const candidates = reply.notes as Candidate[];
  if (!candidates.every(item => item && typeof item === 'object' && !('state' in item) &&
      label(item.title) && typeof item.selected === 'boolean' &&
      (args.bundleId === notes ? label(item.account) && label(item.folder) : item.account === '' && item.folder === '')) ||
      candidates.filter(item => item.selected).length > 1) return changed();
  const partial = args.bundleId === notes && (!args.account || !args.folder);
  const matches = candidates.filter(item =>
    (item.title === args.title || (partial && !args.folder && item.folder + item.title === args.title)) &&
    (!args.account || item.account === args.account) && (!args.folder || item.folder === args.folder));
  if (!matches.length) return stopped('notFound', '当前窗口中未核实指定笔记，本次未追加。请本人打开目标并选中原笔记。');
  if (partial || matches.length !== 1) {
    return { ...stopped('choose', partial ? '仅列出当前可核实的位置。请本人确认账户、文件夹和标题，再单独核准追加或核对。本次未写入。'
      : '同一位置存在多份同名文稿。请本人先区分目标，没有追加。'), candidates: matches.slice(0, 12).map(pathOf) };
  }
  const match = matches[0];
  if (!match.selected || typeof match.targetId !== 'string' || !match.targetId ||
      !hash(match.originalHash) || !match.element || typeof match.element !== 'string' ||
      typeof match.empty !== 'boolean' || typeof match.endsInNewline !== 'boolean') return changed();
  return match;
}

/** The caller owns the single-use grant and the foreground lease. Never return
 * document text, element tokens, or hashes to the model. */
export async function runMacNote(host: Host): Promise<Result> {
  const { owner, request, writes, signal } = host;
  const args = validateMacNote(host.args);
  const { pid, bundleId, window } = host.target;
  const target = { pid, bundleId, window };
  if (!owner || !request || bundleId !== args.bundleId || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof window !== 'string' || !window) return changed();
  const guard = () => { signal.throwIfAborted(); host.guard(); };
  const inspect = async (text?: string) => {
    guard();
    const reply = await host.native('noteInspect', {
      ...target, title: args.title, ...(args.account && { account: args.account }),
      ...(args.folder && { folder: args.folder }), ...(text !== undefined && { text }),
    });
    guard();
    return locate(reply, args, target);
  };
  const initial = await inspect();
  if ('state' in initial) return initial;
  const path = pathOf(initial);
  const { targetId, element, originalHash } = initial;
  const note = { ...path, targetId, bundleId, text: args.text };
  const prior = writes.noteReceipt(owner, note);
  if (prior) {
    // An unknown write requires an explicitly read-only follow-up. Even the
    // original command repeated with a new request id can never re-submit.
    if (prior.expected !== originalHash || (prior.status !== 'observed' && args.action !== 'check'))
      return unknown(prior.id);
    guard();
    if (prior.status !== 'observed') writes.finish(prior.id, 'observed');
    return observed(prior.id, true);
  }
  if (args.action === 'check') return stopped('unchecked', '没有与原目标和内容一致的追加记录。本次只读，没有写入。');

  guard();
  const { marker, freefall } = await host.prepare();
  guard();
  if (!Number.isSafeInteger(marker) || marker <= 0 || !freefall) return changed();
  const text = (initial.empty || initial.endsInNewline || args.text.startsWith('\n') ? '' : '\n') + args.text;
  const before = await inspect(text);
  if ('state' in before || before.targetId !== targetId || before.originalHash !== originalHash ||
      before.element !== element || !hash(before.expectedHash) || before.expectedHash === originalHash)
    return changed();
  if (before.alreadyAppended === true)
    return stopped('unchecked', '末尾已有相同内容，未重复追加。请本人核对已有记录。');
  if (before.alreadyAppended !== false) return changed();
  guard();
  const id = writes.beginNote(owner, request, note, before.expectedHash);
  try {
    guard();
    const result = await host.native('noteAppend', { ...target, ...path, targetId, element, originalHash, text, marker, freefall });
    guard();
    if (result.rejected === true && result.notPosted === true && !result.ok && !result.events) {
      writes.finish(id, 'rejected');
      return stopped('rejected', '输入前已停止，未追加。请核对当前目标及权限。');
    }
    if (result.ok === true && result.route === 'foreground-ax-append' && result.freefall === freefall &&
        result.dryRun === false && result.events === 1 && result.windowVerified === true &&
        !result.interrupted && !result.foregroundBlocked && !result.notPosted && !result.rejected) {
      const after = await inspect();
      if (!('state' in after) && after.targetId === targetId && after.originalHash === before.expectedHash) {
        guard();
        writes.finish(id, 'observed');
        return observed(id, false);
      }
    }
  } catch (error) {
    writes.finish(id, 'uncertain');
    if (error instanceof ComputerStopUnknown) throw error;
    guard();
    return unknown(id);
  }
  writes.finish(id, 'uncertain');
  return unknown(id);
}
