import { voicePrefix } from '../personal-voice-contract';
import { protectedVoiceValue, workVoiceKind } from '../work-voice-policy';
import type { Message, QueueItem, Session } from '../shared';
import type { WorkCall } from './useWorkCall';
import type { WorkVoiceScope } from '../work-voice-contract';

export function expiredConsent(scope:WorkVoiceScope | undefined, session?:Pick<Session,'status'>) {
  return scope==='steer' && !['starting','running','waiting'].includes(session?.status ?? '');
}

// Highlight only unique, verbatim spans. Never rewrite an edit or
// reconstruct intent from the words in this view.
export function adjustmentReview(text:string, highlights:string[] = []) {
  const blocked=!text.trim() || text.length>5000 || text.includes('\0') || protectedVoiceValue(text);
  const words:{text:string;emphasis:boolean}[]=[];
  let start=0;
  for(const span of highlights) {
    const index=text.indexOf(span);
    if(!span || index<start || index!==text.lastIndexOf(span))continue;
    if(index!==start)words.push({text:text.slice(start,index),emphasis:false});
    words.push({text:span,emphasis:true});
    start=index+span.length;
  }
  words.push({text:text.slice(start),emphasis:false});
  return {words,blocked};
}

export function voiceQueueText(item:Pick<QueueItem,'id'|'text'>) {
  return workVoiceKind(item.id)==='adjust' && item.text.startsWith(voicePrefix)
    ? item.text.slice(voicePrefix.length) : item.text;
}

// A queue row may outlive its call. Do not attach a different call's meter
// or combine its controls with a previous or uncertain instruction.
export function ownsQueuedCall(model:WorkCall | undefined, item:QueueItem) {
  const receipt=model?.receipt;
  const call=model?.call;
  return item.status==='queued' && workVoiceKind(item.id)==='adjust' &&
    !!call && call.scope==='conversation' && !model.review && !model.consent &&
    receipt?.status==='queued' && receipt.requestId===item.id &&
    receipt.callId===call.callId && receipt.sessionId===call.sessionId &&
    call.sessionId===model.session.id && call.workspace===model.session.workspace;
}

export function endedWithCheck(messages: readonly Message[]) {
  for(let i=messages.length-1;i>=0;i--) {
    const message=messages[i];
    if(message.priorWorkspace || message.role==='user') break;
    if(message.role==='tool') return message.tool==='run_tests' && !message.running &&
      (message.outcome==='ok' || message.outcome==='failed' || message.outcome==='error');
  }
  return false;
}
