import type { WatchCondition, WatchProgress, WatchReplyDeadline } from './companion-watch-rules';
export type { ContactChoice } from './companion-contacts';
// Renderer-facing capabilities of the single Personal owner. No credentials or raw grants.
export const sources = ['lark','files','browser','calendar','mail','work'] as const;
export type SourceKind = typeof sources[number];
export const dataClasses = ['chat','memory','apps','context','vision'] as const;
export type DataClass = typeof dataClasses[number];
export type Priority = 'normal'|'important'|'urgent';
export type LarkSource = 'document' | 'chat';
export type Grant = { watchOnly?:string[]; pausedLark?:LarkSource[]; enabled:boolean; watch?:boolean; workFiles?:boolean; scope:string; updatedAt:number };
export type SenseRule = { bundle:string; name:string; level:'deny'|'app'|'window'|'content'; vision:boolean };
// Indexed against the corresponding current list. Old profiles lack source metadata.
export type PreferenceOrigin = { field: 'focus' | 'exclude'; index: number; at: number; quote?: string };
export interface CompanionPrefs {
  preferenceOrigins?: PreferenceOrigin[];
  welcome:'new'|'skipped'|'complete'; name:string; role:string; focus:string[]; exclude:string[];
  proactiveConsent?:'declined'|'granted'; recentGoal?:string; suspendedUntil?:number;
  sceneReminders?:Partial<Record<'work'|'life','default'|'urgent'|'none'>>;
  proactive:boolean; modelId:string; monthlyLimit?:number;
  important:boolean; urgent:boolean; quietStart?:number; quietEnd?:number;
  sensing:boolean; suspended:boolean; autoContext:boolean; apps:SenseRule[];
  grants:Record<SourceKind,Grant>;
  modelGrants:Record<string,DataClass[]>;
  shortcut:string; login:boolean;
}
export type ProfileOption = {id:string; label:string; identity:string; active:boolean};
export type SourceSample = {scene?:'work'|'life'; kind:SourceKind; key:string; title:string; text:string; at:number; url?:string; validUntil?:number; priority?:Priority; categories?:DataClass[]};
export interface Preparation {
  invalidated?: import('./companion-preparation-changes').PreparationInvalidation;
  id:string; sessionId:string; title:string; reason:string; body:string; source:string;
  state:'ready'|'adopted'; created:number; published:number; expires:number;
  priority:Priority; adoptedAt?:number; version:number; goalId?:string; watchId?:string;
}
export type WatchTarget = {kind:SourceKind; object:string; filter?:string};
export interface MeetingPartyInput {
  name:string; role:string; quote?:string; target?:WatchTarget; sender?:string;
}
export interface MeetingInput {
  /** Local YYYY-MM-DD. All durations and day-relative clock times are minutes. */
  day:string; duration:number; parties:MeetingPartyInput[];
}
export interface MeetingReply {
  key:string; quote:string; at:number; source:'manual'|'lark'|'mail'; start?:number; end?:number;
}
export interface MeetingParty extends Omit<MeetingPartyInput,'quote'> {
  id:string; reply?:MeetingReply; revoked?:true; unavailable?:true;
}
export interface Meeting extends Omit<MeetingInput,'parties'> {
  parties:MeetingParty[]; status:'pending'|'conflict'|'aligned';
  start?:number; end?:number; gap?:number; askId?:string; body?:string; deliverable?:true;
}
export interface WatchResult {
  replyDeadline?: WatchReplyDeadline; replyReminderAt?: number;
  id:string; at:number; kind:'change'|'reply'; summary:string; dismissed?:boolean;
  comparison?:{current:number;limit:number;unit:string;label:string;details:string;kind?:'seats'|'count'};
  evidence:{title:string;quote:string;at:number;url?:string;original?:string}[];
  drafts:(Preparation & {watchId:string})[];
}
export interface MatterWatch {
  /** Host-bound result of a spoken follow-up, never a user-provided source grant. */
  voice?: { rosterTopic?: string; venueDraft?: true };
  condition?: WatchCondition; progress?: WatchProgress;
  roster?: import('./companion-roster-draft').RosterDraft;
  id:string; version:number; anchor:string; title:string; created:number; updated:number;
  deadline:number; targets:WatchTarget[]; state:'active'|'paused'|'stopped'|'handled'|'expired';
  reason?:string; lastChecked?:number; result?:WatchResult; archived?:Preparation[]; meeting?:Meeting;
}
export type WatchCommand =
 | {op:'watchCreate';proposalVersion?:number;condition?:WatchCondition;anchor:string;title:string;deadline:number;targets:WatchTarget[];meeting?:MeetingInput}
 | {op:'watchUpdate';condition?:WatchCondition;decision?:import('./companion-roster-draft').RosterDecision;id:string;version:number;action:'pause'|'resume'|'stop'|'handled'|'dismiss'|'change'|'reply'|'revoke'|'roster'|'snoozeReply';
      deadline?:number;targets?:WatchTarget[];partyId?:string;quote?:string};
