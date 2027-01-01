import { EditHistory, confirmedStep } from './edit-history';
import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Tool, ToolCall } from '@earendil-works/pi-ai';
import { FileWriteNotApplied } from '../contracts';
import type { PiToolReceipt } from './tool-types';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const maxItems = 16;
const maxBytes = 2 * 1024 * 1024;
type Snapshot = { id: string; path: string; hash: string; identity: string };
type Source = Snapshot & { text: string };
type Item = { oldText: string; newText: string };
type Step = Item & { id: string; before: string; after: string };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function exact(value: unknown, a: string, b: string): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === 2 && Object.hasOwn(value,a) && Object.hasOwn(value,b);
}
function validText(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value) <= maxBytes && Buffer.from(value).toString() === value;
}
function unique(text: string, oldText: string) {
  const start = text.indexOf(oldText);
  return start < 0 || text.indexOf(oldText, start + 1) !== -1 ? -1 : start;
}

// Validate the entire plan against one baseline, then simulate in the proposed
// order. A replacement must not introduce a second match for a later call.
function plan(source: Source, call: ToolCall): Step[] | undefined {
  const args = call.arguments;
  if (call.name !== 'edit' || !exact(args,'path','edits') || args.path !== source.path ||
      !Array.isArray(args.edits) || !args.edits.length || args.edits.length > maxItems ||
      !/^[a-zA-Z0-9_-]{1,120}$/.test(call.id) ||
      call.namespace !== undefined || call.thoughtSignature !== undefined || call.argumentsError) return;
  const spans: { start: number; end: number }[] = [];
  const steps: Step[] = [];
  let text = source.text, before = source.hash;
  for (const [index, edit] of args.edits.entries()) {
    if (!exact(edit,'oldText','newText')) return;
    const {oldText, newText} = edit;
    if (!validText(oldText) || !validText(newText) || !oldText || oldText === newText) return;
    const start = unique(source.text,oldText), end = start + oldText.length;
    const pos = unique(text,oldText);
    if (pos < 0 || start < 0 || spans.some(r => r.start < end && start < r.end)) return;
    spans.push({start,end});
    text = text.slice(0,pos) + newText + text.slice(pos + oldText.length);
    if (Buffer.byteLength(text) > maxBytes) return;
    const after = hash(text);
    // Pi caps IDs at 40 characters when replaying on OpenAI. Leave room for
    // the ordinal even if the provider's parent ID already fills that budget.
    const stem = call.id.length > 36 ? 'call_' + hash(call.id).slice(0,24) : call.id;
    steps.push({id:index ? stem + '_e' + (index+1) : call.id, before, after, oldText, newText});
    before = after;
  }
  return steps;
}

// Only the request copy changes. Keep Pi's actual registration single-span.
export function editDeclaration(tool: Tool): Tool {
  const schema = tool.parameters as { properties?: Record<string,object> };
  const p = schema.properties;
  if (!p?.path || !p.oldText || !p.newText || Object.keys(p).length !== 3) return tool;
  return {...tool,
    description: 'Existing relative file. Exact unique matches, user approval per edit. For multiple disjoint edits, first read this file in full alone, then send one edits array alone.',
    parameters: { ...schema, required:['path','edits'], properties:{path:p.path, edits:{
      type:'array', minItems:1, maxItems, items:{type:'object', required:['oldText','newText'],
        properties:{oldText:p.oldText,newText:p.newText},additionalProperties:false}
    }}}
  };
}

// A singleton is the existing single edit expressed in the advertised wire
// format. Its path, tool id and exact arguments still pass native validation.
function singleCalls(message:AssistantMessage, calls:ToolCall[]) {
  const singles = new Map<ToolCall,ToolCall>();
  for (const call of calls) {
    const args=call.arguments;
    if (call.name!=='edit' || !object(args) || !Object.hasOwn(args,'edits')) continue;
    if (call.namespace!==undefined || call.thoughtSignature!==undefined || call.argumentsError ||
        !exact(args,'path','edits') || !scalarPath(args.path) || !Array.isArray(args.edits) ||
        args.edits.length!==1 || !exact(args.edits[0],'oldText','newText')) return message;
    const {oldText,newText}=args.edits[0];
    if (!validText(oldText) || !oldText || !validText(newText) || oldText===newText) return message;
    singles.set(call,{...call,arguments:{path:args.path,oldText,newText}});
  }
  if (!singles.size) return message;
  return {...message,content:message.content.map(c=>c.type==='toolCall' ? singles.get(c)??c : c)};
}

function scalarPath(path:unknown):path is string {
  return typeof path==='string' && path.length>0 && path.length<=4096;
}

type Active = {
  origin: Pick<AssistantMessage,'model'|'provider'|'timestamp'>;
  proofs: NonNullable<ReturnType<typeof confirmedStep>>[];
  path: string; identity: string; steps: Step[]; index:number; failed:boolean; revision:number };

// One instance per engine. Neither a historical message nor a provider can
// manufacture the live file identity captured by the local read tool.
export class EditSeries {
  readonly history = new EditHistory();
  private last?: Snapshot;
  private active?: Active;
  constructor(private revision: () => number) {}

