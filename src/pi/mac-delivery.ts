import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { inquiryOnly } from './delivery-change';
import type { PersonalBoardActivity } from './personal-board-contract';
import type { Message } from './shared';
import type { VoiceDispatch } from './voice-intent';

export type MacDeliveryBinding = { ownerId: string; requestId: string; matterId?: string; taskId?: string };
type Envelope = { recipient: string; subject: string; body: string };
type DeliveryIntent = 'draft' | 'simulate';
type DeliveryState = 'draft' | 'review' | 'sending' | 'sent' | 'unknown' | 'cancelled';
type EndReason = 'rejected' | 'stopped' | 'expired' | 'interrupted' | 'duplicate' | 'unchecked';
type Draft = Omit<MacDeliveryBinding, 'matterId' | 'taskId'> & {
  id: string;
  matterId: string | null;
  taskId: string | null;
  version: string;
  stamp: string;
  content: string;
  state: DeliveryState;
  intent: DeliveryIntent;
  entryId: string | null;
  reason: EndReason | null;
  standalone: number;
  receiptAt: number | null;
  updated: number;
};
type InboxReceipt = { id: string; received: number };

export type MacDeliveryView = Envelope & {
  draftId: string;
  version: string;
  requestId: string;
  matterId?: string;
  taskId?: string;
  state: Exclude<DeliveryState, 'sending'>;
  intent: DeliveryIntent;
  reason?: EndReason;
  missingReceiptTime?: true;
  updated: number;
  simulated: true;
  externalSent: false;
  reportId?: string;
  receipt?: InboxReceipt;
};

type DecisionResponse =
  | { kind: 'choice'; choiceId: string }
  | { kind: 'reject' }
  | { kind: 'supplement'; text: string };
export interface MacDeliveryDecisions {
  publish(input: {
    ownerId: string;
    matterId?: string;
    key: string;
    title: string;
    detail: string;
    choices: { id: string; label: string }[];
    allowReject: boolean;
    initialState?: 'uncertain';
    current: () => boolean;
    resolve: (response: DecisionResponse) => void | 'uncertain';
    reconcile: () => 'resolved' | 'uncertain';
    stopChecking: () => void;
  }): { id: string; token: string } | undefined;
}

function contentVersion(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

const endLabels: Record<EndReason, string> = {
  rejected: '已拒绝模拟投递',
  stopped: '已停止模拟投递',
  expired: '原要求或授权已失效',
  interrupted: '提交审核前中断',
  duplicate: '已拦截重复投递',
  unchecked: '已结束核对，模拟投递结果不明',
};

const missingReceiptNote = '未单独保存原收件时间，无法核实模拟收件结果。同一内容不会重发。';

export function localDeliveryActivity(view: MacDeliveryView): PersonalBoardActivity {
  const { state, reason, subject, recipient, body, version, receipt, taskId, reportId, updated } = view;
  const saved = view.intent === 'draft';
  const label = view.missingReceiptTime ? '原模拟收件回执无法核实' : reason ? endLabels[reason] : {
    draft: saved ? '本地草稿已保存' : '已保存草稿，尚未提交审核',
    review: '等待核对模拟投递', sent: '模拟收件箱已回执',
    unknown: '模拟投递结果待核对', cancelled: '本地代办已取消',
  }[state];
  const note = view.missingReceiptTime ? missingReceiptNote
    : reason === 'duplicate' ? '本次未投递。请核对此前相同内容的记录。'
    : reason === 'unchecked' ? '未能核实收件，已停止等待。同一内容不会重发。'
    : state === 'unknown' && reason === 'expired' ? '原要求或授权已变化，无法核实收件。不会重发。'
    : state === 'unknown' ? '尚未核实收件。可在「待我处理」核对结果或结束等待，不会重发。'
    : state === 'review' ? '尚未投递。请在「待我处理」核对全文后决定。拒绝将保留草稿。'
    : state === 'sent' ? '已核实模拟收件人、主题和正文与本版草稿一致。'
    : state === 'cancelled' ? '本次未投递，草稿保留在本地。如需继续，请按当前要求重新交办。'
    : '仅保存于本机，未投递。';
  return {
    state: state === 'unknown' && reason ? 'unchecked' : state, label, at: updated, detail: subject, reportId,
    local: { intent: view.intent, taskId, recipient, body, version, receipt, note },
  };
}

function keys(args: Record<string, unknown>, allowed: string[]) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !allowed.includes(key))) throw Error('本地代办参数无效。');
}

