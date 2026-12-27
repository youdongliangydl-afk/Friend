import { lstatSync } from 'node:fs';
import type { PersonalDecision, PersonalDecisionResponse } from './personal-board-contract';
import type { PersonalDecisionService } from './personal-decision-service';
import { supplyPairs } from './personal-supply';
import type { Action } from './shared';

type Send = Extract<Action, { type: 'send' }>;
type Pending = Pick<PersonalDecision,'id'|'token'|'chatReply'|'choices'|'paths'>;
type Grant = { owner:string; expires:number; pending:Pending[]; used:Set<number>; files?:{ index:number; paths:string[]; stamp:string; scope:string } };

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

  prepare(input: Send, requestId: string, decisions: PersonalDecision[], selected: (path:string)=>boolean, scope:()=>string) {
    const pending = decisions.filter(d => d.state === 'pending' && d.matterId === input.matterId &&
      (!!input.matterId || (input.supply?.decisionId === d.id && d.token === input.supply.token))).slice(0,16);
    if (!pending.length) return;
    const grant: Grant = {owner:input.id, expires:Date.now() + 30*60_000,
      pending:pending.map(({id,token,chatReply,choices,paths}) => ({id,token,chatReply,choices,paths})),used:new Set()};
    const index = pending.findIndex(d => d.chatReply === 'files' && d.id === input.supply?.decisionId &&
      d.token === input.supply.token && supplyPairs(d,input.attachments ?? []));
    const paths = input.attachments?.slice();
    if (index >= 0 && paths?.length && paths.every(selected) && !input.replyTo && !input.taskId) {
      try { grant.files = {index, paths, stamp:stamp(paths),scope:scope()}; }
      catch { /* A failed match cannot block the ordinary message. */ }
    }
    return {
      context:{
        pendingDecisions:pending.map((d,i) => ({index:i+1, title:d.title,detail:d.detail.slice(0,1200),
          action:d.chatReply ?? 'panelOnly', files:d.paths,
          choices:d.chatReply === 'project' || d.chatReply === 'answer' ? d.choices.map(c => ({
            id:c.id,label:c.label,detail:c.detail,
          })) : undefined})),
        ...(grant.files && {pendingSupply:{index:index+1,matterId:input.matterId,files:pending[index].paths}}),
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
    tool:string, args:Record<string,unknown>) {
    const grant = this.grants.get(request);
    if (!grant || grant.owner !== owner || grant.expires <= Date.now())
      throw Error('本轮没有可处理的事项答复。请核对当前引用。');
    const supply = tool === 'task_supply_files';
    const index = supply ? grant.files?.index : typeof args.index === 'number' ? args.index - 1 : undefined;
    if (index === undefined || !Number.isSafeInteger(index) || !grant.pending[index] || grant.used.has(index))
      throw Error('没有匹配的待办，或本轮已处理，请勿重复提交。');
    const row = grant.pending[index];
    let response:PersonalDecisionResponse;
    if (supply) {
      if (Object.keys(args).length || !grant.files || stamp(grant.files.paths) !== grant.files.stamp)
        throw Error('本轮附件已变化，请重新选择。');
      response = {kind:'choice',choiceId:'ready',attachments:grant.files.paths};
    } else {
      const quote = typeof args.quote === 'string' ? args.quote.trim() : '';
      if (!quote || !text.includes(quote) || quote.length > 4000) throw Error('只能使用本轮用户留言原文。');
      if (row.chatReply === 'answer') response = {kind:'supplement',text:quote};
      else if (row.chatReply === 'files' && !grant.files) response = {kind:'choice',choiceId:'ready'};
      else if (row.chatReply === 'project') {
        const chosen = row.choices.find(c => c.id === args.choiceId);
        const matches = row.choices.filter(c => c.detail && (quote.includes(c.detail) ||
          c.detail.split('/').filter(Boolean).some(part => quote.includes(part) &&
            !row.choices.some(other => other !== c && other.detail?.split('/').includes(part)))));
        if (!chosen || matches.length !== 1 || chosen !== matches[0])
          throw Error('需要本人明确给出唯一对应的项目目录，仍可继续对话。');
        response = {kind:'choice',choiceId:chosen.id};
      } else throw Error('该操作需要本人在事项中确认。');
    }
    grant.used.add(index);
    const result = await service.resolve(owner,row.id,row.token,response)
      .finally(() => { if (supply) grant.files = undefined; });
    return {...result, ...(result.status === 'resolved' && row.chatReply === 'files' &&
      { supplied:row.paths, note:'已核对资料齐全，原分工会按原要求继续。这不是工作完成回执。' })};
  }
}