  read(id:string, path:string, sha:string, identity:string) {
    this.last = {id,path,hash:sha,identity:hash(identity)};
  }

  source(messages: AgentMessage[]): Source | undefined {
    this.active = undefined;
    const last = this.last;
    this.last = undefined;
    if (!last) return;
    const result = messages.at(-1), assistant = messages.at(-2);
    if (result?.role!=='toolResult' || result.isError!==false || result.toolName!=='read' ||
        result.nestedCalls!==undefined || result.toolCallId!==last.id || !last.id ||
        result.content.length!==1 || result.content[0].type!=='text' ||
        assistant?.role!=='assistant' || assistant.stopReason!=='toolUse') return;
    const calls = assistant.content.filter(p=>p.type==='toolCall');
    const d = result.details;
    if (calls.length!==1 || calls[0].id!==last.id || calls[0].name!=='read' ||
        calls[0].arguments?.path!==last.path || calls[0].arguments?.project!==undefined ||
        !object(d) || d.status!=='ok' || d.tool!=='read' || d.callId!==last.id ||
        d.priorWorkspace || d.truncated || d.documentText || d.hash!==last.hash || d.file!==last.path) return;
    try {
      const r = JSON.parse(result.content[0].text);
      if (object(r) && Object.keys(r).length===5 && r.offset===0 && r.path===last.path &&
          r.sha256===last.hash && typeof r.content==='string' && Buffer.byteLength(r.content)===r.size &&
          hash(r.content)===last.hash) return {...last,text:r.content};
    } catch { /* Unrecognized receipts cannot authorize a series. */ }
  }

  // Preserve provider usage and thinking. Pi persists only the canonical
  // per-item calls, with a small marker retaining the parent call's identity.
  bind(source: Source | undefined, history: AgentMessage[]) {
    const revision = this.revision();
    return (message: AssistantMessage): AssistantMessage => {
      if (message.api!=='openai-completions' || message.stopReason!=='toolUse' || message.errorMessage) return message;
      const calls = message.content.filter(c=>c.type==='toolCall');
      const call = calls[0];
      if (!calls.length || revision!==this.revision() || this.active) return message;
      if (!source || calls.length!==1 || call.arguments?.path!==source.path) return singleCalls(message,calls);
      if (call.name!=='edit' || !object(call.arguments) || !Object.hasOwn(call.arguments,'edits')) return message;
      const steps = plan(source,call);
      if (!steps) return message;
      const ids = new Set(steps.map(s=>s.id.slice(0,40)));
      if (ids.size!==steps.length) return message;
      if (history.some(m=>m.role==='assistant' && m.content.some(c=>c.type==='toolCall' && ids.has(c.id.slice(0,40))) ||
          m.role==='toolResult' && ids.has(m.toolCallId.slice(0,40)))) return message;
      const {model,provider,timestamp}=message;
      this.active = {path:source.path,identity:source.identity,steps,index:0,failed:false,revision,
        origin:{model,provider,timestamp}, proofs:[]};
      const children: ToolCall[] = steps.map(({id,oldText,newText})=>({
        type:'toolCall',id,name:'edit',arguments:{path:source.path,oldText,newText}
      }));
      const result = {...message,content:message.content.flatMap(c=>c===call ? children : [c]),
        forestEditGroup:{id:call.id,count:steps.length}};
      return result;
    };
  }

  check(id:string, args:Record<string,unknown>) {
    const a = this.active;
    if (!a) return;
    const step = a.steps[a.index];
    if (!step || step.id!==id || a.failed || a.revision!==this.revision() ||
        args.path!==a.path || args.oldText!==step.oldText || args.newText!==step.newText)
      throw new FileWriteNotApplied('前一项未确认成功或提案已失效，未执行后续修改。','conflict');
  }

  verify(id:string, identity:string, before:string, after:string) {
    const a = this.active;
    if (!a) return;
    const step = a.steps[a.index];
    if (!step || step.id!==id || a.failed || a.revision!==this.revision() ||
        hash(identity)!==a.identity || before!==step.before || after!==step.after)
      throw new FileWriteNotApplied('文件版本或提案已变化，请重新读取后再提议。','conflict');
  }

  finish(r:PiToolReceipt) {
    const a = this.active;
    if (!a || r.tool!=='edit') return;
    const step = a.steps[a.index];
    if (!step || step.id!==r.callId || r.status!=='ok' || r.applied!==true || r.replayed ||
        r.file!==a.path || r.beforeHash!==step.before || r.afterHash!==step.after ||
        typeof r.afterIdentity!=='string' || !/^[0-9a-f]{64}$/.test(r.afterIdentity)) {
      a.failed = true;
      return;
    }
    const proof=confirmedStep(step,r);
    if (proof) a.proofs.push(proof);
    a.identity = r.afterIdentity;
    a.index++;
    if (!a.failed && a.index===a.steps.length && a.proofs.length===a.steps.length)
      this.history.remember(a.origin,a.proofs);
  }
}
