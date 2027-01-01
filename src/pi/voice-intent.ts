import type { VoiceNavigation, VoiceReference } from './personal-voice-contract';
import type { WorkVoiceScope } from './work-voice-contract';

// Only an authenticated host may supply scope or bind a model interpretation
// to a call. The model never supplies an approval token, id, version or grant.
export type VoiceRoute = 'agent'|'desktop'|'ticket'|'invitation'|'watch'|'roster'|'outgoing'|'matter'|'workDesk'|'stopTask'|'fileCopies'|'localDelivery'|'goal';
export type VoicePlan = {
  route: VoiceRoute;
  /** Data for one selected tool. Each recipient validates its own contract. */
  args?: Record<string, unknown>;
  /** Optional in-utterance correction. Keep the original transcript separately. */
  text?: string;
};
export type VoiceIntent =
  | {kind:'approve'|'deny'|'discard'|'mute'|'interrupt'|'takeover'|'finish'|'blocked'|'clarify'}
  | {kind:'navigate';target:VoiceNavigation;after?:string;revision?:'scope'|'priority'|'rework'}
  | {kind:'outgoingReview';send:boolean} | {kind:'outgoingCancel'}
  | ({kind:'task'|'revise'; finish?:boolean} & VoicePlan)
  | {kind:'query';text?:string;finish?:boolean}
  | {kind:'review';text?:string;highlights?:string[];replace?:{from:string;to:string}}
  | {kind:'locate';text?:string;ambiguous:boolean;location?:Record<string,unknown>};

export type VoiceInterpretation = {
  surface:'personal'|'work';
  ownerId:string;
  callId:string;
  utterance:string;
  segments?:readonly string[];
  reference?:VoiceReference;
  manual?:string;
  invitation?:boolean;
  /** Read in main only to retrieve the exact invitation; remove before model transport. */
  boundInvitation?:import('./personal-voice-contract').VoiceInvitationTarget;
  pending?:{target:string;consequence:string;count?:number;unit?:string;spokenComplete:boolean};
  scope?:WorkVoiceScope;
  checkId?:string;
  busy?:boolean;
  editing?:boolean;
  dictated?:boolean;
  fileCopies?:boolean;
  goalBound?:boolean;
  ending?:boolean;
  context?:readonly string[];
  signal:AbortSignal;
};
export type VoiceInterpreter = (input:VoiceInterpretation)=>Promise<VoiceIntent|undefined>;
export type VoiceDispatch = Extract<VoiceIntent,{kind:'task'|'revise'}|{kind:'query'}>;
