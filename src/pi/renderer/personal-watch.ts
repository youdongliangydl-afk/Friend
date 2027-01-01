import {
  sources, sourceLabels, type CompanionView, type MatterWatch, type Preparation, type WatchTarget,
} from '../companion-contract';
import { remainingTokens } from '../companion-budget';
import { isReplyWatchAnchor } from '../companion-reply-intent';
import { sourceObjects, watchedObjects } from '../companion-source-access';
import type { PersonalContinuityView } from '../personal-continuity-contract';
import type { Message } from '../shared';
import { needsWatchCondition, watchCondition, watchConditionAnswer, watchEnd, type WatchCondition } from '../companion-watch-rules';
import { parseMeetingRequest } from './personal-meeting-draft';

export type WatchRequest = {
  voice?: {
    version?: number; meeting?: import('./personal-meeting-draft').MeetingDraft; useLark?: boolean;
    topic?: string; roster?: true; venueDraft?: true; source?: 'files'|'calendar'|'mail'|'browser'|'larkChat'|'larkDoc';
  };
  owner: string; title: string; anchor: string; created: number; deadline?: number;
  meeting?: true; condition?: WatchCondition; askCondition?: true; supplemented?: string[];
};
export type WatchEdit = { owner: string; id: string; version: number; watchId: string; title: string; text?: string };
export const watchStates = {
  active: '跟进中', paused: '已暂停', stopped: '已结束', handled: '已处理', expired: '已到期',
};

