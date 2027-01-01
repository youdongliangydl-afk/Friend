import type { VoiceMode } from './personal-voice-contract';

/** Only host-generated turn and request handles cross this boundary. */
export type WorkVoiceScope = 'conversation' | 'steer' | 'locate';
export interface WorkVoiceTarget {
  sessionId: string;
  workspace: string;
  callId: string;
}
export type InspectionTarget = {
  view:'code'|'region'|'choose';
  line?:number;
  path?:string;
};
export type WorkVoiceRequest =
  | { op:'checkEdit'; sessionId:string; workspace:string; requestId:string; revision:number; text:string }
  | { op:'select'; sessionId?:string; workspace?:string; checkId?:string }
  | (WorkVoiceTarget & (
    | { op:'start'; scope: WorkVoiceScope; checkId?:string }
    | { op:'mute'|'resume'|'interrupt'|'finish'|'close'|'offline'|'online' }
    | { op:'recheck'; turnId:string; requestId:string }
    | { op:'editing'; turnId:string }
    | { op:'submit'|'verify'; turnId:string; text:string }
    | { op:'discard'; turnId:string }
  ));
export type WorkVoiceEvent = Pick<WorkVoiceTarget,'sessionId'|'callId'> & (
  | { type:'state'; mode:VoiceMode; label:string; subtitle?:string; issue?:'permission'|'assets'|'device'|'connection' }
  | { type:'level'; level:number }
  | { type:'review'; turnId:string; text:string; highlights?:string[]; blocked?:boolean }
  | { type:'submitted'; turnId:string; text:string }
  | { type:'discarded'; turnId:string }
  | { type:'locate'; turnId:string; checkId:string; target:InspectionTarget }
  | { type:'receipt'; turnId:string; requestId:string; status:'queued'|'received'|'unknown' }
);

export type WorkVoiceStatus = Extract<WorkVoiceEvent, {type:'receipt'}>['status'];
