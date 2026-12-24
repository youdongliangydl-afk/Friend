import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Advice, InboxItem, InboxMessage, InboxRequest, InboxView, InboxWatch } from './secretary-types';
import { digest, normalize, type SecretarySources, type Sample } from './secretary-sources';

type Watch = InboxWatch & { account: string; seen: string[]; tail?: string; boundary?: string[] };
type Item = InboxItem & { actorKey?: string; messageId?: string; fingerprint?: string; receipt?: string };
type Data = { watches: Watch[]; items: Item[] };
export type Consent = (title: string, details: string, button: string) => Promise<boolean>;
type Host = {
  available: (owner: string) => boolean;
  paused: (owner: string) => boolean;
  wechat: (owner: string) => boolean;
  changed: () => void;
  work?: (id: string, item: InboxItem) => InboxItem['work'];
  status?: (id: string) => string | undefined;
  analyze: (owner: string, input: string, signal: AbortSignal) => Promise<Advice>;
  prepare: (owner: string, item: InboxItem) => string;
};
const MINUTE = 60_000;
const changed = '内容或授权已变化，请重新查看。';
const accountChanged = '飞书用户身份已变化，请断开后重新连接。';
function field(value: unknown, limit: number, mandatory = true) {
  if (typeof value !== 'string' || value.length > limit || (mandatory && !normalize(value)))
    throw Error('请检查输入内容和长度。');
  return normalize(value);
}
function signature(m: InboxMessage) {
  return digest([m.id, m.sender, m.body, m.at]);
}
function publicItem(i: Item): InboxItem {
  const { messageId: _m, fingerprint: _f, receipt: _r, actorKey: _a, ...item } = i;
  return item;
}
function signalKey(m: InboxMessage) {
  return digest(m.id);
}
function coalesce(w: Watch, batch: Sample, now: number) {
  if (w.account !== batch.identity) throw Error(accountChanged);
  const seen = new Set(w.seen);
  // A moved/hidden viewport can expose old chat text. Require the previous tail in
  // the same visible list before treating additional rows as arrivals.
  const local = w.channel !== 'feishu';
  const keys = local ? batch.messages.map(signalKey) : [];
  let tail = local && w.tail ? keys.lastIndexOf(w.tail) : -1;
  // Prefer the longest continuous overlap. This avoids dropping the whole
  // batch when an old one-word acknowledgement is repeated after new text.
  if (local && w.boundary?.length && tail >= 0) {
    for (let n = Math.min(keys.length, w.boundary.length); n >= 2; n--) {
      const suffix = w.boundary.slice(-n);
      const index = keys.findIndex((_, i) => suffix.every((v, j) => v === keys[i + j]));
      if (index !== -1) {
        tail = index + n - 1;
        break;
      }
    }
  }
  const moved = w.channel !== 'feishu' && !!w.tail && tail < 0;
  const latest = batch.messages.filter((m, index) => {
    const k = signalKey(m);
    if (seen.has(k)) return false;
    seen.add(k);
    return w.channel !== 'feishu' ? !moved && index > tail : m.at >= (w.checked ?? now) - 90_000;
  });
  return { latest, seen: [...seen].slice(-500), moved };
}

export function inboxPage(items: InboxItem[], query: string, offset: unknown = 0) {
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 120)
    throw Error('无效的收件箱位置。');
  const key = normalize(query).toLocaleLowerCase();
  const matches = items.filter(
    (i) =>
      i.state !== 'dismissed' &&
      (!key ||
        [
          i.label,
          i.summary,
          i.sender,
          i.excerpt,
          ...(i.history ?? []).flatMap((h) => [h.excerpt, h.summary]),
          ...(i.evidence ?? []).map((e) => e.excerpt),
        ].some((v) => normalize(v).toLocaleLowerCase().includes(key))),
  );
  const open = matches.filter((i) => i.state === 'open');
  return {
    total: open.length,
    nextOffset: offset + 12 < open.length ? offset + 12 : undefined,
    items: open.slice(offset, offset + 12),
    done: matches.filter((i) => i.state === 'done').slice(0, 6),
  };
}

