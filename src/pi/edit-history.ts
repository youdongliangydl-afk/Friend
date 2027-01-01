import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage, ToolCall } from '@earendil-works/pi-ai';
import type { PiToolReceipt } from './tool-types';

const digest = (text:string) => createHash('sha256').update(text).digest('hex');
type Model = { id:string; provider:string; api:string };
type Origin = Pick<AssistantMessage, 'model' | 'provider' | 'timestamp'>;
type Step = {id:string; before:string; after:string; oldText:string; newText:string};
type Verified = {id:string; before:string; after:string; proof:string};
type Group = {origin:Origin; items:Verified[]};

const scalar = (s:unknown): s is string => typeof s==='string' && s.length>0;
const keys = new Set(['file','before','after','beforeHash','afterHash','applied','afterIdentity',
  'hash','tool','callId','status','operationId']);
function signature(path:string, oldText:string, newText:string, identity:string, operationId:unknown) {
  return digest(JSON.stringify([path,oldText,newText,identity,operationId]));
}

/** Capture only the digests of a live, individually confirmed edit. No file
 * contents, permissions, or pending commands are stored in the history index. */
export function confirmedStep(step:Step, r:PiToolReceipt): Verified | undefined {
  if (!scalar(r.file) || !scalar(r.afterIdentity) || r.hash!==step.after ||
      (r.operationId!==undefined && !scalar(r.operationId)) || Object.keys(r).some(k=>!keys.has(k))) return;
  return {id:step.id, before:step.before, after:step.after,
    proof:signature(r.file,step.oldText,step.newText,r.afterIdentity,r.operationId)};
}

function matches(step:Verified, call:ToolCall, result:AgentMessage, path:string) {
  if (call.id!==step.id || call.name!=='edit' || call.argumentsError || call.thoughtSignature || call.namespace ||
      result?.role!=='toolResult' || result.toolCallId!==step.id || result.toolName!=='edit' ||
      result.isError!==false || result.nestedCalls!==undefined || result.usage!==undefined ||
      !Array.isArray(result.content) || result.content.length!==1) return false;
  const {oldText,newText}=call.arguments;
  const d=result.details as PiToolReceipt | undefined;
  const part=result.content[0];
  return call.arguments.path===path && Object.keys(call.arguments).length===3 && scalar(oldText) &&
    typeof newText==='string' && part?.type==='text' && Object.keys(part).length===2 &&
    part.text===JSON.stringify({status:'applied',path,sha256:step.after}) &&
    d?.callId===step.id && d.tool==='edit' && d.status==='ok' && d.applied===true &&
    d.file===path && d.hash===step.after && d.beforeHash===step.before && d.afterHash===step.after &&
    scalar(d.afterIdentity) && Object.keys(d).every(k=>keys.has(k)) &&
    (d.operationId===undefined || scalar(d.operationId)) &&
    signature(path,oldText,newText,d.afterIdentity,d.operationId)===step.proof;
}

// The live execution check already verified every pre/post file version.
// Revalidate the provider-visible parts against that proof, not the disk.
function restore(messages:AgentMessage[], index:number, assistant:AssistantMessage, group:Group) {
  const {items}=group;
  const start=assistant.content.findIndex(c=>c.type==='toolCall');
  if (start<0 || index+items.length>=messages.length) return;
  const calls=assistant.content.slice(start,start+items.length);
  if (calls.length!==items.length || assistant.content.slice(start+items.length).some(c=>c.type==='toolCall')) return;
  const path=calls[0].type==='toolCall' && calls[0].arguments?.path;
  if (!scalar(path)) return;
  const edits:{oldText:string; newText:string}[]=[];
  const results:{callId:string; sha256:string}[]=[];
  for (const [i,step] of items.entries()) {
    const call=calls[i];
    if (call.type!=='toolCall' || !call.arguments ||
        (i>0 && items[i-1].after!==step.before) ||
        !matches(step,call,messages[index+i+1],path)) return;
    edits.push({oldText:call.arguments.oldText as string,newText:call.arguments.newText as string});
    results.push({callId:step.id,sha256:step.after});
  }
  if (messages[index+items.length+1]?.role==='toolResult') return;
  const parent:ToolCall={type:'toolCall',name:'edit',id:items[0].id,arguments:{path,edits}};
  const content=[...assistant.content.slice(0,start),parent,...assistant.content.slice(start+items.length)];
  const receipt:ToolResultMessage={
    role:'toolResult',toolName:'edit',toolCallId:parent.id,isError:false,
    content:[{type:'text',text:JSON.stringify({status:'applied',path,results})}],
    timestamp:messages[index+items.length].timestamp
  };
  return [{...assistant,content},receipt] as const;
}

/** Rejoin only the original model's successful array proposal in its request
 * copy. Pi's session, native compaction, tools and host keep individual events. */
export class EditHistory {
  private groups = new Map<string,Group>();

  remember(origin:Origin, items:Verified[]) {
    if (items.length<2 || items.length>16) return;
    if (this.groups.size>=8) this.groups.delete(this.groups.keys().next().value!);
    this.groups.set(items[0].id,{origin,items});
  }

  project(messages:AgentMessage[], model:Model) {
    if (!this.groups.size || model.api!=='openai-completions') return messages;
    let copy:AgentMessage[] | undefined;
    for (let i=0;i<messages.length;i++) {
      const m=messages[i];
      if (m.role==='assistant' && m.api===model.api && m.provider===model.provider &&
          m.model===model.id && m.stopReason==='toolUse' && !m.errorMessage && 'forestEditGroup' in m) {
        const marker=m.forestEditGroup as {id?:string; count?:number} | undefined;
        const group=marker?.id && this.groups.get(marker.id);
        if (group && marker.count===group.items.length && group.origin.provider===m.provider &&
            group.origin.model===m.model && group.origin.timestamp===m.timestamp) {
          const joined=restore(messages,i,m,group);
          if (joined) {
            (copy??=messages.slice(0,i)).push(...joined);
            i+=group.items.length;
            continue;
          }
        }
      }
      copy?.push(m);
    }
    return copy??messages;
  }
}
