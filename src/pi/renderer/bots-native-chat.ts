import { completedBotLines } from '../bots-contract';
import type { Bot, BotAct, BotAction, BotGroup } from '../bots-contract';
import { quoteMessage, resolveQuote, withVisualQuote } from '../message-quote';
import type { Action, Message, MessageQuote, Settings, View } from '../shared';

type Send = Extract<BotAction, { type: 'message' }>;

export function roomMembers(group: BotGroup, bots: Bot[]) {
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  return group.members.flatMap(id => {
    const member = byId.get(id);
    return member ? [member] : [];
  });
}

export function roomFile(group: BotGroup, fileId?: string) {
  return group.files.find(file => file.id === fileId && file.groupId === group.id && group.members.includes(file.botId));
}

const roomStatus: Record<BotGroup['status'], View['session']['status']> = {
  idle: 'idle', discussing: 'running', deciding: 'idle', executing: 'running', paused: 'interrupted', failed: 'failed',
};

export function roomView(group: BotGroup, members: Bot[], settings: Settings) {
  const names = new Map(members.map(bot => [bot.id, bot.name]));
  const authors = new Map<string, string>();
  const earlier = new Map<string, Message>();
  const messages: Message[] = [];
  const completed = completedBotLines(group);
  for (const [index, line] of group.messages.entries()) {
    const name = line.botId ? names.get(line.botId) : undefined;
    if (line.botId && !name) continue;
    const source = line.replyTo ? earlier.get(line.replyTo) : undefined;
    let replyTo = source?.text.trim() ? quoteMessage(source) : undefined;
    for (const ref of line.visualReferences ?? []) {
      if (earlier.get(ref.messageId)?.role === 'assistant') replyTo = withVisualQuote(replyTo, ref);
    }
    const message: Message = {
      id: line.id, role: name ? 'assistant' : 'user', text: line.text, at: line.at,
      ...(replyTo && { replyTo }),
      ...(name && index < completed && { finalAnswer: true }),
    };
    if (name) authors.set(line.id, name);
    messages.push(message);
    earlier.set(line.id, message);
  }
  const profile = group.profileId
    ? settings.profiles.find(item => item.id === group.profileId)
    : settings.profiles.find(item => item.active);
  const missingTotals = group.usageMissing ?? (group.usage === undefined && authors.size ? 1 : undefined);
  const view: View & { session: View['session'] & { hidden: true } } = {
    session: {
      id: 'bot-room:' + group.id, kind: 'chat', hidden: true, managed: true, workspace: '', title: group.name,
      created: group.created, updated: group.updated, model: profile?.model ?? '', profileId: group.profileId,
      thinkingChoice: group.thinkingChoice, permission: 'ask', pinned: false, archived: false,
      status: roomStatus[group.status],
    },
    messages, pending: [], queue: [], tools: [], delta: '',
    ...(group.usage !== undefined || missingTotals ? { metrics: { total: group.usage, missingTotals } } : {}),
  };
  return { view, authors, speaker: group.speaker ? names.get(group.speaker) : undefined };
}

export function roomCanSend(group: BotGroup) {
  return group.status === 'idle' || group.status === 'deciding' || group.status === 'failed';
}

export function roomMessage(group: BotGroup, members: Bot[], messages: Message[], text: string, quote?: MessageQuote, fileId?: string): Send {
  let body = text.trim();
  if (!roomCanSend(group)) throw Error('请先结束当前执行或恢复讨论。');
  if (!body) throw Error('请输入消息。');
  if (/friend:\/\/conversation\/|@〔[^〔〕\r\n]+〕/iu.test(body)) throw Error('讨论组只能引用本组消息。');
  const visuals = quote?.visuals;
  const replyTo = quote && !quote.visualOnly ? resolveQuote({ ...quote, visuals: undefined }, messages).id : undefined;
  const visualReferences = visuals?.map(({ messageId, version, kind, anchor }) => {
    if (!messages.some(message => message.role === 'assistant' && message.id === messageId))
      throw Error('只能引用本组已有的图稿或视频。');
    return { messageId, version, kind, anchor };
  });
  const file = roomFile(group, fileId);
  if (fileId && !file) throw Error('这份文件已不可用，请重新选择。');
  if (file) {
    const owner = members.find(bot => bot.id === file.botId);
    if (!owner) throw Error('文件作者已不在讨论组中。');
    const escaped = owner.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp('(?:^|[\\s，,。！!？?；;：:、（(])[@＠]' + escaped + '(?=$|[\\s，,。！!？?；;：:、（）()])', 'u').test(body))
      body = '@' + owner.name + ' ' + body;
  }
  return { type: 'message', groupId: group.id, text: body, replyTo, ...(visualReferences && { visualReferences }), fileId: file?.id, revision: group.revision };
}

export function roomControl(group: BotGroup, settings: Settings, action: Action): BotAction {
  if (!('id' in action) || action.id !== 'bot-room:' + group.id) throw Error('此操作仅用于当前讨论组。');
  if (action.type === 'stop') return { type: 'stop', groupId: group.id };
  const profileId = action.type === 'thinking' ? action.profileId : action.type === 'update' ? action.patch.profileId : undefined;
  if (!profileId || (action.type === 'update' && (action.chatOnce || Object.keys(action.patch).length !== 1)))
    throw Error('讨论组不支持此会话操作。');
  if (!settings.profiles.some(profile => profile.id === profileId && !profile.locked && !profile.unlocking))
    throw Error('该模型不可用，请重选。');
  return { type: 'model', groupId: group.id, profileId, thinkingChoice: action.type === 'thinking' ? action.choice : undefined };
}

export function createRoomDraft(groupId: string, initial: string) {
  const listeners = new Set<() => void>();
  let current = { text: initial, sending: false, warning: '' };
  let edit = 0;
  let tail = Promise.resolve();
  function update(patch: Partial<typeof current>) {
    current = { ...current, ...patch };
    for (const listener of listeners) listener();
  }
  function serial(operation: () => Promise<void>) {
    const run = tail.then(operation);
    tail = run.catch(() => {});
    return run;
  }
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    write(text: string, act: BotAct) {
      if (text === current.text && !current.warning) return;
      const version = ++edit;
      update({ text, warning: '' });
      void serial(async () => {
        if (version !== edit) return;
        try { await act({ type: 'draft', groupId, text }); }
        catch {
          if (version === edit) update({ warning: '草稿尚未保存。' });
        }
      });
    },
    async send(request: Send, act: BotAct) {
      if (request.groupId !== groupId) throw Error('讨论组已切换，请重新发送。');
      if (current.sending) throw Error('消息正在发送。');
      const version = edit;
      update({ sending: true });
      try {
        await serial(async () => {
          await act(request);
          // The server clears this room's draft with the accepted message. Keep
          // newer typing, whose own save is already queued after this send.
          if (version === edit) update({ text: '', warning: '' });
        });
      } finally {
        update({ sending: false });
      }
    },
  };
}