// One database row per assistant, serialized writes and bounded local history.
// No chat message can invoke a tool. Only renderer actions can present an outbound confirmation.
export class Secretary {
  private active?: AbortController;
  private pendingSend = false;
  private next = 0;
  constructor(
    private db: DatabaseSync,
    private host: Host,
    private sources: SecretarySources,
    private now: () => number = Date.now,
  ) {
    db.exec('CREATE TABLE IF NOT EXISTS doro_secretary(owner TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
    for (const { owner } of db.prepare('SELECT owner FROM doro_secretary').all()) {
      const data = this.load(String(owner));
      if (data.items.some((i) => i.delivery === 'sending')) {
        for (const row of data.items) if (row.delivery === 'sending') row.delivery = 'uncertain';
        this.save(String(owner), data);
      }
    }
  }
  cancel() {
    if (this.active) {
      this.active.abort();
      this.active = undefined;
      this.pendingSend = false;
      // If interrupted after dispatch the result can no longer be established. Never replay.
      for (const { owner } of this.db.prepare('SELECT owner FROM doro_secretary').all()) {
        const data = this.load(String(owner));
        for (const item of data.items)
          if (item.delivery === 'sending') {
            item.delivery = 'uncertain';
            this.save(String(owner), data);
          }
      }
    }
    this.next = 0;
  }
  reset(owner: string) {
    this.cancel();
    this.db.prepare('DELETE FROM doro_secretary WHERE owner=?').run(owner);
  }
  private load(owner: string): Data {
    const row = this.db.prepare('SELECT data FROM doro_secretary WHERE owner=?').get(owner);
    return row ? JSON.parse(String(row.data)) : { watches: [], items: [] };
  }
  private save(owner: string, data: Data) {
    this.db
      .prepare('INSERT OR REPLACE INTO doro_secretary(owner,data) VALUES(?,?)')
      .run(owner, JSON.stringify(data));
  }
  private guard(owner: string, signal: AbortSignal) {
    if (signal.aborted || !this.host.available(owner)) throw Error(changed);
  }
  view(owner: string): InboxView {
    if (!this.host.available(owner)) throw Error('助理已切换。');
    const data = this.load(owner);
    return {
      busy: !!this.active,
      suspended: this.host.paused(owner),
      watches: data.watches.map(({ account: _a, seen: _s, tail: _t, boundary: _b, ...w }) => w),
      items: data.items.map((i) => ({
        ...publicItem(i),
        ...(i.sessionId && {
          sessionStatus: this.host.status?.(i.sessionId),
          ...(!this.host.paused(owner) &&
            i.state === 'open' &&
            this.host.work && {
              work: this.host.work(i.sessionId, publicItem(i)),
            }),
        }),
      })),
    };
  }
  // Optional, bounded briefing context only. No source messages or draft text.
  due(owner: string) {
    if (!this.host.available(owner) || this.host.paused(owner)) return [];
    const now = this.now();
    return this.load(owner)
      .items.filter((i) => i.state === 'open' && i.due !== undefined && i.due <= now)
      .sort((a, b) => a.due! - b.due!)
      .slice(0, 8)
      .map(({ label, summary, due, deadline, sessionId, reminderOrigin }) => ({
        label,
        summary,
        due: new Date(due!).toLocaleString('zh-CN'),
        reminderOrigin,
        ...(deadline && { inferredDeadline: new Date(deadline).toLocaleString('zh-CN') }),
        ...(sessionId && { sessionStatus: this.host.status?.(sessionId) }),
      }));
  }
  private async analyze(
    owner: string,
    w: Pick<InboxItem, 'channel' | 'label'>,
    goal: string,
    messages: InboxMessage[],
    signal: AbortSignal,
    prior: Item[] = [],
  ) {
    const input = JSON.stringify({
      now: this.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      goal,
      channel: w.channel,
      label: w.label,
      ...(prior.length && {
        prior: prior.map((i, index) => ({
          key: String(index + 1),
          at: i.at,
          deadline: i.deadline,
          summary: i.summary,
          excerpt:
            i.evidence
              ?.map((v) => v.excerpt)
              .join('\n')
              .slice(-1800) || i.excerpt,
        })),
      }),
      messages: messages.map(({ at, sender, body }, index) => ({ id: String(index + 1), at, sender, body })),
    });
    const result = await this.host.analyze(owner, input, signal);
    this.guard(owner, signal);
    // Model keys are short indexes scoped to this one tool-free request, never database ids.
    const { related, relation, ...fields } = result;
    const match = relation && related && /^[1-6]$/.test(related) ? prior[Number(related) - 1] : undefined;
    return { advice: match ? { ...fields, relation } : fields, match };
  }
  private add(
    data: Data,
    w: Pick<InboxItem, 'channel' | 'label'>,
    source: string,
    messages: InboxMessage[],
    advice: Advice,
    previous?: Item,
  ) {
    const m = messages.at(-1)!;
    if (previous) {
      const index = data.items.indexOf(previous);
      if (
        index < 0 ||
        previous.source !== source ||
        previous.state !== 'open' ||
        previous.delivery !== 'none'
      )
        throw Error(changed);
      data.items.splice(index, 1);
    }
    if (data.items.length >= 120) {
      const old = data.items.findLastIndex((i) => i.state !== 'open' && i.delivery !== 'uncertain');
      if (old < 0) throw Error('跟进列表已满，请先处理或移除旧事项。');
      data.items.splice(old, 1);
    }
    // An update can inherit a deadline. Never guess a replacement after a cancellation
    // or let external text close an item, send a draft, or move a user-set reminder.
    const deadline = advice.due ?? (advice.relation === 'update' ? previous?.deadline : undefined);
    const custom = previous?.reminderOrigin === 'user';
    const item: Item = {
      ...advice,
      deadline,
      due: custom ? previous.due : deadline,
      reminded: custom ? previous.reminded : undefined,
      reminderOrigin: custom ? 'user' : deadline ? 'inferred_deadline' : undefined,
      id: previous?.id ?? randomUUID(),
      version: (previous?.version ?? 0) + 1,
      ...(m.actor && { actorKey: digest(m.actor) }),
      ...(messages.length > 1 && {
        evidence: messages.map(({ at, sender, body }) => ({ at, sender, excerpt: body.slice(0, 600) })),
      }),
      ...(previous && {
        history: [
          ...(previous.history ?? []),
          {
            at: previous.at,
            sender: previous.sender,
            summary: previous.summary,
            deadline: previous.deadline,
            excerpt:
              previous.evidence
                ?.map((e) => e.excerpt)
                .join('\n')
                .slice(-1200) || previous.excerpt,
            sessionId: previous.sessionId,
            draft: previous.draft,
          },
        ].slice(-6),
      }),
      channel: w.channel,
      label: w.label,
      source,
      sender: m.sender,
      at: m.at,
      excerpt: m.body.slice(0, 600),
      state: 'open',
      delivery: 'none',
      ...(w.channel === 'feishu' ? { messageId: m.id, fingerprint: signature(m) } : {}),
    };
    data.items.unshift(item);
  }
  private async poll(owner: string, signal: AbortSignal) {
    if (this.host.paused(owner)) return;
    const data = this.load(owner);
    for (const w of data.watches) {
      if (w.paused) continue;
      this.guard(owner, signal);
      const now = this.now();
      try {
        if (w.channel !== 'feishu' && !this.host.wechat(owner)) throw Error('请先开启本机读取。');
        const batch = await this.sources.read(w, signal, w.checked);
        this.guard(owner, signal);
        if (this.host.paused(owner)) return;
        const { latest, seen, moved } = coalesce(w, batch, now);
        if (w.channel !== 'feishu' && !this.host.wechat(owner)) continue;
        // Keep the previous watermark until the current backlog has been analyzed.
        const chunk = latest.slice(0, 24);
        const backlog = w.channel === 'feishu' && latest.length > chunk.length;
        if (chunk.length) {
          // Process conversations separately by speaker. A draft is always tied to one actual message.
          const groups = new Map<string, InboxMessage[]>();
          for (const m of chunk) {
            const key = w.channel === 'feishu' ? (m.actor ?? m.id) : 'visible';
            const group = groups.get(key) ?? [];
            group.push(m);
            groups.set(key, group);
          }
          const drafts: { messages: InboxMessage[]; advice: Advice; match?: Item }[] = [];
          for (const group of groups.values()) {
            const m = group.at(-1)!;
            const actorKey = m.actor && digest(m.actor);
            const prior = data.items
              .filter(
                (i) =>
                  i.source === w.id &&
                  i.state === 'open' &&
                  i.delivery === 'none' &&
                  i.at <= m.at &&
                  (w.channel !== 'feishu' || (actorKey && i.actorKey === actorKey)),
              )
              .slice(0, 6);
            const result = await this.analyze(owner, w, w.goal, group, signal, prior);
            drafts.push({ messages: group, ...result });
          }
          this.guard(owner, signal);
          if (this.host.paused(owner)) return;
          if (w.channel !== 'feishu' && !this.host.wechat(owner)) continue;
          if (
            drafts.filter((d) => !d.match).length +
              data.items.filter((i) => i.state === 'open' || i.delivery === 'uncertain').length >
            120
          )
            throw Error('跟进列表已满，请先处理或移除旧事项。');
          for (const { messages, advice, match } of drafts) this.add(data, w, w.id, messages, advice, match);
        }
        w.problem = moved
          ? '可见消息范围变化，已重新记录基线，请核对原会话。'
          : batch.gap
            ? '来源未返回完整记录，请核对原会话。'
            : backlog
              ? '消息较多，将继续整理余下的 ' + (latest.length - chunk.length) + ' 条。'
              : undefined;
        if (w.channel !== 'feishu' && batch.messages.length) {
          w.tail = signalKey(batch.messages.at(-1)!);
          w.boundary = batch.messages.slice(-8).map(signalKey);
        }
        if (backlog) {
          w.seen = [...new Set([...w.seen, ...chunk.map(signalKey)])].slice(-500);
        } else {
          w.checked = now;
          w.seen = seen;
        }
      } catch (error) {
        if (signal.aborted) return;
        w.problem =
          error instanceof Error && error.message === accountChanged
            ? accountChanged
            : error instanceof Error && error.message.startsWith('跟进列表')
              ? error.message
              : w.channel !== 'feishu'
                ? '请核对独立窗口、消息列表、读取权限及模型连接。'
                : '请检查飞书用户登录、会话权限及模型连接。';
      }
      this.guard(owner, signal);
      this.save(owner, data);
    }
  }
  async tick(owner: string) {
    if (this.active || !this.host.available(owner) || this.now() < this.next || this.host.paused(owner))
      return;
    this.next = this.now() + MINUTE;
    const data = this.load(owner);
    for (const i of data.items) {
      if (i.state === 'open' && i.due && i.due <= this.now() && !i.reminded) {
        i.reminded = this.now();
        this.save(owner, data);
        this.host.changed();
      }
    }
    if (data.watches.some((w) => !w.paused))
      await this.change({ op: 'refresh', ownerId: owner }, async () => false);
  }
  async change(a: InboxRequest, confirm: Consent): Promise<InboxView> {
    const owner = a?.ownerId;
    if (!owner || !this.host.available(owner)) throw Error(changed);
    if (a.op === 'read') return this.view(owner);
    if (this.active) {
      if (this.pendingSend || (a.op !== 'pause' && a.op !== 'disconnect'))
        throw Error('Doro 正在处理消息，请稍后再试。');
      this.cancel();
    }
    const current = (this.active = new AbortController());
    const signal = current.signal;
    try {
      const data = this.load(owner);
      const check = () => this.guard(owner, signal);
      const allowed = () => {
        check();
        if (this.host.paused(owner)) throw Error('本机操作已暂停。');
      };
      if (a.op === 'watch') {
        allowed();
        const target = field(a.target, 128),
          goal = field(a.goal, 600),
          label = field(a.label, 80, false) || target;
        if (a.channel !== 'feishu' && a.channel !== 'wechat' && a.channel !== 'feishuWindow')
          throw Error(changed);
        if (a.channel !== 'feishu' && !this.host.wechat(owner))
          throw Error('请先在本机 Mac 设置开启读取权限。');
        if (
          data.watches.length >= 6 ||
          data.watches.some((w) => w.channel === a.channel && w.target === target)
        )
          throw Error('已关注该会话或已达到六个来源。');
        const w: Watch = {
          id: randomUUID(),
          channel: a.channel,
          label,
          target,
          goal,
          paused: false,
          seen: [],
          account: '',
        };
        const at = this.now();
        const sample = await this.sources.read(w, signal);
        allowed();
        w.account = sample.identity;
        w.checked = at;
        w.seen = sample.messages.map(signalKey);
        if (w.channel !== 'feishu') {
          w.tail = w.seen.at(-1);
          w.boundary = w.seen.slice(-8);
        }
        data.watches.push(w);
        this.next = 0;
      } else if (a.op === 'analyze') {
        const m = { id: randomUUID(), body: field(a.body, 8000), sender: '用户提供', at: this.now() };
        const w = { channel: 'manual', label: field(a.label, 80, false) || '粘贴的消息' } as const;
        const prior =
          a.previous &&
          data.items.find(
            (i) =>
              i.id === a.previous!.id &&
              i.version === a.previous!.version &&
              i.channel === 'manual' &&
              i.state === 'open' &&
              i.delivery === 'none',
          );
        if (a.previous && !prior) throw Error(changed);
        const { advice, match } = await this.analyze(
          owner,
          w,
          field(a.goal, 600, false),
          [m],
          signal,
          prior ? [prior] : [],
        );
        this.add(data, match ? { ...w, label: match.label } : w, 'manual', [m], advice, match);
      } else if (a.op === 'refresh') {
        allowed();
        await this.poll(owner, signal);
        this.next = this.now() + MINUTE;
        check();
        return { ...this.view(owner), busy: false };
      } else if (a.op === 'pause' || a.op === 'resume' || a.op === 'disconnect') {
        const w = data.watches.find((w) => w.id === a.id);
        if (!w) throw Error(changed);
        if (a.op === 'disconnect') {
          data.watches = data.watches.filter((v) => v !== w);
          data.items = data.items.filter((i) => i.source !== w.id);
        } else {
          if (a.op === 'resume') {
            allowed();
            if (w.channel !== 'feishu' && !this.host.wechat(owner)) throw Error('请先开启本机读取。');
            const at = this.now(),
              sample = await this.sources.read(w, signal);
            allowed();
            if (w.account !== sample.identity) throw Error(accountChanged);
            w.seen = sample.messages.map(signalKey);
            if (w.channel !== 'feishu') {
              w.tail = w.seen.at(-1);
              w.boundary = w.seen.slice(-8);
            }
            w.checked = at;
            w.problem = undefined;
          }
          w.paused = a.op === 'pause';
        }
      } else if ('version' in a) {
        const i = data.items.find((i) => i.id === a.id);
        if (!i || a.version !== i.version) throw Error(changed);
        if (a.op === 'forget') data.items = data.items.filter((t) => t !== i);
        else if (a.op === 'done' || a.op === 'dismiss' || a.op === 'reopen')
          i.state = a.op === 'done' ? 'done' : a.op === 'dismiss' ? 'dismissed' : 'open';
        else if (a.op === 'snooze') {
          if (
            !Number.isSafeInteger(a.until) ||
            a.until <= this.now() ||
            a.until > this.now() + 366 * 86400000
          )
            throw Error('请选择下一次跟进时间。');
          i.due = a.until;
          i.reminderOrigin = 'user';
          i.reminded = undefined;
          i.state = 'open';
        } else if (a.op === 'draft') {
          if (i.delivery !== 'none' || i.state !== 'open') throw Error('此回复不能再修改。');
          i.draft = field(a.text, 2000);
        } else if (a.op === 'prepare') {
          allowed();
          if (i.sessionId || i.state !== 'open') throw Error(changed);
          if (
            await confirm(
              '创建普通会话处理这条消息？',
              i.label +
                '\n' +
                i.summary +
                '\n' +
                i.action +
                '\n原消息节选\n' +
                i.excerpt +
                '\n仅准备本地成果，不会以你的身份发送。',
              '创建并开始',
            )
          ) {
            allowed();
            i.sessionId = this.host.prepare(owner, publicItem(i));
          }
        } else if (a.op === 'send') {
          allowed();
          const w = data.watches.find((w) => w.id === i.source);
          if (
            !w ||
            w.channel !== 'feishu' ||
            w.paused ||
            !i.messageId ||
            i.delivery !== 'none' ||
            i.state !== 'open'
          )
            throw Error('无法自动发送，请在原会话核对。');
          const text = field(a.text, 2000);
          if (text !== a.text.trim()) throw Error('回复中含有不可见字符，请核对后重试。');
          if (
            await confirm(
              '以当前飞书用户身份回复？',
              w.label +
                ' · ' +
                w.target +
                '\n回复 ' +
                i.sender +
                ' 的消息\n' +
                i.excerpt +
                '\n\n发送内容\n' +
                text,
              '确认发送',
            )
          ) {
            allowed();
            const sample = await this.sources.read(w, signal);
            allowed();
            const latest = sample.messages.at(-1);
            if (
              sample.identity !== w.account ||
              !latest ||
              signature(latest) !== i.fingerprint ||
              latest.id !== i.messageId
            )
              throw Error('消息或会话已变化，请先核对最新消息。');
            this.pendingSend = true;
            i.delivery = 'sending';
            i.version++;
            i.draft = text;
            this.save(owner, data);
            try {
              const receipt = await this.sources.reply(w, w.account, i.messageId, text, i.id, signal);
              check();
              i.receipt = receipt;
              i.delivery = 'sent';
            } catch {
              i.delivery = 'uncertain';
            }
          }
        } else throw Error(changed);
        i.version++;
      } else throw Error('未知操作。');
      check();
      this.save(owner, data);
    } finally {
      if (this.active === current) {
        this.pendingSend = false;
        this.active = undefined;
        this.host.changed();
      }
    }
    return this.view(owner);
  }
}