export interface Outcome {
  id:string; title:string; body:string; at:number; stageId?:string;
  evidence?:{runId:string; goalVersion:number; stageTitle?:string; sessionId?:string; version?:number};
}
export interface Milestone {id:string; title:string; tasks:string[]; done:boolean}
export type GoalFollowup = 'periodic' | 'once' | 'progress';
export interface Goal {
  id:string; title:string; deadline?:number; state:'active'|'paused'|'cancelled'|'completed';
  stages:Milestone[]; progress:string; next:string; results:Outcome[]; updated:number; version:number;
  cadenceDays:number; due:number; lastNote?:string; followup?:GoalFollowup;
  /** Explicit local-calendar schedules keep their wall time across DST. */
  calendarSchedule?:true;
  repetitions?:{target:number; completed:number};
  /** Live chat control only. Never included in portable goal history. */
  activeRound?: string;
  created?:number;
  progressLog?:{id:string; at:number; text:string; stageId?:string; stageTitle?:string}[];
  planChanges?:{id:string; at:number; reason:string; summary:string}[];
  scheduleLog?:{id:string; at:number; kind:'coalesced'|'skipped'; from:number; through:number; count:number; reason:string}[];
}
export type CompanionRef = {kind:'preparation'|'goal';id:string;version:number};
export type ConflictDecision = 'manual'|'draft'|'snooze';
export type ScheduleConflict = {
  /** Candidate from the last calendar scan. Other participants' availability is unknown. */
  suggestion?:{start:number;end:number};
  slots:{start:number;end:number;source?:'work'|'life'|'lark'|'mail'}[];
  until:number;
  grants:{kind:SourceKind;epoch:number}[];
  decision?: ConflictDecision;
  remindAt?:number;
  version:number;
};
export type GoalRecap = { batch:string; version:number; due:number; count:number; expired:boolean };
export type CompanionAlert = {preference?:{id:string;version:number;topic:string;corrected:boolean};goalRecap?:GoalRecap; conflict?:ScheduleConflict;category?:'adoption'|'reminder'|'goal'|'setting';id:string; title:string; text:string; at:number; priority:Priority; target?:string; read?:boolean};
export type ContextSnippet = {bundle:string; name:string; title?:string; text?:string; image?:string; at:number};
export type MaterialPreview = {
  token:string; expires:number; model:string;
  items:{id:string; kind:SourceKind; title:string; summary:string; canExcerpt?:true; workExcerpt?:true}[];
};
export type MaterialSelection = {
  owner:string; revision:number; token:string; labels:string[]; expires:number; model:string;
};
export type SensePreview = {
  token:string; expires:number;
  windows:{id:string; label:string; content:boolean; vision:boolean}[];
  text?:string; image?:string;
};
export type SensePreviewCommand = {op:'sensePreview'} & (
  {action:'list'} | {action:'read';token:string;id:string;format:'text'|'image'} |
  {action:'save'|'discard';token:string}
);
export interface CompanionView {
  invitationSource?: {key:string;label:string;text:string;at?:number};
  contactChoices?: import('./companion-contacts').ContactChoice[];
  rosterOnce?:import('./personal-roster-once').RosterOnceView[];
  invitations?: import('./personal-invitation-contract').PersonalInvitation[];
  replyWatches?: import('./companion-reply-watches').ReplyWatchView[];
  matterPauses?: import('./personal-matter-pause-contract').PersonalMatterPauseView[];
  pendingWatch?: import('./renderer/personal-watch').WatchRequest;
  watches?:MatterWatch[];
  senseEpoch?:number; sensePreview?:SensePreview;
  materials?:MaterialPreview; selection?:MaterialSelection;
  owner:string; revision:number; prefs:CompanionPrefs; profiles:ProfileOption[]; used:number; reserved?:number; resetAt?:number;
  preparations:Preparation[]; goals:Goal[]; alerts:CompanionAlert[]; busy:boolean;
  senseStatus?:{app:boolean;window:boolean;content:boolean;vision:boolean;locked:boolean};
  sensingHistory?:{bundle?:string;name:string;at:number;level?:'app'|'window'|'content';vision?:true;skipped?:true}[];
  outgoing?:import('./companion-outgoing-contract').CompanionOutgoingView;
  pickedScope?:{kind:'files'|'work';scope:string}; trayActive?:boolean; mainProfileId?:string;
  sourceChecks?:Partial<Record<SourceKind,{checked:number[]; failed:number[]}>>;
  status?:string; apps?:{name:string;bundle:string}[]; sourceStatus?:Partial<Record<SourceKind,string>>;
  message?:string; contexts?:ContextSnippet[];
  dataPreview?: CompanionDataPreview;
  restoredMatters?: PortableMatter[];
}
export type GoalCommand =
 | {op:'goalCreate'; confirmationId?:string; title:string; deadline?:number; cadenceDays:number; followup?:GoalFollowup; stages?:string[]; due?:number; targetCount?:number}
 | {op:'goalUpdate'; id:string; version:number; action:'pause'|'resume'|'cancel'|'progress'|'complete'|'change'|'stopRound'|'skipNext'|'increment'; due?:number; targetCount?:number; roundId?:string; progress?:string; title?:string; deadline?:number; stageId?:string; cadenceDays?:number; followup?:GoalFollowup};
