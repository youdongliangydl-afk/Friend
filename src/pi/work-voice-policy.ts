import type { VoiceIntent } from './voice-intent';
import type { InspectionTarget, WorkVoiceScope } from './work-voice-contract';
import type { Session } from './shared';

/** Trusted IDs are allocated in WorkVoiceService. A forged ID can only
 * narrow a normal input. Neither text nor model output grants a capability. */
export type WorkVoiceKind = 'query' | 'adjust';
export function workVoiceKind(id?:string): WorkVoiceKind | undefined {
  const match = /^work-voice-(query-)?[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.exec(id ?? '');
  return match ? match[1] ? 'query' : 'adjust' : undefined;
}

const answerTools = new Set(['read','read_image','list','grep','read_batch']);
const changeTools = new Set(['write','edit','run_tests','run_shell','ask_user','update_plan']);
export function workVoiceToolAllowed(kind:WorkVoiceKind | undefined, name:string) {
  return !kind || answerTools.has(name) || (kind==='adjust' && changeTools.has(name));
}

export function workVoiceSession(s:(Session & {readFiles?:readonly string[]}) | undefined) {
  return !!s && s.kind==='chat' && !s.taskId && !s.managed && !s.takeover && !s.parentId &&
    !s.isChild && !s.detachedAssignment && !s.privateAssignmentHistory && !s.projectDiagnosis &&
    !s.archived && !s.readFiles && !s.delegationRoot && !s.goal && !s.quota &&
    (!s.workMode || s.workMode==='normal');
}

// A one-way local redaction gate. Never use a match to pick a tool or to
// authorize anything. Suppress captions and provider input alike.
export function protectedVoiceValue(text:string) {
  const value=text.normalize('NFKC');
  return /(?:密码|口令|验证码|密钥|私钥|令牌|密码串|银行卡|身份证|助记词|登录码|密码是|\b(?:api[\s_-]*key|access[\s_-]*token|pass(?:word|code)|secret|bearer|otp|pin\s*[:=])\b)|\b(?:sk|pk)[-_][\w-]{12,}|\b[\da-f]{32,}\b|(?:^|\D)\d{11,19}(?!\d)|^\s*\d{4,8}\s*[。.!]?$/iu.test(value);
}

/** Check the model's typed inspection constraints. No field here can point
 * the reader at a file outside the diagnostic already open on screen. */
export function inspectionTarget(intent:Extract<VoiceIntent,{kind:'locate'}>):InspectionTarget | undefined {
  if (intent.ambiguous === true) return {view:'choose'};
  const location=intent.location;
  if (intent.ambiguous!==false || !location ||
    Object.keys(location).some(k=>!['view','line','path'].includes(k))) return;
  const {view,line,path}=location;
  if(view==='choose'||view==='region')return line===undefined && path===undefined ? {view} : undefined;
  if(view!=='code' || (line!==undefined && (typeof line!=='number'||!Number.isSafeInteger(line)||line<1)) ||
    (path!==undefined && (typeof path!=='string'||!path.trim()||path.length>512||path.includes('\0'))))return;
  return {view,...(line!==undefined && {line}),...(path!==undefined && {path})};
}

/** Tool output never grants access to a new session, an executor or a
 * previously queued action. Positive answers belong only to draft review. */
export function workVoiceAction(intent:VoiceIntent|undefined,scope:WorkVoiceScope,draft:boolean) {
  if (!intent) return {kind:'clarify'} as const;
  switch(intent.kind) {
    case 'finish':case 'discard':case 'blocked':case 'clarify':return intent;
    case 'mute':case 'interrupt':if(scope==='conversation')return intent;break;
    case 'query':if(scope==='conversation' && !draft)return intent;break;
    case 'review':if(scope!=='locate')return intent;break;
    case 'locate':if(scope!=='steer' && !draft)return intent;break;
    case 'approve':case 'deny':
      if(scope==='conversation' && draft && Object.keys(intent).length===1)return intent;
  }
  return {kind:'clarify'} as const;
}

// Models may include unchanged context on either side of the edit. Only
// the newly introduced characters must come from the current utterance.
export function spokenReplacement(utterance:string,from:string,to:string) {
  if(typeof from!=='string'||typeof to!=='string'||!from.trim()||!to.trim()||
     from.length>5000||to.length>5000||from===to)return false;
  const a=Array.from(from),b=Array.from(to);
  const max=Math.min(a.length,b.length);
  let left=0,right=0;
  while(left<max&&a[left]===b[left])left++;
  while(left+right<max&&a[a.length-1-right]===b[b.length-1-right])right++;
  const added=b.slice(left,b.length-right).join('');
  return !!added.trim() && utterance.includes(added);
}

/** Never replace an existing draft with a fragment of the latest utterance.
 * Match the original only once, splice as data (including literal '$'), and
 * retain every untouched part of the review. */
export function workDraftText(intent:Extract<VoiceIntent,{kind:'review'}>,utterance:string,previous?:string) {
  let text:string;
  if(previous===undefined) {
    if(intent.replace!==undefined)return;
    text=(intent.text??utterance).trim();
    if(!utterance.includes(text))return;
  }else{
    if(intent.text!==undefined || !intent.replace)return;
    const {from,to}=intent.replace;
    if(!spokenReplacement(utterance,from,to))return;
    const at=previous.indexOf(from);
    if(at<0 || at!==previous.lastIndexOf(from))return;
    text=previous.slice(0,at)+to+previous.slice(at+from.length);
  }
  if(text.trim() && text.length<=5000 && !text.includes('\0') && !protectedVoiceValue(text))return text;
}
