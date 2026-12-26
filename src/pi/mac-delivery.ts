import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Message } from './shared';

export type MacDeliveryBinding = { ownerId: string; requestId: string; matterId?: string; taskId?: string };
type Envelope = { recipient: string; subject: string; body: string };
type DeliveryIntent = 'draft' | 'simulate';
type DeliveryState = 'draft' | 'review' | 'sending' | 'sent' | 'unknown' | 'cancelled';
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
  }): { id: string; token: string } | undefined;
}

function keys(args: Record<string, unknown>, allowed: string[]) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !allowed.includes(key))) throw Error('本地代办参数无效。');
}

function envelope(args: Record<string, unknown>): Envelope {
  keys(args, ['recipient', 'subject', 'body']);
  const { recipient, subject, body } = args;
  if (typeof recipient !== 'string' || recipient.length > 254 ||
      !/^[a-z\d][a-z\d._+-]{0,63}@[a-z\d](?:[a-z\d.-]*[a-z\d])?\.invalid$/i.test(recipient) ||
      recipient.includes('..')) throw Error('请提供 .invalid 结尾的模拟收件地址。');
  if (typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\x00-\x1f\x7f]/.test(subject) ||
      typeof body !== 'string' || !body.trim() || body.length > 4000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(body))
    throw Error('请提供不超过 200 字的主题和不超过 4000 字的正文。');
  return { recipient: recipient.toLowerCase(), subject, body };
}