// A proposal never authorizes anything. Leave quoted, ambiguous and one-shot
// requests, project checks, and goal schedules on their existing paths.
export function watchRequest(owner: string, message: string, now = Date.now()): WatchRequest | undefined {
  const title = message.replace(/^【语音转写】/, '').trim();
  const text = title.normalize('NFKC').replace(/[ \t]/g, '');
  if (!owner || title.length > 2000 ||
      /[\n?「」“”"'〈〉]|假如|比如|例如|假设|能否|怎么|如何|吗[。!]?$|(?:不要|不用|取消|停止|别再)(?:继续|持续|一直)?(?:跟进|关注|盯|留意)|仅(?:查|看|读)(?!刚|已|这份|这里)|只(?:查|看|读|跟进|需)?(?:这|一)次|这一次|一次性|长期目标|本项目|这个项目|每(?:隔|\d+分钟)/iu.test(text))
    return;
  const draft = parseMeetingRequest(title, now);
  const meeting = !!draft;
  const ongoing = /^(?:接下来|之后|这几天|这两天|先)?(?:请你?|麻烦|帮我|替我|给我)*(?:盯(?:着|一下)|留意(?:一下|下)|持续(?:关注|跟进|留意)|一直(?:关注|跟进|盯着))/u.test(text);
  if (!meeting && !ongoing) return;
  const condition = meeting ? undefined : watchCondition(title);
  const askCondition = !meeting && !condition && needsWatchCondition(title);
  if (!meeting && /如果|要是/u.test(text) && !condition && !askCondition) return;
  const deadline = meeting ? draft?.deadline : watchEnd(title, now);
  return { owner, title, created: now, anchor: crypto.randomUUID(), deadline,
    ...(meeting && { meeting: true }), ...(condition && { condition }), ...(askCondition && { askCondition: true }) };
}

export function watchSupplement(request: WatchRequest, message: string, now = Date.now()): WatchRequest | undefined {
  const text = message.replace(/^【语音转写】/u, '').trim();
  if (request.meeting || text.length > 160 || /[\n?？]|不要|不用|别|取消/u.test(text)) return;
  const condition = request.askCondition ? watchConditionAnswer(text) : undefined;
  const deadline = request.deadline === undefined ? watchEnd(text, now) ??
    (!/[，,。；;！!]/u.test(text.replace(/[。！!]$/u, '')) ? watchEnd('跟到' + text, now) : undefined) : undefined;
  if (!condition && !deadline) return;
  return { ...request, ...(condition && { condition, askCondition: undefined }),
    ...(deadline && { deadline }), supplemented: [...request.supplemented ?? [], text] };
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

export function suggestedWatchTargets(choices: WatchTarget[], title: string, voice?: WatchRequest['voice']) {
  if (voice) {
    const named = choices.filter(target => !voice.source || target.kind === voice.source ||
      target.kind === 'lark' && (target.object.startsWith('oc_') ? 'larkChat' : 'larkDoc') === voice.source);
    return named.length === 1 ? [{...named[0], ...(voice.topic && {filter:voice.topic})}] : [];
  }
  const restricted = /(?:仅|只)(?:看|读|查|关注)(?:刚才|已|之前)?(?:授权的)?(本地文件|飞书文档|飞书会话|邮件|日历|网页)/u.exec(title)?.[1];
  const kind = restricted && ({
    本地文件: ['files'], 飞书文档: ['lark'], 飞书会话: ['lark'],
    邮件: ['mail'], 日历: ['calendar'], 网页: ['browser'],
  } as Record<string, string[]>)[restricted];
  const named = kind ? choices.filter(target => kind.includes(target.kind) &&
    (restricted !== '飞书文档' || !target.object.startsWith('oc_')) &&
    (restricted !== '飞书会话' || target.object.startsWith('oc_'))) : choices;
  if (named.length !== 1) return [];
  const [choice] = named;
  const topic = /(?:仅|只)(?:看|读|查|关注)\s*([\p{L}\p{N}· _-]{2,50}?)(?:的)?(?:报名表|报名名单)(?=$|[，,。！!；;])/u.exec(title)?.[1].trim();
  return topic && ['files','lark','browser'].includes(choice.kind) && !/^(?:刚才|这份|那个|这个|这一份)/u.test(topic)
    ? [{ ...choice, filter: topic }] : named;
}

export function targetName(target: WatchTarget, view?: CompanionView) {
  const label = target.kind === 'lark'
    ? target.object.startsWith('oc_') ? '飞书会话' : '飞书文档'
    : sourceLabels[target.kind];
  const name = view?.contactChoices?.find(choice => sameTarget(choice.target, target))?.label;
  if (name) return name;
  if (target.kind === 'lark') return label;
  const leaf = target.kind === 'files' && target.object.split('/').filter(Boolean).at(-1);
  return label + ' · ' + (leaf || target.object);
}

export function sameTarget(a: WatchTarget, b: WatchTarget) {
  return a.kind === b.kind && a.object === b.object;
}

export function watchUnavailable(view: CompanionView) {
  const prefs = view.prefs;
  if (!prefs.proactive) return { message: '主动工作未开启。', section: '主动工作' } as const;
  if (remainingTokens(prefs.monthlyLimit, view) <= 0)
    return { message: '本月主动工作预算不足。', section: '主动工作' } as const;
  const id = prefs.modelId || view.mainProfileId;
  const profile = view.profiles.find(p => id ? p.id === id : p.active);
  const allowed = profile && prefs.modelGrants[profile.identity];
  if (!allowed?.includes('chat') || !allowed.includes('apps'))
    return { message: '待授权 · 对话与应用', section: '外部模型' } as const;
  if (!watchOptions(view).length)
    return { message: '待授权 · 跟进资料', section: '应用与服务' } as const;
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
    if (isReplyWatchAnchor(watch.anchor)) continue;
    entries.push({ type: 'scope', id: 'watch-' + watch.anchor, at: watch.created, title: watch.title, watch });
    const result = watch.result && !watch.result.dismissed ? watch.result : undefined;
    if (result || watch.roster)
      entries.push({ type: 'result', id: 'watch-result-' + watch.id,
        at: result?.replyReminderAt ?? result?.at ?? watch.roster!.at,
        title: result?.summary ?? '名单草稿', watch });
  }
  for (const plan of plans ?? []) if (anchoredOnce(plan))
    entries.push({ type: 'once', id: onceMessageId(plan), at: plan.createdAt!, title: plan.title, plan });
  return new Map(entries.sort((a, b) => a.at - b.at).map(entry => [entry.id, entry]));
}

// Conversation-only entries never become part of a subsequent model input.
// Preserve the source's message order even when the system clock moves back.
export function withWatchCards(messages: Message[], cards: ReadonlyMap<string, Pick<WatchCard, 'id'|'at'|'title'>>) {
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