function localAddress(recipient: unknown): recipient is string {
  return typeof recipient === 'string' && recipient.length <= 254 &&
    /^[a-z\d][a-z\d._+-]{0,63}@[a-z\d](?:[a-z\d.-]*[a-z\d])?\.invalid$/i.test(recipient) &&
    !recipient.includes('..');
}

function envelope(args: Record<string, unknown>): Envelope {
  keys(args, ['recipient', 'subject', 'body']);
  const { recipient, subject, body } = args;
  if (!localAddress(recipient)) throw Error('请提供 .invalid 结尾的模拟收件地址。');
  if (typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\x00-\x1f\x7f]/.test(subject) ||
      typeof body !== 'string' || !body.trim() || body.length > 4000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(body))
    throw Error('请提供不超过 200 字的主题和不超过 4000 字的正文。');
  return { recipient: recipient.toLowerCase(), subject, body };
}

// The model chooses between drafting and simulation. The local-only tool
// must still target the one address actually supplied in the current turn.
export function voiceDeliveryIntent(input: string | undefined, dispatch: VoiceDispatch | undefined,
  recipient?: unknown): DeliveryIntent | undefined {
  if (!input || !dispatch || dispatch.kind === 'query' || dispatch.route !== 'localDelivery' || !dispatch.args) return;
  const { op, recipient: target } = dispatch.args;
  if ((op !== 'simulate' && op !== 'draft') || !localAddress(target) ||
      Object.keys(dispatch.args).some(key => key !== 'op' && key !== 'recipient') ||
      (recipient !== undefined && (!localAddress(recipient) || recipient.toLowerCase() !== target.toLowerCase()))) return;
  const addresses = input.replace(/```[\s\S]*?(?:```|$)/gu, '').replace(/^\s*>.*$/gmu, '')
    .match(/[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.\-]+/gi);
  if (addresses?.length === 1 && addresses[0].replace(/\.$/, '').toLowerCase() === target.toLowerCase()) return op;
}

