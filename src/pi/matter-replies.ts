import { lstatSync } from 'node:fs';
import { WorkspaceFiles } from '../tools/files';
import type { PersonalDecision, PersonalDecisionResponse } from './personal-board-contract';
import type { PersonalDecisionService } from './personal-decision-service';
import { inquiryOnly } from './delivery-change';
import { projectInputCandidates } from './project-inputs';
import { projectInputDigest } from './project-target';
import { supplyPairs } from './personal-supply';
import type { Action } from './shared';

type Send = Extract<Action, { type: 'send' }>;
type Clarification = {
  owner: string;
  id: string;
  token: string;
  matterId?: string;
  expires: number;
  evidence?: { choices: string[]; stamp: string };
};
const decisionKey = (owner: string, id: string) => JSON.stringify([owner,id]);
type Pending = Pick<PersonalDecision,'id'|'token'|'matterId'|'chatReply'|'choices'|'paths'|'inputProject'> &
  { clarification?: Clarification };
type Grant = { owner:string; digest:string; originalDirectory:boolean; expires:number; pending:Pending[]; used:Set<number>; files?:{ index:number; paths:string[]; stamp:string; scope:string } };

function stamp(paths: string[]) {
  return paths.map(path => {
    const s = lstatSync(path,{bigint:true});
    if (!s.isFile() || s.nlink !== 1n) throw Error('请选择普通文件。');
    return [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':');
  }).join('/');
}

// A message may refer to several questions. Only the current user turn can act
// on its own snapshots. The model never supplies a file path or a decision token.
export class MatterReplies {
  private readonly grants = new Map<string, Grant>();
  // Each outstanding question retains its own version across topic switches.
  // The cursor only identifies the direct conversational follow-up. It never
  // grants access, and a switch must not discard the other question's proof.
  private readonly clarifications = new Map<string, Clarification>();
  private readonly followUp = new Map<string,string>();

  private refresh(owner:string, decisions:PersonalDecision[]) {
    const live = new Map(decisions.map(d => [d.id,d]));
    for (const [key, prior] of this.clarifications) {
      if (prior.owner !== owner) continue;
      const d = live.get(prior.id);
      if (!d || d.chatReply !== 'files') {
        this.clarifications.delete(key);
      } else if (d.token !== prior.token || prior.matterId !== d.matterId || (prior.evidence && prior.expires <= Date.now())) {
        // Keep only the fact that an answer is outstanding. Neither a new
        // token nor a disappearing duplicate can authorize the remaining file.
        this.clarifications.set(key,{owner,id:d.id,token:d.token,matterId:d.matterId,expires:0});
      }
    }
  }

