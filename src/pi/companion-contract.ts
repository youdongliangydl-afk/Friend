// Renderer-facing capabilities of the single Personal owner. No credentials or raw grants.
export const sources = ['lark','files','browser','calendar','mail','work'] as const;
export type SourceKind = typeof sources[number];
export const dataClasses = ['chat','memory','apps','context','vision'] as const;
export type DataClass = typeof dataClasses[number];
export type Priority = 'normal'|'important'|'urgent';
export type Grant = { enabled:boolean; watch?:boolean; scope:string; updatedAt:number };
export type SenseRule = { bundle:string; name:string; level:'deny'|'app'|'window'|'content'; vision:boolean };
export interface CompanionPrefs {
  welcome:'new'|'skipped'|'complete'; name:string; role:string; focus:string[]; exclude:string[];
  proactiveConsent?:'declined'|'granted'; recentGoal?:string; suspendedUntil?:number;
  sceneReminders?:Partial<Record<'work'|'life','default'|'urgent'|'none'>>;
  proactive:boolean; mode:'light'|'balanced'|'active'; modelId:string; dailyLimit?:number;
  important:boolean; urgent:boolean; quietStart?:number; quietEnd?:number;
  sensing:boolean; suspended:boolean; autoContext:boolean; apps:SenseRule[];
  grants:Record<SourceKind,Grant>;
  modelGrants:Record<string,DataClass[]>;
  shortcut:string; login:boolean;
}
export type ProfileOption = {id:string; label:string; identity:string; active:boolean};
export type SourceSample = {scene?:'work'|'life'; kind:SourceKind; key:string; title:string; text:string; at:number; url?:string; validUntil?:number; priority?:Priority; categories?:DataClass[]};
export interface Preparation {
  id:string; sessionId:string; title:string; reason:string; body:string; source:string;
  state:'ready'|'adopted'; created:number; published:number; expires:number;
  priority:Priority; adoptedAt?:number; version:number; goalId?:string;
}
export interface Outcome {
  id:string; title:string; body:string; at:number; stageId?:string;
  evidence?:{runId:string; goalVersion:number; stageTitle?:string; sessionId?:string; version?:number};
}
export interface Milestone {id:string; title:string; tasks:string[]; done:boolean}
export interface Goal {
  id:string; title:string; deadline?:number; state:'active'|'paused'|'cancelled'|'completed';
  stages:Milestone[]; progress:string; next:string; results:Outcome[]; updated:number; version:number;
  cadenceDays:number; due:number; lastNote?:string;
  created?:number;
  progressLog?:{id:string; at:number; text:string; stageId?:string; stageTitle?:string}[];
  planChanges?:{id:string; at:number; reason:string; summary:string}[];
  scheduleLog?:{id:string; at:number; kind:'coalesced'|'skipped'; from:number; through:number; count:number; reason:string}[];
}
export type CompanionRef = {kind:'preparation'|'goal';id:string;version:number};
export type CompanionAlert = {category?:'adoption'|'reminder'|'goal'|'setting';id:string; title:string; text:string; at:number; priority:Priority; target?:string; read?:boolean};
export type ContextSnippet = {bundle:string; name:string; title?:string; text?:string; image?:string; at:number};
export type MaterialPreview = {
  token:string; expires:number; model:string;
  items:{id:string; kind:SourceKind; title:string; summary:string}[];
};
export type MaterialSelection = {
  owner:string; revision:number; token:string; labels:string[]; expires:number; model:string;
};
export interface CompanionView {
  materials?:MaterialPreview; selection?:MaterialSelection;
  owner:string; revision:number; prefs:CompanionPrefs; profiles:ProfileOption[]; used:number;
  preparations:Preparation[]; goals:Goal[]; alerts:CompanionAlert[]; busy:boolean;
  senseStatus?:{app:boolean;window:boolean;content:boolean;vision:boolean;locked:boolean};
  sensingHistory?:{bundle?:string;name:string;at:number;level?:'app'|'window'|'content';vision?:true;skipped?:true}[];
  outgoing?:import('./companion-outgoing-contract').CompanionOutgoingView;
  pickedScope?:{kind:'files'|'work';scope:string}; trayActive?:boolean; mainProfileId?:string;
  status?:string; apps?:{name:string;bundle:string}[]; sourceStatus?:Partial<Record<SourceKind,string>>;
  message?:string; contexts?:ContextSnippet[];
  dataPreview?: CompanionDataPreview;
  restoredMatters?: PortableMatter[];
}
export type GoalCommand =
 | {op:'goalCreate'; confirmationId?:string; title:string; deadline?:number; cadenceDays:number; stages?:string[]}
 | {op:'goalUpdate'; id:string; version:number; action:'pause'|'resume'|'cancel'|'progress'|'complete'|'change'; progress?:string; title?:string; deadline?:number; stageId?:string; cadenceDays?:number};
export const dataKinds = ['memories', 'conversation', 'matters'] as const;
export type DataKind = typeof dataKinds[number];
export type DataCommand = {
  op: 'data'; action: 'preview'|'export'|'delete'|'backup'|'restore'|'clear';
  kinds: DataKind[]; since?: number; until?: number; ticket?: string; previewFor?: 'delete'|'clear';
};
export interface CompanionDataPreview {
  ticket: string; action: 'delete'|'clear'|'restore'; counts: Record<DataKind, number>;
  details: string[]; blocked?: string;
}
export interface PortableMatter {
  id: string; title: string; goal: string; created: number; updated: number;
  status?: 'todo'|'doing'|'done';
  tasks: {
    id: string; title: string; goal: string; summary: string; status: string;
    created: number; updated: number;
    runs: {id: string; at: number; status: string; summary: string}[];
    files: {name: string; at: number; body?: string}[];
  }[];
  reports: {title: string; summary: string; body?: string; at: number}[];
}
export type CompanionCommand =
 | {op:'view'} | {op:'update'; patch:Partial<Omit<CompanionPrefs,'grants'|'modelGrants'>>}
 | {op:'source';kind:SourceKind;enabled:boolean;scope:string;watch?:boolean}
 | {op:'model';identity:string;allow:DataClass[]}
 | {op:'pickSourceScope';kind:'files'|'work'} | {op:'openOverlay'}
 | {op:'materialPreview'; kinds:SourceKind[]; busyOnly:boolean}
 | {op:'materialSelect'; token:string; ids:string[]}
 | {op:'materialClear'; token:string}
 | {op:'applications'} | {op:'sample';kind:SourceKind}
 | {op:'revise';id:string;version:number;text:string}
 | {op:'run'} | {op:'adopt'|'ignore';id:string;version:number}
 | {op:'read';id:string} | GoalCommand | DataCommand | import('./companion-outgoing-contract').CompanionOutgoingCommand;
export type CompanionRequest={owner:string; command:CompanionCommand; revision?:number};
export type CompanionRun=(cmd:CompanionCommand)=>Promise<CompanionView>;
export interface CompanionProps {view:CompanionView; run:CompanionRun; onChat:(item?:Preparation|Goal)=>void}
export const sourceLabels:Record<SourceKind,string>={lark:'飞书',files:'本地文件',browser:'浏览器',calendar:'系统日历',mail:'邮件',work:'Work 项目'};
export const classLabels:Record<DataClass,string>={chat:'对话与附件',memory:'记忆与画像',apps:'应用信息',context:'电脑感知',vision:'视觉资料'};
