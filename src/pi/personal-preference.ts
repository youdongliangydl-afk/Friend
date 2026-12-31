import { createHash } from 'node:crypto';
import type { CompanionAlert } from './companion-contract';
import type { TextMemoryBook } from './text-memory-book';
import type { TextNote } from './text-memory-types';

// Only a standalone, first-person durable preference. Unclear requests stay
// in the ordinary conversation, without a setting change or a receipt here.
export function explicitPreference(input: string) {
  const value = input.trim().replace(/[。！!]$/u, '');
  if (value.length > 140 || /[^\p{L}\p{M}\p{N} ·，,]|这次|本次|下次|一次|暂时|偶尔|只是|只要|不一定|不是|暂定|假设|假定|若是|或者|建议|吗$|么$|呢$|吧$|如果|假如|要是|可能|能否|是否|比如|例如|不要|别再|不想|不必|不用|取消|转述|他说|她说|考虑一下|并且|然后|同时|监控|持续关注|提醒我|发送|付款|支付|授权|密码|口令|密钥|凭据|令牌|token|password|secret/iu.test(value)) return;
  const match = /^(?:请(?:你)?记住[，,]?)?(?:以后|今后|往后|从今以后)[，,]?(?:我希望|我想让你|请你|请|我)?([\p{L}\p{M}\p{N} ·]{1,32}?)[，,]?(?:都(?:用|在|按|选|排在|安排在)|(?:都)?(?:尽量|优先|默认|固定|一律|通常|最好|习惯|偏好|喜欢))([\p{L}\p{M}\p{N} ·]{2,80})$/u.exec(value);
  const topic = match?.[1]?.trim();
  if (!topic || /^(?:你|我|他|她|它|我们|他们|大家|这个|那个)$|说|示例|举例|不$|没$|非$/u.test(topic)) return;
  return { topic, text: input.trim() };
}

export function preferenceId(owner: string, entryId: string) {
  return 'preference_' + createHash('sha256').update(JSON.stringify([owner, entryId])).digest('hex');
}

export function preferenceSource(note: TextNote) {
  const source = note.sources?.find(s => s.sid && s.entryId && s.sid === note.scopeId);
  if (note.kind !== 'preference' || note.scope !== 'session' || !note.manual || note.state !== 'accepted' ||
      !source?.sid || !source.entryId || source.unavailable || note.id !== preferenceId(source.sid, source.entryId)) return;
  return source;
}

// A virtual, already-read receipt. Removing or forbidding a note cannot leave
// another durable copy in the reminders database, exports or notifications.
export function preferenceReceipts(book: Pick<TextMemoryBook, 'list'> | undefined, owner: string): CompanionAlert[] {
  if (!book?.list) return [];
  return book.list().flatMap((note): CompanionAlert[] => {
    if (note.scopeId !== owner) return [];
    const source = preferenceSource(note);
    if (!source) return [];
    const corrected = note.origin === 'corrected';
    return [{
      id: note.id, at: source.at ?? note.updatedAt, priority: 'normal', read: true, category: 'setting',
      title: (corrected ? '已更正' : '已记住') + ' · ' + note.topic, text: note.text,
      preference: { id: note.id, version: note.version, topic: note.topic, corrected },
    }];
  });
}