  prepare(input: Send, requestId: string, decisions: PersonalDecision[], selected: (path:string)=>boolean,
    scope:()=>string, topic?:(matterId:string)=>string | undefined) {
    this.refresh(input.id,decisions);
    const followUp = this.followUp.get(input.id);
    if (input.taskId || input.replyTo) {
      this.followUp.delete(input.id);
      return;
    }
    const available = decisions.filter(d => d.state === 'pending');
    const originalDirectory = !input.supply && !input.attachments?.length;
    const ticket = (d: PersonalDecision) => d.chatReply === 'files' && d.id === input.supply?.decisionId &&
      d.token === input.supply.token;
    // A composer match is a ticket for one missing set, not an implicit
    // reference to every question on that matter. Never fall back from a
    // stale ticket to a different decision with the same filename.
    let pending = input.matterId ? available.filter(d => d.matterId === input.matterId) : available.filter(ticket);
    const clarification = (d:PersonalDecision) => this.clarifications.get(decisionKey(input.id,d.id));
    if (!input.matterId && originalDirectory && input.text.trim()) {
      // A revoked or expired answer cannot be redirected by matching a
      // different task's title or filename. Require the current matter again.
      if (followUp && !this.clarifications.get(followUp)?.evidence) {
        this.followUp.delete(input.id);
        return;
      }
      const message = input.text.normalize('NFC');
      const mentions = (name?:string) => !!name && name.trim().length > 1 && message.includes(name.normalize('NFC'));
      const missing = available.filter(d => d.chatReply === 'files' && d.kind === 'missing' && d.matterId);
      pending = missing.filter(d => d.matterId && mentions(topic?.(d.matterId)));
      if (!pending.length) pending = missing.filter(d => d.paths?.some(mentions));
      if (!pending.length && followUp) {
        const open = missing.filter(d => clarification(d));
        if (open.length === 1 && decisionKey(input.id,open[0].id) === followUp &&
            clarification(open[0])?.evidence) pending = open;
      }
    }
    if (followUp && !pending.some(d => decisionKey(input.id,d.id) === followUp))
      this.followUp.delete(input.id);
    if (!pending.length || (!input.matterId && pending.length !== 1)) return;
    const picked = pending.find(ticket);
    pending = pending.slice(0,16);
    if (picked && !pending.includes(picked)) pending[pending.length-1] = picked;
    const grant: Grant = {owner:input.id, digest:projectInputDigest(input.text), originalDirectory,
      expires:Date.now() + 30*60_000,
      pending:pending.map(d => ({id:d.id,token:d.token,matterId:d.matterId,chatReply:d.chatReply,choices:d.choices,paths:d.paths,
        inputProject:d.inputProject, clarification:clarification(d)})),used:new Set()};
    const index = pending.findIndex(d => ticket(d) && supplyPairs(d,input.attachments ?? []));
    const paths = input.attachments?.slice();
    if (index >= 0 && paths?.length && paths.every(selected)) {
      try { grant.files = {index, paths, stamp:stamp(paths),scope:scope()}; }
      catch { /* A failed match cannot block the ordinary message. */ }
    }
    return {
      context:{
        pendingDecisions:pending.map((d,i) => ({index:i+1, title:d.title,
          ...(!input.matterId && d.matterId && {matterId:d.matterId,topic:topic?.(d.matterId)}),
          ...(d.chatReply && {detail:d.detail.slice(0,1200)}),
          action:d.chatReply ?? 'panelOnly', files:d.paths,
          ...(originalDirectory && clarification(d)?.evidence &&
            {sameNameCandidates:clarification(d)?.evidence?.choices.slice()}),
          choices:d.chatReply === 'project' || d.chatReply === 'answer' ? d.choices.map(c => ({
            id:c.id,label:c.label,detail:c.detail,
          })) : undefined})),
        ...(grant.files && {pendingSupply:{index:index+1,matterId:pending[index].matterId,files:pending[index].paths}}),
      },
      bind:() => {
        for (const [key,g] of this.grants) if (g.expires <= Date.now()) this.grants.delete(key);
        if (this.grants.size >= 128) this.grants.delete(this.grants.keys().next().value!);
        this.grants.set(requestId,grant);
      },
    };
  }

  // Sending clears the draft's native file picks. From admission until this
  // tool returns, use the exact selected objects and the original owner scope.
  authorizes(owner:string, request:string | undefined, path:string, scope:()=>string) {
    const grant = request && this.grants.get(request);
    if (!grant || grant.owner !== owner || grant.expires <= Date.now()) return false;
    const files = grant.files;
    return !!files && grant.used.has(files.index) && files.paths.includes(path) &&
      files.scope === scope() && files.stamp === stamp(files.paths);
  }