export function deliveryIntent(input: string | undefined, recipient?: unknown): DeliveryIntent | undefined {
  const authored = input?.replace(/```[\s\S]*?(?:```|$)/gu, '').replace(/^\s*>.*$/gmu, '');
  const addresses = authored?.match(/[a-z\d._+\-]+@[a-z\d.\-]+/gi) ?? [];
  if (!authored || !addresses.some(address => {
    const normalized = address.replace(/\.$/, '').toLowerCase();
    return normalized.endsWith('.invalid') && (recipient === undefined ||
      typeof recipient === 'string' && normalized === recipient.toLowerCase());
  })) return;
  const parts = authored.split(/[。！？；，,;\n]/u);
  const intent = (marker: RegExp) => {
    let requested = false;
    for (const part of parts) {
      const match = marker.exec(part);
      if (!match || /^\s*(?:引用|示例|例如|比如|上次(?:说|提过)|if\b|for example\b)/iu.test(part)) continue;
      const prefix = part.slice(0, match.index);
      if (/(?:不要|不用|不必|禁止|取消|停止|无需|不再|do not\b|don['’]t\b|never\b|without\b)\s*(?:再|进行|直接|执行|做|提交|使用|保存|use|send|save|prepare)?\s*$/iu.test(prefix))
        return false;
      if (!/(?:如何|怎么|为什么|是什么|how (?:can|do|would)\b|what is\b)/iu.test(prefix)) requested = true;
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

/** Writes only Friend's local data. The simulation's inbox is an independent read-back of the send. */
export class MacDelivery {
  private decisions?: MacDeliveryDecisions;

  constructor(
    private readonly db: DatabaseSync,
    private readonly hooks: {
      stamp: (binding: MacDeliveryBinding) => string | undefined;
      visible: (binding: MacDeliveryBinding) => boolean;
      changed: () => void;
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
      updated INTEGER NOT NULL, UNIQUE(ownerId,requestId)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS mac_delivery_once ON mac_delivery_drafts(ownerId,ifnull(matterId,''),version)
      WHERE state IN ('review','sending','sent','unknown');
    CREATE TABLE IF NOT EXISTS mac_simulated_inbox(
      id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL, received INTEGER NOT NULL
    ) STRICT;`);
    for (const item of db.prepare("SELECT * FROM mac_delivery_drafts WHERE state IN ('sending','unknown')").all())
      this.settle(item as unknown as Draft);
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
    this.decisions = decisions;
    if (!ownerId) return;
    for (const row of this.db.prepare(`SELECT * FROM mac_delivery_drafts
      WHERE ownerId=? AND state IN ('review','sending','unknown')`).all(ownerId)) {
      const draft = row as unknown as Draft;
      if (this.current(draft)) this.publish(draft);
      else if (draft.state === 'review') this.move(draft, 'cancelled');
    }
  }

  private find(ownerId: string, id: string) {
    return this.db.prepare('SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND id=?').get(ownerId, id) as
      unknown as Draft | undefined;
  }

  private matchingMessage(draft: Draft) {
    return this.db.prepare(`SELECT id,received FROM mac_simulated_inbox
      WHERE ownerId=? AND id=? AND version=? AND content=?`).get(draft.ownerId, draft.id, draft.version, draft.content) as
      unknown as InboxReceipt | undefined;
  }

  private view(draft: Draft): MacDeliveryView {
    const receipt = draft.state === 'sent' ? this.matchingMessage(draft) : undefined;
    return {
      ...(JSON.parse(draft.content) as Envelope),
      draftId: draft.id, version: draft.version, requestId: draft.requestId,
      ...(draft.matterId && { matterId: draft.matterId }),
      ...(draft.taskId && { taskId: draft.taskId }),
      state: draft.state === 'sending' || (draft.state === 'sent' && !receipt) ? 'unknown' : draft.state,
      updated: draft.updated, simulated: true, externalSent: false,
      ...(!draft.taskId && (receipt || draft.state === 'cancelled' || (draft.intent === 'draft' && draft.state === 'draft')) && {
        reportId: 'local-delivery-' + draft.id,
      }),
      ...(receipt && { receipt }),
    };
  }

  prepare(binding: MacDeliveryBinding, args: Record<string, unknown>, intent: DeliveryIntent, entryId?: string) {
    const stamp = this.hooks.stamp(binding);
    if (stamp === undefined) throw Error('没有该事项的有效本地代办权限。');
    const content = JSON.stringify(envelope(args));
    const version = createHash('sha256').update(content).digest('hex');
    const id = randomUUID();
    this.db.prepare(`INSERT INTO mac_delivery_drafts VALUES(?,?,?,?,?,?,?,?,'draft',?,?,?)
      ON CONFLICT(ownerId,requestId) DO NOTHING`).run(id, binding.ownerId, binding.requestId,
      binding.matterId ?? null, binding.taskId ?? null, version, stamp, content, intent, entryId ?? null, this.now());
    const row = this.db.prepare('SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND requestId=?')
      .get(binding.ownerId, binding.requestId) as unknown as Draft;
    if (row.stamp !== stamp || row.version !== version || row.intent !== intent ||
        row.matterId !== (binding.matterId ?? null) || row.taskId !== (binding.taskId ?? null))
      throw Error('草稿原有范围已变化，请用当前要求重新交办。');
    this.hooks.changed();
    return this.view(row);
  }

  review(binding: MacDeliveryBinding, args: Record<string, unknown>) {
    const { id, version } = draftReference(args, true);
    const draft = this.find(binding.ownerId, id);
    if (!draft || draft.version !== version || draft.requestId !== binding.requestId)
      throw Error('本次请求没有这份草稿。');
    if (draft.intent !== 'simulate') throw Error('本次委托只要求保存本地草稿。');
    if (draft.state !== 'draft' && draft.state !== 'review') return this.view(draft);
    if (!this.decisions || !this.current(draft)) throw Error('请重新核对本地代办范围和草稿版本。');
    const mustPublish = draft.state === 'draft';
    if (mustPublish) {
      const prior = this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND matterId IS ? AND version=?
        AND state='review'`).get(draft.ownerId, draft.matterId, draft.version) as unknown as Draft | undefined;
      if (prior && !this.current(prior)) this.move(prior, 'cancelled');
      try {
        this.move(draft, 'review');
      } catch (error) {
        if (this.db.prepare(`SELECT id FROM mac_delivery_drafts WHERE ownerId=? AND matterId IS ? AND version=?
          AND state IN ('review','sending','sent','unknown')`).get(draft.ownerId, draft.matterId, draft.version))
          throw Error('相同内容已有处理记录，请核对此前结果。');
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
    if (!draft || !this.hooks.visible(this.bindingOf(draft))) throw Error('找不到可查看的本地草稿。');
    return this.view(draft);
  }

  views(ownerId: string, matterId: string) {
    return (this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND matterId=?
      ORDER BY updated DESC,id LIMIT 30`).all(ownerId, matterId) as unknown as Draft[])
      .filter(draft => this.hooks.visible(this.bindingOf(draft))).map(draft => this.view(draft));
  }

  taskViews(ownerId: string, taskId: string) {
    return (this.db.prepare(`SELECT * FROM mac_delivery_drafts WHERE ownerId=? AND taskId=?
      ORDER BY updated DESC,id`).all(ownerId, taskId) as unknown as Draft[])
      .filter(draft => this.current(draft)).map(draft => ({ ...this.view(draft), intent: draft.intent }));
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
      if (!this.hooks.visible(this.bindingOf(draft))) continue;
      const view = this.view(draft);
      if (!view.reportId) continue;
      const indent = (value: string) => value.split('\n').map(line => '    ' + line).join('\n');
      const text = view.receipt
        ? `模拟收件箱已收到草稿，已核对收件记录。\n\n${indent(view.subject)}\n${indent(view.recipient)}\n${indent('回执 ' + view.receipt.id)}`
        : view.state === 'cancelled'
          ? `模拟投递已取消，草稿保留在本地。\n\n${indent(view.subject)}`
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
    const predicates = ['ownerId=?', "intent='simulate'", "state IN ('draft','review')"];
    if (matterOnly) predicates.push('taskId IS NULL');
    const args = [binding.ownerId];
    for (const key of ['requestId', 'matterId', 'taskId'] as const) {
      if (binding[key] !== undefined) {
        predicates.push(key + '=?');
        args.push(binding[key]);
      }
    }
    const result = this.db.prepare(`UPDATE mac_delivery_drafts SET state='cancelled',updated=?
      WHERE ${predicates.join(' AND ')}`).run(this.now(), ...args);
    if (result.changes) this.hooks.changed();
  }

  clear(ownerId: string) {
    this.db.prepare('DELETE FROM mac_simulated_inbox WHERE ownerId=?').run(ownerId);
    this.db.prepare('DELETE FROM mac_delivery_drafts WHERE ownerId=?').run(ownerId);
    this.db.prepare('DELETE FROM mac_request_links WHERE ownerId=?').run(ownerId);
  }

  private bindingOf(draft: Draft): MacDeliveryBinding {
    // SQLite returns null for absent associations. Public bindings leave them undefined.
    const { ownerId, requestId, matterId, taskId } = draft;
    return { ownerId, requestId, matterId: matterId ?? undefined, taskId: taskId ?? undefined };
  }

  private current(draft: Draft) {
    return this.hooks.stamp(this.bindingOf(draft)) === draft.stamp;
  }

  private move(draft: Draft, state: DeliveryState) {
    return this.db.prepare('UPDATE mac_delivery_drafts SET state=?,updated=? WHERE id=? AND state=?')
      .run(state, this.now(), draft.id, draft.state).changes === 1;
  }

  private settle(draft: Draft) {
    const receipt = this.matchingMessage(draft);
    if (receipt || draft.state === 'sending') this.move(draft, receipt ? 'sent' : 'unknown');
    return receipt;
  }

  private publish(draft: Draft) {
    const { ownerId, matterId, id, version } = draft;
    if (!this.current(draft)) return;
    const uncertain = draft.state === 'sending' || draft.state === 'unknown';
    const latest = () => this.find(ownerId, id);
    const { recipient, subject, body } = JSON.parse(draft.content) as Envelope;
    return this.decisions?.publish({
      ownerId, matterId: matterId ?? undefined, key: 'mac-simulated-delivery:' + id,
      title: uncertain ? '核对模拟收件箱结果' : '确认投递到模拟收件箱',
      detail: `模拟收件人 ${recipient}\n主题 ${subject}\n\n${body}`,
      ...(uncertain && { initialState: 'uncertain' as const }),
      choices: uncertain ? [] : [{ id: 'deliver', label: '投递到模拟收件箱' }], allowReject: !uncertain,
      current: () => {
        const item = latest();
        return !!item && item.version === version && this.current(item) && ['review','sending','unknown'].includes(item.state);
      },
      resolve: (response) => {
        const item = latest();
        if (!item || item.state !== 'review' || item.version !== version || !this.current(item))
          throw Error('投递请求已变化，请重新核对。');
        if (response.kind === 'reject') {
          if (!this.move(item, 'cancelled')) throw Error('投递请求已处理。');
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
      reconcile: () => {
        const item = latest();
        if (!item || !['sending','unknown'].includes(item.state) || !this.current(item)) return 'uncertain';
        const receipt = this.settle(item);
        this.hooks.changed();
        if (receipt) this.hooks.handlingFinished?.(this.bindingOf(item));
        return receipt ? 'resolved' : 'uncertain';
      },
    });
  }
}
