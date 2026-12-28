import { voicePrefix } from '../personal-voice-contract';
import { routeWorkVoice, workVoiceKind } from '../work-voice-policy';
import type { QueueItem, Session } from '../shared';
import type { WorkVoiceScope } from '../work-voice-contract';

export function expiredConsent(scope:WorkVoiceScope | undefined, session?:Pick<Session,'status'>) {
  return scope==='steer' && !['starting','running','waiting'].includes(session?.status ?? '');
}

// Highlight only literal constraints. Never synthesize an object or correct
// recognition errors in the statement that will be sent to the host.
export function adjustmentReview(text:string) {
  const route=routeWorkVoice(text,'steer');
  const exclusive = /(?:只(?:能|要|需)?|仅(?:仅|限)?)(?=.{2})/u;
  const hasExclusive = exclusive.test(text);
  const words=text.split(/([，,。！!;；\n])/u).map(part=>{
    const emphasis = hasExclusive ? exclusive.test(part) : /不动|不变|不改|保留|不要|别改|原样/u.test(part);
    return {text:part,emphasis};
  });
  const vague=/(?:这[个处里块儿]|那[个处里块儿]|它|调整|修改|优化|更新|重新|改成|改为|换成|改下|只改|改)(?:一下|一点)?[啊吧呀呢嘛。！!，,\s]*$/u;
  const noObject=/^(?:麻烦|请|帮我|你|先|只|仅|再)*(?:调整|修改|改|优化|更新|缩小|放大|调小|调大)(?:一下|一点|一些|个|下|这里|那里|这个|那个)+[。！!，,\s]*$/u;
  const blocked=route.kind!=='review' || vague.test(text.trim()) || noObject.test(text.trim());
  return {words,blocked};
}

export function voiceQueueText(item:Pick<QueueItem,'id'|'text'>) {
  return workVoiceKind(item.id)==='adjust' && item.text.startsWith(voicePrefix)
    ? item.text.slice(voicePrefix.length) : item.text;
}
