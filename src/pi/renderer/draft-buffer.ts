import type { Bridge, DraftSave, DraftSnapshot, QueueItem, Session } from '../shared';
import type { WorkExecutionLink } from '../personal-board-contract';
import { DictationDraft } from './dictation-draft';

export const draftToken = (value: string) => value.startsWith('friend-attachment:');

export function draftScope(session: Session, link?: WorkExecutionLink) {
  return JSON.stringify([
    session.workspace,
    session.delegationRoot,
    session.branch,
    session.permission,
    session.archived,
    session.privateAssignmentHistory,
    link?.token,
  ]);
}

export interface PendingDraft {
  draftDictated?: true;
  text: string;
  revision: number;
  opId?: string;
  /** A new keystroke can race with an earlier, still unacknowledged save. */
  writing?: string;
}

export function pendingDraft(value: unknown): PendingDraft | undefined {
  if (typeof value === 'string') return { text: value, revision: 0 };
  const item = value as PendingDraft | null;
  if (item && typeof item.text === 'string' && Number.isSafeInteger(item.revision) && item.revision >= 0)
    return item;
}

/** Only a cache stamped by the exact in-flight operation can replace its unsaved prefix.
 * Do not search by content. Two different queued messages can have identical text. */
function mergedDraft(remote: DraftSnapshot, local?: PendingDraft) {
  if (local && remote.revision === local.revision + 1) {
    if (local.opId && local.opId === remote.opId && remote.appendAt !== undefined)
      return {text:[local.text, remote.draft.slice(remote.appendAt)].filter(Boolean).join('\n\n'),
        dictated:local.draftDictated===true || remote.draftDictated===true};
    if (local.writing && local.writing === remote.editId)return {text:local.text,dictated:local.draftDictated===true};
  }
  return local?.revision===remote.revision ? {text:local.text,dictated:local.draftDictated===true} :
    {text:remote.draft,dictated:remote.draftDictated===true};
}

export function mergeDraftCache(remote: DraftSnapshot, local?: PendingDraft) {
  return mergedDraft(remote,local).text;
}

export interface DraftNotice {
  restoring?: string;
  message?: string;
  missing?: number;
}

type BufferEvents = {
  dictations?: DictationDraft;
  cache: (local?: PendingDraft) => void;
  update: (text: string, state: DraftNotice, recovered?: DraftSnapshot) => void;
  error: (error: unknown) => void;
};

type DraftBridge = Pick<Bridge, 'saveDraft' | 'restoreDraft' | 'readDraft'>;

/** A session-local editor. The text stays editable while restore IPC is in flight.
 * Autosave is serialized with restore so an old debounce cannot overwrite a committed handoff. */
export class DraftBuffer {
  // Ephemeral editor state, scoped to this session and its current draft.
  // Never include it in the persisted draft or a send/restore operation.
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none'; scrollTop: number };
  private remote: DraftSnapshot;
  private readonly dictations:DictationDraft;
  private state: DraftNotice = {};
  private opId?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: { id: string; done: Promise<void> };
  private retain?: DraftSave['retain'];
  private closed = false;
  text: string;
  get restoring() {
    return !!this.opId;
  }

  constructor(
    private bridge: DraftBridge,
    readonly id: string,
    private events: BufferEvents,
    public link: WorkExecutionLink | undefined,
    remote: DraftSnapshot,
    local?: PendingDraft,
  ) {
    this.remote = remote;
    this.dictations=events.dictations ?? new DictationDraft();
    const merged=mergedDraft(remote,local);
    this.text=merged.text;
    if(merged.dictated && !this.dictations.active)this.dictations.flagRestored();
    this.apply(remote, this.text, remote.opId ? '已取回到草稿' : undefined);
  }

  static async open(
    bridge: DraftBridge,
    session: Session,
    events: BufferEvents,
    link: WorkExecutionLink | undefined,
    local?: PendingDraft,
  ) {
    const current: DraftSnapshot = session.restoredDraft
      ? await bridge.readDraft(session.id, undefined, link)
      : {
          status: 'current',
          revision: session.draftRevision ?? 0,
          draft: session.draft ?? '',
          draftDictated:session.draftDictated,
          editId: session.draftEditId,
          attachments: [],
          missing: 0,
        };
    return () => new DraftBuffer(bridge, session.id, events, link, current, local);
  }

  private source() {
    return this.dictations.active ? {draftDictated:true as const} : {};
  }

  private cache() {
    this.events.cache({
      text: this.text,
      ...this.source(),
      revision: this.remote.revision,
      opId: this.opId,
      writing: this.writing?.id,
    });
  }

  private apply(remote: DraftSnapshot, text: string, message?: string) {
    this.remote = remote;
    if (text !== this.text) this.selection = undefined;
    this.text = text;
    this.retain = remote.opId ? { attachments: remote.attachments, quote: !!remote.replyTo } : undefined;
    this.dictations.edit(text);
    const dirty = text !== remote.draft || this.dictations.active!==(remote.draftDictated===true);
    this.state = {
      message: dirty && message ? '已取回并合并刚输入的内容，请核对后再发送。' : message,
      missing: remote.missing,
    };
    this.events.update(text, this.state, remote);
    if (dirty) this.schedule();
    else this.events.cache();
  }

