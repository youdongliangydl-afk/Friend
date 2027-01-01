import type { ResolvedVisualReference, VisualReference } from './answer-visual-contract';

/** Public data for Friend's local discussion rooms. Never includes workspace paths or credentials. */
export type Bot = {id:string; name:string; duty:string; color:string; created:number; references:string[]}
export type BotMemoryScope = 'user'|'bot'|'group'
export type BotEntry = 'personal'|'work'|'bots'
export type BotMemory = {id:string; scope:BotMemoryScope; owner:string; title:string; value:string; version:number; deleted?:boolean; undoUntil?:number; previous?:string}
export type BotMemories = {items:BotMemory[]; allowed:Record<BotEntry,boolean>}
export type BotMemoryAction =
  | {type:'remember'; scope:BotMemoryScope; owner:string; title:string; value:string}
  | {type:'editMemory'; id:string; version:number; value:string}
  | {type:'deleteMemory'|'undoMemory'; id:string; version:number}
  | {type:'grantMemory'; entry:BotEntry; allowed:boolean}
export type BotFormat='html'|'xlsx'|'md'|'txt'|'csv'
export type BotContent={name:string; format:BotFormat; text?:string; rows?:(string|number)[][]}
export type BotFile={id:string; groupId:string; botId:string; name:string; format:BotFormat; version:number; at:number; bytes:number; digest:string; basedOn?:string}
export type BotLine={id:string; botId?:string; text:string; at:number; fileIds?:string[]; replyTo?:string; visualReferences?:ResolvedVisualReference[]}
export type BotOption={title:string; detail:string}
export type BotJob={botId:string; task:string; format?:BotFormat; state:'queued'|'running'|'done'|'failed'; fileIds?:string[]}
export type BotDecision={id:string; question:string; options:BotOption[]; jobs:BotJob[]}
export type BotGroup={id:string; name:string; members:string[]; referenceBotIds?:string[]; created:number; updated:number; revision:number;
  profileId?:string; thinkingChoice?:string; status:'idle'|'discussing'|'deciding'|'executing'|'paused'|'failed';
  messages:BotLine[]; files:BotFile[]; decision?:BotDecision; jobs?:BotJob[]; speaker?:string; error?:string;
  usage?:number; usageMissing?:number; draft?:string}
export type BotsSnapshot={bots:Bot[]; groups:BotGroup[]; memories:BotMemories; revision:number}
export type BotAction = BotMemoryAction |
  {type:'snapshot'} |
  {type:'createBot'; name:string; duty:string; color:string; references?:string[]} |
  {type:'createGroup'; name:string; members:string[]; referenceBotIds?:string[]; text?:string; profileId?:string; thinkingChoice?:string} |
  {type:'message'; groupId:string; text:string; replyTo?:string; visualReferences?:VisualReference[]; fileId?:string; revision?:number} |
  {type:'decide'; groupId:string; decisionId:string; option:number} |
  {type:'pause'|'resume'|'stop'; groupId:string} |
  {type:'model'; groupId:string; profileId:string; thinkingChoice?:string} |
  {type:'draft'; groupId:string; text:string} |
  {type:'preview'|'export'; groupId:string; fileId:string} |
  {type:'referenceAccess'; groupId:string; botId:string; allowed:boolean; profileId:string; revision:number} |
  {type:'clearReferences'|'pickReferences'}
export type BotReply={state:BotsSnapshot; id?:string; preview?:BotContent; references?:string[]; exported?:boolean}
export type BotAct=(request:BotAction)=>Promise<BotReply>

// During a multi-speaker round, only earlier rounds have complete results.
// The last user message is the boundary, including a user's execution choice.
export function completedBotLines(group: BotGroup): number {
  if (group.status === 'idle' || group.status === 'deciding') return group.messages.length;
  return Math.max(0, group.messages.findLastIndex(line => !line.botId));
}