export const dataKinds = ['memories', 'conversation', 'matters'] as const;
export type DataKind = typeof dataKinds[number];
export type DataCommand = {
  op: 'data'; action: 'preview'|'export'|'delete'|'backup'|'restore'|'clear';
  kinds: DataKind[]; since?: number; until?: number; ticket?: string; previewFor?: 'delete'|'clear';
  includeProfile?: true;
  readable?: true;
};
export interface CompanionDataPreview {
  ticket: string; action: 'delete'|'clear'|'restore'; counts: Record<DataKind, number>;
  details: string[]; blocked?: string;
  profileCounts?: {fields:number; rules:number};
  /** Bound to this removal preview. Older hosts supplied only the total rule count. */
  removesExclusions?: boolean;
}
export interface PortableFile {name: string; at: number; version?: string; body?: string}
export interface PortableMatter {
  id: string; title: string; goal: string; created: number; updated: number;
  status?: 'todo'|'doing'|'done';
  tasks: {
    id: string; title: string; goal: string; summary: string; status: string;
    created: number; updated: number;
    runs: {id: string; at: number; status: string; summary: string}[];
    files: PortableFile[];
  }[];
  reports: {
    title: string; summary: string; body?: string; at: number;
    reportId?: string; taskId?: string; version?: number; files?: PortableFile[];
  }[];
}
export type CompanionCommand =
 | import('./personal-invitation-contract').InvitationCommand
 | import('./companion-reply-watches').ReplyWatchCommand
 | import('./personal-matter-pause-contract').PersonalMatterPauseCommand
 | {op:'dismissWatchProposal';anchor:string}
 | {op:'rosterOnce';id:string;version:number;decision:import('./companion-roster-draft').RosterDecision}
 | {op:'watchProposal';text:string;anchor?:string}
 | {op:'contactChoices';objects?:string[]}
 | WatchCommand
 | {op:'view'} | {op:'update'; reuseProactiveGrant?:true; patch:Partial<Omit<CompanionPrefs,'grants'|'modelGrants'|'preferenceOrigins'>>}
 | {op:'watchObjects';kind:SourceKind;scope:string;objects:string[]}
 | {op:'larkWatch';target:LarkSource;paused:boolean}
 | {op:'source';kind:SourceKind;enabled:boolean;scope:string;watch?:boolean;workFiles?:boolean}
 | {op:'model';identity:string;allow:DataClass[]}
 | {op:'openSourcePage';scope:string}
 | {op:'pickSourceScope';kind:'files'|'work'} | {op:'openOverlay'}
 | SensePreviewCommand
 | {op:'materialPreview'; kinds:SourceKind[]; busyOnly:boolean; targets?:WatchTarget[]}
 | {op:'materialPreview'; workExcerpt:{token:string;id:string}}
 | {op:'materialSelect'; token:string; ids:string[]; onceFor?:string; chatRequest?:string}
 | {op:'materialClear'; token:string}
 | {op:'applications'} | {op:'sample';kind:SourceKind}
 | {op:'revise';id:string;version:number;text:string}
 | {op:'run'} | {op:'adopt'|'ignore';id:string;version:number}
 | {op:'conflict'; id:string; version:number; decision:ConflictDecision}
 | {op:'read';id:string} | GoalCommand | DataCommand | import('./companion-outgoing-contract').CompanionOutgoingCommand;
export type CompanionRequest={owner:string; command:CompanionCommand; revision?:number};
export type CompanionRun=(cmd:CompanionCommand)=>Promise<CompanionView>;
export interface CompanionProps {view:CompanionView; run:CompanionRun; onChat:(item?:Preparation|Goal)=>void}
export const sourceLabels:Record<SourceKind,string>={lark:'飞书',files:'本地文件',browser:'浏览器',calendar:'系统日历',mail:'邮件',work:'Work 项目'};
export const classLabels:Record<DataClass,string>={chat:'对话与附件',memory:'记忆与画像',apps:'应用信息',context:'电脑感知',vision:'视觉资料'};