export function deliveryIntent(input: string | undefined, recipient?: unknown): DeliveryIntent | undefined {
  const authored = input?.replace(/```[\s\S]*?(?:```|$)/gu, '').replace(/^\s*>.*$/gmu, '');
  const addressPattern = /[a-z\d._+\-]+@[a-z\d.\-]+/gi;
  const addresses = authored?.match(addressPattern) ?? [];
  if (!authored || !addresses.some(address => {
    const normalized = address.replace(/\.$/, '').toLowerCase();
    return normalized.endsWith('.invalid') && (recipient === undefined ||
      typeof recipient === 'string' && normalized === recipient.toLowerCase());
  })) return;
  // Preserve the question mark for inquiryOnly. A lookup may mention both
  // a local action and its recipient without requesting another draft.
  const parts = authored.replace(addressPattern, ' ').split(/[。！；，,;\n]|(?<=[?？])/u);
  const intent = (marker: RegExp) => {
    let requested = false;
    for (const part of parts) {
      const match = marker.exec(part);
      if (!match || /^\s*(?:引用|示例|例如|比如|上次(?:说|提过)|(?:主题|正文|内容|原文)\s*(?:是|为|[:：])|if\b|for example\b)/iu.test(part)) continue;
      const prefix = part.slice(0, match.index);
      if (/(?:不要|别|不用|不必|禁止|取消|停止|无需|不再|do not\b|don['’]t\b|never\b|without\b)\s*(?:再|进行|直接|执行|做|提交|使用|保存|use|send|save|prepare)?\s*$/iu.test(prefix))
        return false;
      if (inquiryOnly(part) || /(?:请问|是否|如何|怎么|为什么|是什么|how (?:can|do|would)\b|what is\b)/iu.test(prefix) ||
          /^\s*(?:的)?(?:回执|是否|状态|结果|收件记录)/u.test(part.slice(match.index + match[0].length))) continue;
      const lookup = /(?:核对|核实|复核|查[看询收阅]|查一下|只查|检查|回读|读取|\b(?:check|verify|read|show|review|look up|status of)\b)/iu;
      if (lookup.test(prefix) && !/(?:后|并|再|接着|\bthen\b)\s*(?:[为给向]\s*)?(?:写|保存|创建|准备|交给|发送到|save|send to)?\s*(?:一份|a)?\s*$/iu.test(prefix)) continue;
      requested = true;
    }
    return requested;
  };
  if (intent(/模拟(?:发送|收件箱|投递)|\bmock inbox\b/i)) return 'simulate';
  if (intent(/本[地机]草稿|\blocal draft\b/i)) return 'draft';
}

function draftReference(args: Record<string, unknown>, versioned: boolean) {
  keys(args, versioned ? ['draftId', 'version'] : ['draftId']);
  if (typeof args.draftId !== 'string' || !/^[0-9a-f-]{36}$/.test(args.draftId) ||
      (versioned && (typeof args.version !== 'string' || !/^[0-9a-f]{64}$/.test(args.version))))
    throw Error('请使用本地草稿回执中的标识和版本。');
  return { id: args.draftId, version: args.version };
}

const missingReceipt = `state='sent' AND receiptAt IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM mac_simulated_inbox AS inbox WHERE inbox.id=mac_delivery_drafts.id
    AND inbox.ownerId=mac_delivery_drafts.ownerId AND inbox.version=mac_delivery_drafts.version
    AND inbox.content=mac_delivery_drafts.content
    AND inbox.received=mac_delivery_drafts.receiptAt
)`;

/** Writes only Friend's local data. The simulation's inbox is an independent read-back of the send. */
export class MacDelivery {
  private decisions?: MacDeliveryDecisions;
  private readonly interrupted: Set<string>;
  private readonly receiptChecks = new Map<string, { ownerId: string; key: string }>();
  private refreshing = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly hooks: {
      stamp: (binding: MacDeliveryBinding) => string | undefined;
      visible: (binding: MacDeliveryBinding) => boolean;
      changed: () => void;
      context?: (binding: MacDeliveryBinding) => { title: string; standalone: boolean };
      handlingFinished?: (binding: MacDeliveryBinding) => void;
    },
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS mac_request_links(
      ownerId TEXT NOT NULL, requestId TEXT NOT NULL, matterId TEXT NOT NULL, taskId TEXT,
      PRIMARY KEY(ownerId,requestId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mac_delivery_drafts(
      id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, requestId TEXT NOT NULL, matterId TEXT, taskId TEXT,
      version TEXT NOT NULL, stamp TEXT NOT NULL, content TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('draft','review','sending','sent','unknown','cancelled')),
      intent TEXT NOT NULL CHECK(intent IN ('draft','simulate')), entryId TEXT,
      updated INTEGER NOT NULL, reason TEXT, standalone INTEGER NOT NULL DEFAULT 0, receiptAt INTEGER, UNIQUE(ownerId,requestId)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS mac_delivery_once ON mac_delivery_drafts(ownerId,ifnull(matterId,''),version)
      WHERE state IN ('review','sending','sent','unknown');
    CREATE TABLE IF NOT EXISTS mac_simulated_inbox(
      id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL, received INTEGER NOT NULL
    ) STRICT;`);
    const columns = db.prepare('PRAGMA table_info(mac_delivery_drafts)').all().map(row => row.name);
    if (!columns.includes('reason')) db.exec('ALTER TABLE mac_delivery_drafts ADD COLUMN reason TEXT');
    if (!columns.includes('standalone'))
      db.exec('ALTER TABLE mac_delivery_drafts ADD COLUMN standalone INTEGER NOT NULL DEFAULT 0');
    // Older sent rows have no independent time evidence. Never backfill from a possibly replaced receipt.
    if (!columns.includes('receiptAt')) db.exec('ALTER TABLE mac_delivery_drafts ADD COLUMN receiptAt INTEGER');
    // A later reconnect within this process must not cancel a live preparation.
    this.interrupted = new Set(db.prepare(`SELECT id FROM mac_delivery_drafts
      WHERE intent='simulate' AND state='draft'`).all().map(row => String(row.id)));
  }

  bindRequest(binding: MacDeliveryBinding) {
    if (!binding.matterId) return;
    this.db.prepare('INSERT OR IGNORE INTO mac_request_links VALUES(?,?,?,?)')
      .run(binding.ownerId, binding.requestId, binding.matterId, binding.taskId ?? null);
  }

  requestBinding(ownerId: string, requestId: string): MacDeliveryBinding {
    const row = this.db.prepare('SELECT matterId,taskId FROM mac_request_links WHERE ownerId=? AND requestId=?')
      .get(ownerId, requestId);
    return {
      ownerId, requestId,
      ...(typeof row?.matterId === 'string' && { matterId: row.matterId }),
      ...(typeof row?.taskId === 'string' && { taskId: row.taskId }),
    };
  }

  connect(decisions: MacDeliveryDecisions, ownerId?: string) {
    if (this.decisions !== decisions) this.receiptChecks.clear();
    this.decisions = decisions;
    if (!ownerId) return;
    // The manager loads tasks and permissions after constructing this store.
    // Recover only after those bindings are live. No restart path writes to the inbox.
    for (const row of this.db.prepare(`SELECT * FROM mac_delivery_drafts
      WHERE ownerId=? AND intent='simulate' AND reason IS NULL AND state IN ('draft','review','sending','unknown')`).all(ownerId)) {
      const draft = row as unknown as Draft;
      if (draft.state === 'draft') {
        // The draft was saved, but no review was requested. Never infer approval.
        if (this.interrupted.delete(draft.id) && this.move(draft, 'cancelled', 'interrupted') && this.current(draft))
          this.hooks.handlingFinished?.(this.bindingOf(draft));
        continue;
      }
      if (!this.current(draft)) {
        if (draft.state === 'review') this.move(draft, 'cancelled', 'expired');
        continue;
      }
      if (draft.state !== 'review' && this.settle(draft)) {
        this.hooks.handlingFinished?.(this.bindingOf(draft));
        continue;
      }
      const pending = this.find(ownerId, draft.id);
      if (pending && !pending.reason) this.publish(pending);
    }
    this.refreshReceipts(ownerId);
  }

  // Read-only discovery for the count and decision list, including ungrouped requests.
  // Never settle an unknown operation or replay an approval from a refresh.
  refreshReceipts(ownerId: string) {
    if (this.refreshing || !this.decisions) return;
    this.refreshing = true;
    try {
      const rows = this.db.prepare(`SELECT * FROM mac_delivery_drafts
        WHERE ownerId=? AND intent='simulate' AND reason IS NULL AND ${missingReceipt}`).all(ownerId);
      for (const row of rows) this.watchReceipt(row as unknown as Draft);
    } finally {
      this.refreshing = false;
    }
  }

  private find(ownerId: string, id: string) {
    return this.db.prepare('SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND id=?').get(ownerId, id) as
      unknown as Draft | undefined;
  }

  private matchingMessage(draft: Draft) {
    // Only the first read-back of an in-flight operation may establish a time.
    if (draft.state === 'sent' && draft.receiptAt === null) return;
    const receipt = this.db.prepare(`SELECT id,received FROM mac_simulated_inbox
      WHERE ownerId=? AND id=? AND version=? AND content=?`).get(draft.ownerId, draft.id, draft.version, draft.content) as
      unknown as InboxReceipt | undefined;
    return draft.receiptAt === null || receipt?.received === draft.receiptAt ? receipt : undefined;
  }

  private view(draft: Draft): MacDeliveryView {
    // A legacy send without a separately stored time can never be reconciled
    // by refreshing the inbox. Keep the original report, without an impossible action.
    const missingReceiptTime = draft.state === 'sent' && draft.receiptAt === null;
    const receipt = draft.state === 'sent' && !this.receiptChecks.has(draft.id)
      ? this.matchingMessage(draft) : undefined;
    const expired = draft.intent === 'simulate' && ['draft', 'review'].includes(draft.state) && !this.current(draft);
    const lost = draft.state === 'sent' && !receipt;
    if (lost && !missingReceiptTime && !this.receiptChecks.has(draft.id)) this.refreshReceipts(draft.ownerId);
    const state = expired ? 'cancelled' : draft.state === 'sending' || lost ? 'unknown' : draft.state;
    const reason = missingReceiptTime ? 'unchecked' : draft.reason ??
      (expired || (state === 'unknown' && !this.current(draft)) ? 'expired' : undefined);
    return {
      ...(JSON.parse(draft.content) as Envelope),
      draftId: draft.id, version: draft.version, requestId: draft.requestId,
      ...(draft.matterId && { matterId: draft.matterId }),
      ...(draft.taskId && { taskId: draft.taskId }),
      state, intent: draft.intent, ...(reason && { reason }),
      ...(missingReceiptTime && { missingReceiptTime: true }),
      updated: draft.updated, simulated: true, externalSent: false,
      ...((!draft.taskId || draft.standalone) && (receipt || draft.state === 'cancelled' || reason === 'unchecked' ||
          (draft.intent === 'draft' && draft.state === 'draft')) && {
        reportId: 'local-delivery-' + draft.id,
      }),
      ...(receipt && { receipt }),
    };
  }

  prepare(binding: MacDeliveryBinding, args: Record<string, unknown>, intent: DeliveryIntent, entryId?: string) {
    const stamp = this.hooks.stamp(binding);
    if (stamp === undefined || !this.hooks.visible(binding)) throw Error('没有该事项的有效本地代办权限。');
    const content = JSON.stringify(envelope(args));
    const version = contentVersion(content);
    const id = randomUUID();
    const standalone = binding.taskId && this.hooks.context?.(binding).standalone;
    this.db.prepare(`INSERT INTO mac_delivery_drafts
      (id,ownerId,requestId,matterId,taskId,version,stamp,content,state,intent,entryId,updated,standalone)
      VALUES(?,?,?,?,?,?,?,?,'draft',?,?,?,?)
      ON CONFLICT(ownerId,requestId) DO NOTHING`).run(id, binding.ownerId, binding.requestId,
      binding.matterId ?? null, binding.taskId ?? null, version, stamp, content, intent, entryId ?? null, this.now(), standalone ? 1 : 0);
    const row = this.db.prepare('SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND requestId=?')
      .get(binding.ownerId, binding.requestId) as unknown as Draft;
    if (row.stamp !== stamp || row.version !== version || row.content !== content || row.intent !== intent ||
        row.entryId !== (entryId ?? null) ||
        row.matterId !== (binding.matterId ?? null) || row.taskId !== (binding.taskId ?? null))
      throw Error('草稿原有范围已变化，请用当前要求重新交办。');
    this.hooks.changed();
    return this.view(row);
  }

  review(binding: MacDeliveryBinding, args: Record<string, unknown>) {
    const { id, version } = draftReference(args, true);
    const draft = this.find(binding.ownerId, id);
    if (!draft || draft.version !== version || draft.requestId !== binding.requestId ||
        draft.matterId !== (binding.matterId ?? null) || draft.taskId !== (binding.taskId ?? null) || !this.current(draft))
      throw Error('本次请求没有这份草稿。');
    if (draft.intent !== 'simulate') throw Error('本次委托只要求保存本地草稿。');
    if (draft.state !== 'draft' && draft.state !== 'review') return this.view(draft);
    if (!this.decisions) throw Error('请重新核对本地代办范围和草稿版本。');
    const mustPublish = draft.state === 'draft';
    if (mustPublish) {
      const prior = this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND matterId IS ? AND version=?
        AND state='review'`).get(draft.ownerId, draft.matterId, draft.version) as unknown as Draft | undefined;
      if (prior && !this.current(prior)) this.move(prior, 'cancelled', 'expired');
      try {
        if (!this.move(draft, 'review')) throw Error('草稿状态已变化，请核对当前记录。');
      } catch (error) {
        if (this.db.prepare(`SELECT id FROM mac_delivery_drafts WHERE ownerId=? AND matterId IS ? AND version=?
          AND state IN ('review','sending','sent','unknown')`).get(draft.ownerId, draft.matterId, draft.version)) {
          this.move(draft, 'cancelled', 'duplicate');
          this.hooks.changed();
          throw Error('相同内容已有处理记录，请核对此前结果。');
        }
        throw error;
      }
    }
    const pending = this.find(binding.ownerId, id)!;
    if (!this.publish(pending)) {
      if (mustPublish && pending.state === 'review') this.move(pending, 'draft');
      throw Error('任务面板未接受本次决定，请核对事项和授权。');
    }
    this.hooks.changed();
    return this.view(pending);
  }

  status(ownerId: string, args: Record<string, unknown>) {
    const draft = this.find(ownerId, draftReference(args, false).id);
    if (!draft || !this.readable(draft)) throw Error('找不到可查看的本地草稿。');
    return this.view(draft);
  }

  views(ownerId: string, matterId: string) {
    return (this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND matterId=? AND (
        (intent='simulate' AND reason IS NULL AND (state IN ('draft','review','sending','unknown') OR (${missingReceipt}))) OR
        id IN (SELECT value FROM json_each(?)) OR
        id IN (SELECT id FROM mac_delivery_drafts WHERE ownerId=? AND matterId=? ORDER BY updated DESC,id LIMIT 30)
      ) ORDER BY updated DESC,id`).all(ownerId, matterId, JSON.stringify([...this.receiptChecks.keys()]),
        ownerId, matterId) as unknown as Draft[])
      .filter(draft => this.readable(draft)).map(draft => this.view(draft));
  }

  taskViews(ownerId: string, taskId: string) {
    return (this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND taskId=?
      ORDER BY updated DESC,id`).all(ownerId, taskId) as unknown as Draft[])
      .filter(draft => this.current(draft)).map(draft => this.view(draft));
  }

  projectConversation(ownerId: string, messages: readonly Message[]): Message[] {
    const drafts = this.db.prepare('SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND entryId IS NOT NULL')
      .all(ownerId) as unknown as Draft[];
    if (!drafts.length) return [...messages];
    const byEntry = new Map(drafts.map(draft => [draft.entryId, draft]));
    const result: Message[] = [];
    let managedTurn = false;
    for (const message of messages) {
      if (message.backgroundStart !== undefined) managedTurn = false;
      if (message.role === 'user') managedTurn = byEntry.has(message.entryId ?? message.id);
      if (managedTurn && !message.personalDelivery && !message.error &&
          (message.role === 'assistant' || message.tool?.startsWith('local_delivery_')))
        continue;
      result.push(message);
    }
    for (const draft of drafts) {
      if (!this.readable(draft)) continue;
      const view = this.view(draft);
      if (!view.reportId) continue;
      const indent = (value: string) => value.split('\n').map(line => '    ' + line).join('\n');
      const text = view.receipt
        ? `模拟收件箱已收到草稿，已核对收件记录。\n\n${indent(view.subject)}\n${indent(view.recipient)}\n${indent('回执 ' + view.receipt.id)}`
        : view.reason === 'unchecked'
          ? `${view.missingReceiptTime ? missingReceiptNote : '已结束核对，模拟收件结果仍不明。不会重发。'}\n\n${indent(view.subject)}`
          : view.state === 'cancelled'
            ? `${view.reason ? endLabels[view.reason] : '模拟投递已取消'}，本次未投递。草稿保留在本地。\n\n${indent(view.subject)}`
            : `已保存本地草稿。\n\n${indent(view.subject)}\n${indent(view.recipient)}\n\n${indent(view.body)}`;
      const at = view.receipt?.received ?? view.updated;
      const origin = result.findIndex(message => (message.entryId ?? message.id) === draft.entryId);
      const position = Math.max(origin, result.findLastIndex(message => message.at <= at)) + 1;
      result.splice(position, 0, {
        id: view.reportId, role: 'assistant', text, at, finalAnswer: true,
        localDeliveryReport: { id: view.reportId, matterId: view.matterId },
      });
    }
    return result;
  }

  stop(binding: Pick<MacDeliveryBinding, 'ownerId'> & Partial<MacDeliveryBinding>, matterOnly = false) {
    const predicates = ['ownerId=?', "intent='simulate'", 'reason IS NULL',
      `(state IN ('draft','review','sending','unknown') OR (${missingReceipt}) OR id IN (SELECT value FROM json_each(?)))`];
    if (matterOnly) predicates.push('taskId IS NULL');
    const args = [binding.ownerId, JSON.stringify([...this.receiptChecks.keys()])];
    for (const key of ['requestId', 'matterId', 'taskId'] as const) {
      if (binding[key] !== undefined) {
        predicates.push(key + '=?');
        args.push(binding[key]);
      }
    }
    const pending = this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ${predicates.join(' AND ')}`)
      .all(...args) as unknown as Draft[];
    for (const draft of pending) {
      if (draft.state === 'draft' || draft.state === 'review') this.move(draft, 'cancelled', 'stopped');
      else this.endWait(draft);
      this.receiptChecks.delete(draft.id);
    }
    if (pending.length) this.hooks.changed();
  }

  clear(ownerId: string) {
    for (const [id, check] of this.receiptChecks) if (check.ownerId === ownerId) this.receiptChecks.delete(id);
    this.db.prepare('DELETE FROM mac_simulated_inbox WHERE ownerId=?').run(ownerId);
    this.db.prepare('DELETE FROM mac_delivery_drafts WHERE ownerId=?').run(ownerId);
    this.db.prepare('DELETE FROM mac_request_links WHERE ownerId=?').run(ownerId);
  }

  private bindingOf(draft: Draft): MacDeliveryBinding {
    // SQLite returns null for absent associations. Public bindings leave them undefined.
    const { ownerId, requestId, matterId, taskId } = draft;
    return { ownerId, requestId, matterId: matterId ?? undefined, taskId: taskId ?? undefined };
  }

  private readable(draft: Draft) {
    return this.hooks.visible(this.bindingOf(draft)) && contentVersion(draft.content) === draft.version;
  }

  private current(draft: Draft) {
    return this.readable(draft) && this.hooks.stamp(this.bindingOf(draft)) === draft.stamp;
  }

  private move(draft: Draft, state: DeliveryState, reason: EndReason | null = null, receipt?: InboxReceipt) {
    return this.db.prepare(`UPDATE mac_delivery_drafts SET state=?,reason=?,updated=?,receiptAt=?
      WHERE id=? AND ownerId=? AND state=? AND version=? AND stamp=? AND content=? AND reason IS ? AND receiptAt IS ?`)
      .run(state, reason, this.now(), receipt?.received ?? draft.receiptAt, draft.id, draft.ownerId, draft.state,
        draft.version, draft.stamp, draft.content, draft.reason, draft.receiptAt).changes === 1;
  }

  private settle(draft: Draft) {
    const receipt = this.matchingMessage(draft);
    if (receipt) return this.move(draft, 'sent', null, receipt) ? receipt : undefined;
    if (draft.state === 'sending') this.move(draft, 'unknown');
  }

  private endWait(draft: Draft) {
    // Preserve the unique index reservation even when no receipt can be found.
    const receipt = this.matchingMessage(draft);
    if (!receipt) return this.move(draft, 'unknown', 'unchecked');
    return draft.state === 'sent' || this.move(draft, 'sent', null, receipt);
  }

  private latest(draft: Draft) {
    const item = this.find(draft.ownerId, draft.id);
    if (item && !item.reason && item.version === draft.version && item.content === draft.content &&
        item.requestId === draft.requestId && item.taskId === draft.taskId && item.matterId === draft.matterId &&
        item.entryId === draft.entryId && item.intent === 'simulate' && item.stamp === draft.stamp && this.current(item))
      return item;
  }

  private preview(draft: Draft) {
    const context = this.hooks.context?.(this.bindingOf(draft));
    const { recipient, subject, body } = JSON.parse(draft.content) as Envelope;
    return [context?.title || undefined, '仅限本机模拟，不会对外发送。', `模拟收件人 ${recipient}`,
      `主题 ${subject}`, `草稿版本 ${draft.version.slice(0, 12)}`, '', body].filter(line => line !== undefined).join('\n');
  }

  private watchReceipt(draft: Draft) {
    const { id, ownerId, matterId } = draft;
    if (!this.decisions || this.receiptChecks.has(id) || !this.current(draft)) return;
    // The original approval has been consumed. A later loss of the same receipt
    // needs a fresh token, but re-entrant reads during publish must share one card.
    const check = { ownerId, key: 'mac-receipt-check:' + id + ':' + randomUUID() };
    this.receiptChecks.set(id, check);
    const latest = () => {
      if (this.receiptChecks.get(id) !== check) return;
      const item = this.latest(draft);
      if (item?.state === 'sent' && item.receiptAt === draft.receiptAt) return item;
      this.receiptChecks.delete(id);
    };
    const finish = (stop: boolean) => {
      const item = latest();
      if (!item) throw Error('本次收件核对已失效。');
      if (!this.matchingMessage(item)) {
        if (!stop) return 'uncertain';
        if (!this.move(item, 'unknown', 'unchecked')) throw Error('收件记录已变化，请刷新。');
      }
      this.receiptChecks.delete(id);
      return 'resolved';
    };
    let registered = false;
    try {
      registered = !!this.decisions.publish({
        ownerId, matterId: matterId ?? undefined, key: check.key, title: '核对模拟收件箱结果',
        detail: '原回执与模拟收件箱的记录不再一致。核对只读取现有记录。\n' + this.preview(draft),
        initialState: 'uncertain', choices: [], allowReject: false,
        current: () => !!latest(),
        resolve: () => { throw Error('只能核对已有收件记录。'); },
        reconcile: () => finish(false),
        stopChecking: () => { finish(true); },
      });
    } finally {
      if (!registered && this.receiptChecks.get(id) === check) this.receiptChecks.delete(id);
    }
  }

  private publish(draft: Draft) {
    const { ownerId, matterId, id, version } = draft;
    if (!this.current(draft)) return;
    const uncertain = draft.state === 'sending' || draft.state === 'unknown';
    const latest = () => this.latest(draft);
    return this.decisions?.publish({
      ownerId, matterId: matterId ?? undefined, key: 'mac-simulated-delivery:' + id,
      title: uncertain ? '核对模拟收件箱结果' : '确认投递到模拟收件箱',
      detail: this.preview(draft),
      ...(uncertain && { initialState: 'uncertain' as const }),
      choices: uncertain ? [] : [{ id: 'deliver', label: '投递到模拟收件箱' }], allowReject: !uncertain,
      current: () => {
        const item = latest();
        return !!item && ['review','sending','unknown'].includes(item.state);
      },
      resolve: (response) => {
        const item = latest();
        if (!item || item.state !== 'review')
          throw Error('投递请求已变化，请重新核对。');
        if (response.kind === 'reject') {
          if (!this.move(item, 'cancelled', 'rejected')) throw Error('投递请求已处理。');
          this.hooks.changed();
          this.hooks.handlingFinished?.(this.bindingOf(item));
          return;
        }
        if (response.kind !== 'choice' || response.choiceId !== 'deliver') throw Error('此投递选项已失效。');
        if (!this.move(item, 'sending')) throw Error('投递请求已处理。');
        try {
          this.db.prepare('INSERT INTO mac_simulated_inbox VALUES(?,?,?,?,?)')
            .run(id, ownerId, version, item.content, this.now());
        } catch {
          // The sender's error cannot be used as evidence that no message arrived.
        }
        let received: InboxReceipt | undefined;
        try {
          received = this.settle({ ...item, state: 'sending' });
        } catch {
          // A disconnected read leaves a recoverable sending record.
        } finally {
          this.hooks.changed();
        }
        if (received) {
          this.hooks.handlingFinished?.(this.bindingOf(item));
          return;
        }
        return 'uncertain';
      },
      stopChecking: () => {
        const item = latest();
        if (!item || !['sending','unknown'].includes(item.state)) throw Error('核对请求已变化。');
        if (!this.endWait(item)) throw Error('核对请求已处理。');
        this.hooks.changed();
        this.hooks.handlingFinished?.(this.bindingOf(item));
      },
      reconcile: () => {
        const item = latest();
        if (!item || !['sending','unknown'].includes(item.state)) return 'uncertain';
        const receipt = this.settle(item);
        this.hooks.changed();
        if (receipt) this.hooks.handlingFinished?.(this.bindingOf(item));
        return receipt ? 'resolved' : 'uncertain';
      },
    });
  }
}