  async apply(service:PersonalDecisionService, owner:string, request:string, text:string,
    tool:string, args:Record<string,unknown>, signal = new AbortController().signal, current = () => true) {
    const grant = this.grants.get(request);
    if (!grant || grant.owner !== owner || grant.expires <= Date.now() || grant.digest !== projectInputDigest(text) ||
        (tool !== 'task_reply' && tool !== 'task_supply_files'))
      throw Error('本轮没有可处理的事项答复。请核对当前引用。');
    const supply = tool === 'task_supply_files';
    const index = supply ? grant.files?.index : typeof args.index === 'number' ? args.index - 1 : undefined;
    if (index === undefined || !Number.isSafeInteger(index) || !grant.pending[index] || grant.used.has(index))
      throw Error('没有匹配的待办，或本轮已处理，请勿重复提交。');
    const row = grant.pending[index];
    if(request.startsWith('voice-')&&(row.chatReply!=='answer'||supply))
      throw Error('语音不能授予访问权限或提交文件。');
    const key = decisionKey(owner,row.id);
    let response:PersonalDecisionResponse;
    if (supply) {
      if (Object.keys(args).length || !grant.files || stamp(grant.files.paths) !== grant.files.stamp)
        throw Error('本轮附件已变化，请重新选择。');
      response = {kind:'choice',choiceId:'ready',attachments:grant.files.paths};
    } else {
      const quote = typeof args.quote === 'string' ? args.quote.trim() : '';
      if (!quote || !text.includes(quote) || quote.length > 4000) throw Error('只能使用本轮用户留言原文。');
      if (row.chatReply === 'answer') response = {kind:'supplement',text:quote};
      else if (row.chatReply === 'files' && grant.originalDirectory) {
        if (!row.inputProject || !row.paths?.length) throw Error('原目录或文件信息不完整，请重新确认。');
        const names = new Set(row.paths.filter(path => !path.includes('/')).map(path => path.normalize('NFC')));
        if (names.size) {
          const check = () => {
            signal.throwIfAborted();
            if (!current() || this.grants.get(request) !== grant || grant.expires <= Date.now() ||
                this.clarifications.get(key) !== row.clarification ||
                !service.pending(owner).some(d => d.id === row.id && d.token === row.token && d.state === 'pending' &&
                  d.matterId === row.matterId && d.inputProject === row.inputProject && JSON.stringify(d.paths) === JSON.stringify(row.paths)))
              throw Error('待补资料或目录授权已变化，请重新核对。');
          };
          check();
          const {found,complete} = await projectInputCandidates(row.inputProject,names,check,signal);
          check();
          const candidates = [...found.values()].filter(paths => paths.length > 1).flat().slice(0,16);
          // Display at most 16 paths, but bind every matching file (including
          // backups) and the exact directory. Never reopen a renderer path.
          const matches = [...found.values()].flat().sort();
          let currentStamp:string;
          try {
            const root = new WorkspaceFiles(row.inputProject,{canonicalRoot:true});
            currentStamp = projectInputDigest(JSON.stringify([row.inputProject,row.paths,complete,matches,
              stamp(matches.map(path => root.target(path)))]));
          } catch { throw Error('资料在核对时发生变化，请重新确认。'); }
          const prior = row.clarification;
          const changed = !!prior && (prior.token !== row.token || prior.expires <= Date.now() ||
            prior.evidence?.stamp !== currentStamp);
          // Even after a choice we only release the original paths. No tool
          // argument may redirect a read to a backup or another directory.
          const original = !inquiryOnly(text) &&
            !/(?:不|别|勿|莫|改用|或者|还是|暂缓|[?？]|\b(?:no|not|instead|either|or)\b)/iu.test(text) &&
            /(?:原(?:来(?:的)?)?|项目根|根)目录|原(?:文件夹|位置)|\b(?:original|root) (?:folder|directory)\b/iu.test(quote);
          if (changed || ((candidates.length || !complete || prior) && (!prior || !original))) {
            grant.used.add(index);
            this.clarifications.set(key,{owner,id:row.id,token:row.token,matterId:row.matterId,expires:grant.expires,
              evidence:{choices:candidates.slice(),stamp:currentStamp}});
            this.followUp.set(owner,key);
            return {status:'pending', candidates, complete, changed,
              note:changed ? '候选资料已变化，尚未继续。请本人重新核对原目录中的文件。' :
                '尚未继续。请本人确认是否使用原目录的文件。若要改用另一份，请直接发送所选附件。'};
          }
        }
        response = {kind:'choice',choiceId:'ready'};
      } else if (row.chatReply === 'project') {
        const chosen = row.choices.find(c => c.id === args.choiceId);
        const matches = row.choices.filter(c => c.detail && (quote.includes(c.detail) ||
          c.detail.split('/').filter(Boolean).some(part => quote.includes(part) &&
            !row.choices.some(other => other !== c && other.detail?.split('/').includes(part)))));
        if (!chosen || matches.length !== 1 || chosen !== matches[0])
          throw Error('需要本人明确给出唯一对应的项目目录，仍可继续对话。');
        response = {kind:'choice',choiceId:chosen.id};
      } else throw Error('请核对本轮资料，风险操作只能由本人在主对话中确认。');
    }
    if (grant.used.has(index) || !current() || signal.aborted)
      throw Error('本轮已处理或已失效，请勿重复提交。');
    grant.used.add(index);
    const result = await service.resolve(owner,row.id,row.token,response)
      .finally(() => { if (supply) grant.files = undefined; });
    if (result.status === 'resolved' && this.clarifications.get(key)?.token === row.token) {
      this.clarifications.delete(key);
      if (this.followUp.get(owner) === key) this.followUp.delete(owner);
    }
    return {...result, ...(result.status === 'resolved' && row.chatReply === 'files' &&
      { supplied:row.paths, note:'资料已补齐。执行状态和最终结果以核对记录为准，不要重复启动。' })};
  }
}