  private schedule() {
    this.cache();
    clearTimeout(this.timer);
    if (!this.opId) this.timer = setTimeout(() => void this.flush().catch(this.events.error), 180);
  }

  edit(text: string) {
    this.dictations.edit(text);
    if (text !== this.text) this.selection = undefined;
    this.text = text;
    if (!this.opId) this.state = { missing: this.state.missing };
    this.events.update(text, this.state);
    this.schedule();
  }

  /** Revocations in the composer must also drop the SQLite references, without touching picker grants. */
  retainMaterials(paths: readonly string[], quote: boolean, clearMissing = false) {
    if (!this.retain || this.opId) return;
    const attachments = this.retain.attachments.filter((token) => paths.includes(token));
    const keepQuote = this.retain.quote && quote;
    if (
      !clearMissing &&
      keepQuote === this.retain.quote &&
      attachments.length === this.retain.attachments.length
    )
      return;
    this.retain = { attachments, quote: keepQuote, clearMissing: clearMissing || this.retain.clearMissing };
    if (clearMissing) this.state = { ...this.state, missing: 0 };
    this.events.update(this.text, this.state);
    this.schedule();
    void this.flush().catch(this.events.error);
  }

  private conflict(remote: DraftSnapshot) {
    if(remote.draftDictated===true)this.dictations.flagRestored();
    const text =
      this.text === this.remote.draft
        ? remote.draft
        : this.text === remote.draft
          ? this.text
          : [this.text, remote.draft].filter(Boolean).join('\n\n');
    this.apply(remote, text);
    this.state = { ...this.state, message: '草稿已变化，已保留现有内容。请核对后再取回。' };
    this.events.update(this.text, this.state);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.closed || this.opId) return;
    if (this.writing) {
      await this.writing.done;
      return this.flush();
    }
    const input: DraftSave = {
      revision: this.remote.revision,
      draft: this.text,
      ...this.source(),
      editId: crypto.randomUUID(),
      retain: this.retain,
    };
    const done = this.bridge
      .saveDraft(this.id, input, this.link)
      .then((result) => {
        if (this.closed) return;
        if (result.status === 'conflict') return this.conflict(result);
        this.remote = result;
        if (this.retain && this.retain === input.retain) {
          const changed =
            result.missing !== this.state.missing ||
            !!result.replyTo !== this.retain.quote ||
            result.attachments.length !== this.retain.attachments.length;
          this.retain = result.opId
            ? { attachments: result.attachments, quote: !!result.replyTo }
            : undefined;
          if (changed) {
            this.state = { ...this.state, missing: result.missing };
            this.events.update(this.text, this.state, result);
          }
        }
        if (this.text === input.draft && this.dictations.active===(input.draftDictated===true) && !this.opId) this.events.cache();
        else this.cache();
      })
      .finally(() => {
        this.writing = undefined;
      });
    this.writing = { id: input.editId, done };
    this.cache();
    return done;
  }

  async restore(item: QueueItem) {
    if (this.closed || this.opId || item.resumedQuestion) return;
    clearTimeout(this.timer);
    this.opId = crypto.randomUUID();
    this.state = { ...this.state, restoring: item.id, message: '正在取回，请稍候。' };
    this.events.update(this.text, this.state);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.writing?.done;
      if (this.closed) return;
      const opId = this.opId;
      const input = {
        opId,
        requestId: item.id,
        queueRevision: item.revision ?? 0,
        ...(item.status === 'queued' && { withdraw: true as const }),
        draftRevision: this.remote.revision,
        draft: this.text,
        ...this.source(),
      };
      this.cache();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('取回结果待核对。')), item.status === 'queued' ? 38000 : 8000);
      });
      const result = await Promise.race([this.bridge.restoreDraft(this.id, input, this.link), timeout]).catch(
        async (error) => {
          // No blind retry. A disconnected renderer may not have received the committed reply.
          const receipt = await this.bridge.readDraft(this.id, opId, this.link);
          if (receipt.status === 'unknown') throw error;
          return receipt;
        },
      );
      if (this.closed) return;
      this.opId = undefined;
      if (result.status !== 'restored' || result.opId !== opId) return this.conflict(result);
      const merged = mergeDraftCache(result, { text: this.text, revision: input.draftRevision, opId });
      if(result.draftDictated===true && !this.dictations.active)this.dictations.flagRestored();
      this.apply(result, merged, '已取回到草稿');
    } catch (error) {
      if (this.closed) return;
      this.opId = undefined;
      this.state = {
        ...this.state,
        restoring: undefined,
        message: '取回结果待核对，请检查草稿与待处理消息。',
      };
      this.events.update(this.text, this.state);
      if (this.text !== this.remote.draft) this.schedule();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    this.selection = undefined;
    this.closed = true;
    clearTimeout(this.timer);
  }
}
