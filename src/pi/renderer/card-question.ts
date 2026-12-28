import type { Pending } from '../shared';

export type Choice = { options: string[]; value: string };
export const timeChoice = (option: string) => /(?:[01]?\d|2[0-3])[:：][0-5]\d/u.test(option);

// The model owns each request and its raw answer. A label can mention the
// previous choice only when the current question explicitly names it.
export function confirmChoice(pending: Pending, previous?: Choice) {
  const { title, options } = pending;
  if (!previous || pending.kind !== 'question' || pending.tool !== 'ask_user' ||
      options?.length !== 2 || !previous.options.includes(previous.value) ||
      !title.includes(previous.value) || previous.options.some(value => value !== previous.value &&
        title.includes(value) && !previous.value.includes(value))) return;
  const confirm = options.find(value => /^确认(?:选择|时段|偏好|选项)?$/u.test(value));
  const cancel = options.find(value => /^取消(?:选择|时段|偏好|选项)?$/u.test(value));
  if (!confirm || !cancel) return;
  const time = timeChoice(previous.value);
  const period = time && /^(上午|下午|中午|晚上|傍晚|早晨)\s*\d/u.exec(previous.value)?.[1];
  const uniquePeriod = period && previous.options.filter(option => option.startsWith(period)).length === 1;
  return {
    confirm, cancel, label: uniquePeriod ? '确认' + period + '场' : '确认 ' + previous.value,
    change: time ? '换个时段' : '重新选择',
    alternatives: previous.options.filter(value => value !== previous.value),
  };
}

export const reselectAnswer = (option: string) => '改选为「' + option + '」，请重新确认。';

type QuestionMemory = {
  replies: Map<string, string>;
  choice?: Choice;
  turn: string;
};
const memory = new Map<string, QuestionMemory>();
export function questionMemory(id: string, turn: string) {
  const current = memory.get(id);
  if (current?.turn === turn) return current;
  const fresh: QuestionMemory = { turn, replies: new Map() };
  memory.set(id, fresh);
  return fresh;
}
export function pruneQuestionMemory(active: ReadonlySet<string>) {
  for (const id of memory.keys()) if (!active.has(id)) memory.delete(id);
}
