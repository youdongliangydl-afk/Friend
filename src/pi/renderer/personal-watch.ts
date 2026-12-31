import {
  sources, sourceLabels, type CompanionView, type MatterWatch, type Preparation, type WatchTarget,
} from '../companion-contract';
import { remainingTokens } from '../companion-budget';
import { sourceObjects, watchedObjects } from '../companion-source-access';
import type { PersonalContinuityView } from '../personal-continuity-contract';
import type { Message } from '../shared';
import { goalDateField, proposeGoal } from './goal-proposal';

export type WatchRequest = { owner: string; title: string; anchor: string; created: number; deadline?: number; meeting?: true };
export type WatchEdit = { owner: string; id: string; version: number; watchId: string; title: string; text?: string };
export const watchStates = {
  active: '跟进中', paused: '已暂停', stopped: '已结束', handled: '已处理', expired: '已到期',
};

// A proposal never authorizes anything. Leave quoted, ambiguous and one-shot
// requests, project checks, and goal schedules on their existing paths.
export function watchRequest(owner: string, message: string, now = Date.now()): WatchRequest | undefined {
  const title = message.replace(/^【语音转写】/, '').trim();
  const text = title.normalize('NFKC').replace(/[ \t]/g, '');
  // Require both a scheduling request and a group. A generic “对一下时间”
  // or a quoted example must stay in the ordinary conversation.
  const meeting = /^(?:请你?|麻烦|帮我|替我|给我)*(?:对(?:一下|齐)|协调|核对|安排|约|持续(?:关注|跟进)|跟进|盯着)/u.test(text) &&
    /(?:时间|档期|空档|空闲|哪天有空)/u.test(text) &&
    /(?:多[方人]|各方|大家|[二两三四五六七八2-8][方人位]|[\p{L}]{1,12}[、和与][\p{L}]{1,12}的(?:时间|档期))/u.test(text);
  if (!owner || title.length > 2000 ||
      !meeting && !/^(?:请|请你|麻烦|帮我|替我|给我)*(?:盯着|留意一下后续|持续(?:关注|跟进|留意)|一直(?:关注|跟进|盯着))[^，,。！!;；]+/u.test(text) ||
      /[\n?「」“”"'〈〉]|假如|如果|比如|例如|假设|能否|怎么|如何|吗[。!]?$|(?:不要|不用|取消|停止|别再)(?:继续|持续|一直)?(?:跟进|关注|盯|留意)|仅(?:查|看|读)|只(?:查|看|读|跟进|需)?(?:这|一)次|这一次|一次性|长期目标|本项目|这个项目|每(?:隔|\d+分钟)|[.](?:csv|tsv)\b/iu.test(text))
    return;
  // Reuse the local calendar parser only for a single explicit date and
  // clock. A phrase such as “until the event starts” needs user input.
  const tail = text.match(/(?:截至|直到|截止到?|到)([^,。!;]+)[。!]?$/u)?.[1];
  let deadline: number | undefined;
  if (tail && /^(?:(?:这|下|本)?(?:周|星期|礼拜)[一二三四五六日天]|今天|明天|后天|(?:\d{4}[年/-])?\d{1,2}[月/-]\d{1,2}[日号]?)(?:早上|下午|上午|晚上|中午|凌晨)?(?:\d{1,2}:\d{2}|[一二三四五六七八九十两\d]{1,3}点(?:半|\d{1,2}分?)?)$/u.test(tail)) {
    const { fields } = proposeGoal(tail, now);
    const field = fields.deadline || fields.due;
    const at = Date.parse(field);
    if (at > now && goalDateField(at) === field) deadline = at;
  }
  return { owner, title, created: now, anchor: crypto.randomUUID(), deadline, ...(meeting && { meeting: true }) };
}

export function watchOptions(view: CompanionView): WatchTarget[] {
  return sources.flatMap(kind => {
    const grant = view.prefs.grants[kind];
    if (kind === 'work' || !grant) return [];
    const scope = sourceObjects(kind, grant.scope);
    return watchedObjects(kind, grant)
      .filter(object => !view.sourceChecks?.[kind]?.failed.includes(scope.indexOf(object)))
      .map(object => ({ kind, object }));
  });
}

export function targetName(target: WatchTarget) {
  const label = target.kind === 'lark'
    ? target.object.startsWith('oc_') ? '飞书会话' : '飞书文档'
    : sourceLabels[target.kind];
  return label + ' · ' + target.object;
}

export function sameTarget(a: WatchTarget, b: WatchTarget) {
  return a.kind === b.kind && a.object === b.object;
}

export function watchUnavailable(view: CompanionView) {
  const prefs = view.prefs;
  if (!prefs.proactive) return { message: '主动工作未开启。开启后会使用模型额度。', section: '主动工作' } as const;
  if (remainingTokens(prefs.monthlyLimit, view) <= 0)
    return { message: '本月主动工作预算不足。', section: '主动工作' } as const;
  const id = prefs.modelId || view.mainProfileId;
  const profile = view.profiles.find(p => id ? p.id === id : p.active);
  const allowed = profile && prefs.modelGrants[profile.identity];
  if (!allowed?.includes('chat') || !allowed.includes('apps'))
    return { message: '跟进需要允许所选模型使用对话和应用信息。', section: '外部模型' } as const;
  if (!watchOptions(view).length)
    return { message: '还没有可主动关注的资料。', section: '应用与服务' } as const;
}

export function watchDraft(view: CompanionView, edit: WatchEdit, now = Date.now()) {
  if (view.owner !== edit.owner) return;
  const watch = view.watches?.find(w => w.id === edit.watchId);
  if (!watch || watch.result?.dismissed || watch.deadline <= now || !['active', 'paused'].includes(watch.state)) return;
  return watch.result?.drafts.find(d => d.watchId === watch.id && d.id === edit.id &&
    d.version === edit.version && d.expires > now);
}

export function reviewableDrafts(watch: MatterWatch, now: number): Preparation[] {
  return watch.result?.drafts.filter(item => item.watchId === watch.id &&
    (item.state === 'adopted' || item.expires > now)) ?? [];
}

export type WatchCard = { id: string; at: number; title: string } & (
  { type: 'ask'; request: WatchRequest } | { type: 'scope' | 'result'; watch: MatterWatch } |
  { type: 'once'; plan: PersonalContinuityView }
);
export const onceMessageId = (plan: PersonalContinuityView) => 'personal-once-' + plan.id;
export function anchoredOnce(plan: PersonalContinuityView) {
  return !plan.repeatMinutes && Number.isFinite(plan.createdAt);
}

export function watchCards(view?: CompanionView, plans?: PersonalContinuityView[], request?: WatchRequest) {
  const entries: WatchCard[] = [];
  const watches = view?.watches ?? [];
  if (request && view?.owner === request.owner && !watches.some(w => w.anchor === request.anchor))
    entries.push({ type: 'ask', id: 'watch-' + request.anchor, at: request.created, title: request.title, request });
  for (const watch of watches) {
    entries.push({ type: 'scope', id: 'watch-' + watch.anchor, at: watch.created, title: watch.title, watch });
    if (watch.result && !watch.result.dismissed)
      entries.push({ type: 'result', id: 'watch-result-' + watch.id, at: watch.result.at, title: watch.result.summary, watch });
  }
  for (const plan of plans ?? []) if (anchoredOnce(plan))
    entries.push({ type: 'once', id: onceMessageId(plan), at: plan.createdAt!, title: plan.title, plan });
  return new Map(entries.sort((a, b) => a.at - b.at).map(entry => [entry.id, entry]));
}

// Conversation-only entries never become part of a subsequent model input.
// Preserve the source's message order even when the system clock moves back.
export function withWatchCards(messages: Message[], cards: Map<string, WatchCard>) {
  if (!cards.size) return messages;
  const added: Message[] = Array.from(cards.values(), ({ id, at, title }) =>
    ({ id, at, role: 'assistant', text: title }));
  let index = 0;
  const merged: Message[] = [];
  for (const message of messages) {
    while (index < added.length && added[index].at < message.at) merged.push(added[index++]);
    merged.push(message);
  }
  return merged.concat(added.slice(index));
}
