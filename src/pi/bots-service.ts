import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Bot, BotAction, BotEntry, BotFile, BotGroup, BotJob, BotLine, BotMemoryAction, BotReply, BotsSnapshot,
} from './bots-contract';
import { isVisualReference, maxVisualReferences, type ResolvedVisualReference, type VisualReference } from './answer-visual-contract';
import { completedBotLines } from './bots-contract';
import { BotFiles } from './bots-files';
import { applyBotMemory, botMemoryContext, newBotMemories, purgeBotMemories, userMemoryContext } from './bots-memory';
import { botParse, botPrompt, type BotPhase, type BotPromptInput } from './bots-prompts';
import type { BotWorker } from './bots-worker';

type Step = { botId: string; phase: BotPhase; jobIndex?: number; target?: string; assignees?: string[] };
type Room = {
  group: BotGroup; steps: Step[];
  proposal?: BotGroup['decision'];
  referenceBinding?: string;
};
type Model = ReturnType<BotWorker['bind']>;
type Runner = { controller: AbortController; model: Model };
type Reference = { name: string; text: string };
export interface BotRuntime {
  db: DatabaseSync;
  root: string;
  worker: Pick<BotWorker, 'bind'>;
  changed: () => void;
  available: () => boolean;
  resolveVisuals?: (groupId:string, refs:VisualReference[]) => ResolvedVisualReference[];
  profileKey?: (id:string) => string;
  pick: () => Promise<Reference[]>;
  exportFile: (file: BotFile, read: () => Buffer) => Promise<boolean>;
}

function clean(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    throw Error('请检查' + label + '。');
  return value.trim().normalize('NFC');
}

const key = (s: string) => s.normalize('NFKC').toLowerCase();
const active = (g: BotGroup) => g.status === 'discussing' || g.status === 'executing';
const line = (text: string, botId?: string): BotLine => ({ id: randomUUID(), text, botId, at: Date.now() });
const ids = (list: string[], max: number) => Array.isArray(list) && list.length <= max &&
  list.every(id => typeof id === 'string') && new Set(list).size === list.length;
function latest(group: BotGroup, id: string) {
  const file = group.files.find(f => f.id === id);
  if (!file || group.files.some(f => f.basedOn === id)) throw Error('文件已更新，请打开最新版继续修改。');
  return file;
}

// Resolve names only against this room. Model output is never fed back through this parser.
export function botMentions(text: string, members: Bot[]): string[] {
  const result = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s，,。！!？?；;：:、（(])[@＠]([^@＠\s，,。！!？?；;：:、（）()]+)/gu)) {
    const bot = members.find(member => key(member.name) === key(match[1]));
    if (!bot) throw Error('请从本组选择要点名的 Bot。');
    result.add(bot.id);
  }
  return [...result];
}

function rememberDecision(s: BotsSnapshot, group: BotGroup, title: string, value: string) {
  const label = [...title.replace(/\s+/g, ' ').trim()].reduce((out,c) => out.length+c.length<=120 ? out+c : out, '');
  const prior = s.memories.items.find(x => x.owner === group.id && x.scope === 'group' && !x.deleted &&
    key(x.title).replace(/\s+/g, ' ') === key(label));
  if (prior) applyBotMemory(s, {type:'editMemory', id:prior.id, version:prior.version, value});
  else applyBotMemory(s, {type:'remember', scope:'group', owner:group.id, title:label, value});
}

/**
 * One profile-local writer. The public catalog deliberately has no Work session
 * or project row for these agents. Share receipts and the next step commit in
 * the same savepoint. A crash can strand private bytes, never publish a partial job.
 */
export class BotsService {
  private readonly files: BotFiles;
  private readonly rooms = new Map<string,Room>();
  private readonly running = new Map<string,Runner>();
  private readonly drains = new Set<Promise<void>>();
  private data: Omit<BotsSnapshot,'groups'>;
  private selection: Reference[] = [];
  private picking = false;
  private selectionGeneration = 0;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly env: BotRuntime) {
    this.files = new BotFiles(env.root);
    const db = env.db;
    db.exec(`CREATE TABLE IF NOT EXISTS bots_profile_v1(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bots_rooms_v1(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;`);
    const init = {bots:[], memories:newBotMemories()};
    db.prepare('INSERT OR IGNORE INTO bots_profile_v1 VALUES (1,0,?)').run(JSON.stringify(init));
    const meta = db.prepare('SELECT revision,data FROM bots_profile_v1 WHERE singleton=1').get()!;
    this.data = {...JSON.parse(String(meta.data)), revision:Number(meta.revision)};
    const recovered: Room[] = [];
    for (const row of db.prepare('SELECT id,data FROM bots_rooms_v1').all()) {
      const room: Room = JSON.parse(String(row.data));
      if (room.group.id !== row.id || !Array.isArray(room.steps)) throw Error('讨论组资料不完整。');
      this.rooms.set(room.group.id, room);
      if (active(room.group)) {
        this.halt(room,'上次运行已中断，继续前请核对进度。');
        recovered.push(room);
      }
    }
    const changed = purgeBotMemories(this.view());
    if (changed || recovered.length) this.save(recovered,this.data,false);
    this.schedulePurge();
  }

  private view(data = this.data): BotsSnapshot {
    return {...data, groups:[...this.rooms.values()].map(r=>r.group)};
  }

  snapshot(): BotsSnapshot {
    const snapshot = structuredClone(this.view());
    snapshot.groups.sort((a,b)=>b.updated-a.updated);
    return snapshot;
  }

  userMemory(entry: BotEntry) {
    return this.closed ? '' : userMemoryContext(this.view(),entry);
  }

  private save(rooms: Room[], meta?: typeof this.data, notify = true) {
    if (this.closed) throw Error('讨论组已关闭。');
    const revision = this.data.revision + 1;
    const {db} = this.env;
    db.exec('SAVEPOINT bots_update');
    try {
      const header = meta
        ? db.prepare('UPDATE bots_profile_v1 SET revision=?,data=? WHERE singleton=1 AND revision=?')
          .run(revision,JSON.stringify({bots:meta.bots,memories:meta.memories}),this.data.revision)
        : db.prepare('UPDATE bots_profile_v1 SET revision=? WHERE singleton=1 AND revision=?')
          .run(revision,this.data.revision);
      if (!header.changes) throw Error('讨论组资料已在另一窗口变化，请重新打开。');
      const put = db.prepare('INSERT OR REPLACE INTO bots_rooms_v1 VALUES (?,?)');
      for (const room of rooms) put.run(room.group.id, JSON.stringify(room));
      db.exec('RELEASE bots_update');
    } catch (error) {
      db.exec('ROLLBACK TO bots_update; RELEASE bots_update');
      throw error;
    }
    for (const room of rooms) this.rooms.set(room.group.id,room);
    this.data = {...(meta ?? this.data),revision};
    if (notify) this.env.changed();
  }

  private schedulePurge() {
    clearTimeout(this.timer);
    const next = this.data.memories.items.reduce((a,item)=>Math.min(a,item.undoUntil ?? Infinity),Infinity);
    if (!Number.isFinite(next) || this.closed) return;
    this.timer = setTimeout(()=>{
      if (this.closed) return;
      const data = structuredClone(this.data);
      try {
        if (purgeBotMemories(this.view(data))) this.save([],data);
        this.schedulePurge();
      } catch {
        // Never retry a failed disk write in a tight loop.
        this.timer = setTimeout(()=>this.schedulePurge(),60_000);
        this.timer.unref();
      }
    },Math.max(1,next-Date.now()));
    this.timer.unref();
  }

  private current(id: string) {
    const room = this.rooms.get(id);
    if (!room) throw Error('找不到讨论组。');
    return room;
  }

  private touch(group: BotGroup) {
    group.revision++;
    group.updated = Date.now();
  }

  private check() {
    if (this.closed || !this.env.available()) throw Error('请回到已解锁的 Friend 窗口。');
  }

  private members(group: BotGroup): Bot[] {
    return group.members.map(id=>{
      const bot = this.data.bots.find(x=>x.id===id);
      if (!bot) throw Error('讨论组成员已变化。');
      return bot;
    });
  }

  private addBot(action: Extract<BotAction,{type:'createBot'}>) {
    const name = clean(action.name,24,'Bot 名字');
    if (/[@＠\s/\\，,。！!？?；;：:、（）()]/u.test(name)) throw Error('名字中不能包含空格、@ 或分隔符。');
    if (this.data.bots.some(b=>key(b.name)===key(name))) throw Error('已有同名 Bot。');
    const names = action.references ?? [];
    if (!ids(names,5)) throw Error('请重新选择参考资料。');
    const bot: Bot = { id:randomUUID(),name,duty:clean(action.duty,1200,'职责'),
      color:typeof action.color==='string' && /^#[a-f\d]{6}$/i.test(action.color) ? action.color : '#3e70ae',
      references:[...names], created:Date.now() };
    const refs = names.map(filename=>{
      const ref = this.selection.find(r=>r.name===filename);
      if (!ref) throw Error('参考资料已过期，请重选。');
      return ref;
    });
    this.files.createProject(bot.id);
    for (const ref of refs) this.files.saveReference(bot.id,ref.name,ref.text);
    this.save([],{...this.data,bots:[...this.data.bots,bot]});
    this.selection = [];
    return bot.id;
  }

  private addGroup(action: Extract<BotAction,{type:'createGroup'}>) {
    const name = clean(action.name,48,'讨论组名称');
    if (!ids(action.members,8) || !action.members.length) throw Error('请选择 1 至 8 个 Bot。');
    if ([...this.rooms.values()].some(r=>key(r.group.name)===key(name))) throw Error('已有同名讨论组。');
    const group: BotGroup = {
      id:randomUUID(), name, members:[...action.members], created:Date.now(),updated:Date.now(),
      status:'idle', revision:1, messages:[],files:[],
    };
    const members = this.members(group);
    const permitted = action.referenceBotIds ?? [];
    if (!ids(permitted,8) || !permitted.every(id=>members.some(m=>m.id===id && m.references.length)))
      throw Error('请重新核对本组的参考资料。');
    group.referenceBotIds = [...permitted];
    if (action.profileId!==undefined) group.profileId=clean(action.profileId,256,'模型');
    if (action.thinkingChoice!==undefined) group.thinkingChoice=clean(action.thinkingChoice,80,'推理强度');
    const room: Room = {group, steps:[]};
    if (permitted.length) {
      group.profileId=this.env.worker.bind(group.profileId,group.thinkingChoice).profileId;
      room.referenceBinding=this.profileKey(group.profileId);
    }
    if (action.text!==undefined && action.text!=='') this.submit(room,{type:'message',groupId:group.id,text:action.text});
    else this.save([room]);
    return group.id;
  }

  // Only committed messages in this room are addressable. Local reads need
  // no model binding or access to member files, memory, or shared artifacts.
  visualSource(conversationId:string, messageId:string, generation?:true) {
    if (this.closed || !this.env.available()) return null;
    const room = this.rooms.get(conversationId);
    if (!room) return null;
    const g = room.group;
    const index = g.messages.findIndex(item => item.id === messageId);
    if (index < 0 || index >= completedBotLines(g)) return null;
    const entry = g.messages[index];
    if (!entry?.botId || !g.members.includes(entry.botId) || !entry.text.trim() ||
        !this.data.bots.some(bot => bot.id === entry.botId)) return null;
    if (!generation) return {text:entry.text};
    const {profileId} = this.env.worker.bind(g.profileId, g.thinkingChoice);
    const binding = this.profileKey(profileId);
    if (g.referenceBotIds?.length && room.referenceBinding !== binding) return null;
    const consentKey = JSON.stringify([g.id, entry.botId, binding, g.thinkingChoice, g.referenceBotIds]);
    return {text:entry.text, profileId, thinkingChoice:g.thinkingChoice, consentKey};
  }

  private submit(room: Room, action: Extract<BotAction,{type:'message'}>) {
    const g=room.group;
    if (active(g) || g.status==='paused') throw Error('请先停止当前工作或继续本轮。');
    if (action.revision!==undefined && g.revision!==action.revision) throw Error('讨论已更新，请核对后再发送。');
    const text=clean(action.text,16_000,'消息');
    const target=action.fileId===undefined ? undefined : latest(g,action.fileId);
    if (action.replyTo!==undefined && !g.messages.some(m=>m.id===action.replyTo)) throw Error('只能引用本组消息。');
    const mentions=botMentions(text,this.members(g));
    if (target && mentions.some(id=>id!==target.botId)) throw Error('请让原作者修改这个版本。');
    const replan=!!g.decision;
    // Invalidate the approval id immediately. Prior options are read-only
    // reference material for the question, never an executable approval.
    room.proposal=replan && !target ? g.decision : undefined;
    const msg=line(text);
    if (action.replyTo) msg.replyTo=action.replyTo;
    if (action.visualReferences !== undefined) {
      const refs = action.visualReferences;
      if (!this.env.resolveVisuals || !Array.isArray(refs) || !refs.length || refs.length > maxVisualReferences ||
          !refs.every(ref => isVisualReference(ref) && this.visualSource(g.id, ref.messageId)))
        throw Error('只能引用本组已有的图稿或视频。');
      // Never persist excerpts, captions or titles supplied by the renderer.
      msg.visualReferences = this.env.resolveVisuals(g.id, refs.map(({messageId,version,kind,anchor}) =>
        ({messageId,version,kind,anchor})));
      if (msg.visualReferences.length !== refs.length) throw Error('请重新选择图稿或视频引用。');
    }
    if (target) msg.fileIds=[target.id];
    g.messages.push(msg);
    g.draft='';
    delete g.decision;
    delete g.jobs;
    if (target) {
      room.steps=[{phase:'revision',botId:target.botId,target:target.id}];
    } else if (mentions.length) {
      room.steps=mentions.map(botId=>({phase:'question',botId}));
      if (replan) room.steps.push({phase:'planning',botId:g.members.at(-1)!});
      // Only the final addressee may request approval. A direct assignment
      // cannot silently expand into a room-wide task.
      else room.steps.at(-1)!.assignees=mentions;
    } else {
      room.steps=g.members.map((botId,index)=>({phase:index===g.members.length-1?'planning':'discussion',botId}));
    }
    this.start(room);
  }

  private decide(room: Room, action: Extract<BotAction,{type:'decide'}>) {
    const g=room.group;
    const d=g.decision;
    if (g.status!=='deciding' || !d || d.id!==action.decisionId || !Number.isSafeInteger(action.option) ||
        !d.options[action.option]) throw Error('方案已变化，请重新核对。');
    const choice=d.options[action.option];
    const value=[choice.title,choice.detail].filter(Boolean).join(' · ');
    const data=structuredClone(this.data);
    rememberDecision(this.view(data),g,d.question,value);
    g.messages.push(line('已选「'+choice.title+'」'+(choice.detail?'。'+choice.detail:'')));
    g.jobs=structuredClone(d.jobs);
    delete g.decision;
    room.steps=g.jobs.map((job,jobIndex)=>({botId:job.botId,phase:'execution',jobIndex}));
    if (room.steps.length) this.start(room,data);
    else { g.status='idle';this.touch(g);this.save([room],data); }
    this.schedulePurge();
  }

  private start(room: Room, meta?:typeof this.data) {
    const g=room.group;
    if (!room.steps.length || this.running.has(g.id)) throw Error('这轮工作已结束或仍在进行。');
    const model=this.env.worker.bind(g.profileId,g.thinkingChoice);
    if (g.referenceBotIds?.length && room.referenceBinding!==this.profileKey(model.profileId))
      throw Error('模型连接已变化，请撤回原资料授权后重新确认。');
    g.profileId=model.profileId;
    this.activate(room);
    this.save([room],meta);
    const runner={controller:new AbortController(),model};
    this.running.set(g.id,runner);
    const promise=this.pump(g.id,runner);
    this.drains.add(promise);
    void promise.finally(()=>this.drains.delete(promise));
  }

  private profileKey(id:string) {
    return this.env.profileKey?.(id) ?? id;
  }

  private setAccess(room:Room,a:Extract<BotAction,{type:'referenceAccess'}>) {
    const g=room.group;
    const bot=this.members(g).find(b=>b.id===a.botId);
    if (!bot?.references.length || g.revision!==a.revision || typeof a.allowed!=='boolean')
      throw Error('资料或讨论组已变化，请重新核对。');
    const grants=new Set(g.referenceBotIds);
    if (a.allowed) {
      const profile=clean(a.profileId,256,'模型');
      if (g.profileId && g.profileId!==profile) throw Error('接收模型已变化。');
      const binding=this.profileKey(this.env.worker.bind(profile,g.thinkingChoice).profileId);
      if (grants.size && binding!==room.referenceBinding) throw Error('请先撤回原资料授权。');
      room.referenceBinding=binding;
      g.profileId=profile;
      grants.add(bot.id);
    } else grants.delete(bot.id);
    g.referenceBotIds=[...grants];
    delete room.proposal;
    if (!grants.size) delete room.referenceBinding;
    if (active(g)) this.halt(room,'资料授权已变化，请核对后再继续。');
    else {
      if (g.decision) {
        delete g.decision;
        g.status='idle';
        g.error='资料授权已变化，请重新讨论。';
      }
      this.touch(g);
    }
    this.save([room]);
    this.abort(g.id);
  }

  private job(room:Room):BotJob|undefined {
    const step=room.steps[0];
    if (step?.phase!=='execution') return;
    const job=room.group.jobs?.[step.jobIndex!];
    if (!job || job.botId!==step.botId) throw Error('分工已变化，请重新讨论。');
    return job;
  }

  private activate(room:Room) {
    const g=room.group, step=room.steps[0];
    g.speaker=step.botId;
    g.status=step.phase==='execution'||step.phase==='revision'?'executing':'discussing';
    delete g.error;
    const job=this.job(room);
    if (job) job.state='running';
    this.touch(g);
  }

  private input(room:Room):BotPromptInput {
    const {group:g}=room;
    const {phase,botId,target:targetId}=room.steps[0];
    const members=this.members(g),bot=members.find(b=>b.id===botId);
    if (!bot) throw Error('这位 Bot 不在本组。');
    const target=targetId?latest(g,targetId):undefined;
    // A job sees only files published to this room. Private working paths,
    // other groups and the user's in-progress draft are never context.
    const prior=new Set(g.files.map(f=>f.basedOn));
    const handoff=new Set(g.jobs?.flatMap(j=>j.state==='done' ? j.fileIds??[] : []));
    const current=g.files.filter(f=>!prior.has(f.id));
    const recent=new Set(current.filter(f=>!handoff.has(f.id)).slice(-4).map(f=>f.id));
    const shared=target ? [target] : current.filter(f=>handoff.has(f.id)||recent.has(f.id));
    const {draft:_,...group}=g;
    return {
      phase,bot,members,group,job:this.job(room),target,proposal:room.proposal,assignees:room.steps[0].assignees,
      shared:shared.map(f=>this.files.source(group,f.id)),
      references:g.referenceBotIds?.includes(botId)?this.files.references(botId):[],
      memory:botMemoryContext(this.view(),botId,g.id),
    };
  }

  private async pump(id:string,runner:Runner) {
    const signal=runner.controller.signal;
    const check=()=>{
      signal.throwIfAborted();
      this.check();
      if (this.running.get(id)!==runner) throw Error('本轮已停止。');
    };
    try {
      while (this.running.get(id)===runner) {
        check();
        const original=this.current(id);
        const input=this.input(original);
        const request=botPrompt(input);
        const directory=this.files.turn(input.bot.id,id);
        const result=await runner.model.run({...request,directory,signal,check});
        check();
        const room=structuredClone(this.current(id));
        const g=room.group;
        if (g.revision!==original.group.revision || g.speaker!==input.bot.id) throw Error('讨论组状态已变化。');
        const parsed=botParse(result.text,input);
        const fileIds:string[]=[];
        for (const content of parsed.files) {
          const receipt=this.files.publish(g,input.bot.id,content,input.target?.id);
          g.files.push(receipt);
          fileIds.push(receipt.id);
        }
        const job=this.job(room);
        if (job) { job.state='done'; job.fileIds=fileIds; }
        const message=line(parsed.text,input.bot.id);
        if (fileIds.length) message.fileIds=fileIds;
        g.messages.push(message);
        if (result.usage!==undefined) g.usage=(g.usage??0)+result.usage;
        else g.usageMissing=(g.usageMissing??0)+1;
        room.steps.shift();
        if (room.steps.length) this.activate(room);
        else {
          delete g.speaker;
          delete room.proposal;
          g.decision=parsed.decision;
          g.status=parsed.decision?'deciding':'idle';
          this.touch(g);
        }
        this.save([room]);
        if (!room.steps.length) return;
      }
    } catch (error) {
      if (this.running.get(id)!==runner || this.closed) return;
      const room=structuredClone(this.current(id));
      this.halt(room,publicError(error),true);
      try { this.save([room]); }
      catch {
        // The prior committed cursor is safe to retry after reopening.
        this.rooms.set(id,room);
        this.env.changed();
      }
    } finally {
      if (this.running.get(id)===runner) this.running.delete(id);
    }
  }

  private halt(room:Room,message?:string,failed=false) {
    const g=room.group;
    delete g.speaker;
    g.error=message;
    g.status=failed?'failed':'paused';
    const job=this.job(room);
    if (job) job.state=failed?'failed':'queued';
    this.touch(g);
  }
  private abort(id:string) {
    const runner=this.running.get(id);
    this.running.delete(id);
    runner?.controller.abort();
  }

  interrupt(profiles?:readonly string[]) {
    if (this.closed) return;
    this.selection=[];
    this.selectionGeneration++;
    const rooms:Room[]=[];
    for (const id of this.running.keys()) {
      const room=structuredClone(this.current(id));
      if (profiles && !profiles.includes(room.group.profileId??'')) continue;
      this.abort(id);
      this.halt(room,'已暂停，核对后可继续。');
      rooms.push(room);
    }
    if (rooms.length) this.save(rooms);
  }

  private changeMemory(action: BotMemoryAction) {
    const data=structuredClone(this.data);
    const next=this.view(data);
    applyBotMemory(next,action);
    const changed:Room[]=[];
    for (const room of this.rooms.values()) {
      const g=room.group;
      // An interrupted follow-up can still hold a private copy of the previous
      // options. A resume must not reattach it after a scope change.
      if (!active(g) && !g.decision && !room.proposal) continue;
      if (!g.members.some(id=>botMemoryContext(next,id,g.id)!==botMemoryContext(this.view(),id,g.id))) continue;
      const copy=structuredClone(room);
      if (copy.proposal) {
        delete copy.proposal;
        if (!active(g)) this.touch(copy.group);
      }
      if (active(g)) this.halt(copy,'记忆已变化，请核对后再继续。');
      if (copy.group.decision) {
        delete copy.group.decision;
        copy.group.status='idle';
        copy.group.error='记忆已变化，请重新讨论。';
        this.touch(copy.group);
      }
      changed.push(copy);
    }
    this.save(changed,data);
    for (const room of changed) this.abort(room.group.id);
    this.schedulePurge();
  }

  async act(a:BotAction):Promise<BotReply> {
    this.check();
    if (!a || typeof a!=='object') throw Error('操作无效。');
    let id:string|undefined;
    switch(a.type){
      case 'snapshot': break;
      case 'createBot': id=this.addBot(a);break;
      case 'createGroup': id=this.addGroup(a);break;
      case 'remember': case 'editMemory': case 'deleteMemory': case 'undoMemory': case 'grantMemory':
        this.changeMemory(a);break;
      case 'clearReferences':
        this.selection=[];this.selectionGeneration++;break;
      case 'pickReferences': {
        if (this.picking) throw Error('请先完成资料选择。');
        const generation=this.selectionGeneration;
        this.picking=true;
        try {
          const selection=await this.env.pick();
          this.check();
          if (generation!==this.selectionGeneration) throw Error('新建页面已变化，请重新选择。');
          const refs=new Map(this.selection.map(r=>[r.name,r]));
          for (const ref of selection) {
            if (refs.has(ref.name) && refs.get(ref.name)?.text!==ref.text) throw Error('同名资料内容不同，请更名后重选。');
            refs.set(ref.name,ref);
          }
          if(refs.size>32)throw Error('请关闭新建页面后重新选择资料。');
          this.selection=[...refs.values()];
          return {state:this.snapshot(),references:selection.map(r=>r.name)};
        } finally { this.picking=false; }
      }
      default: {
        if (!('groupId' in a)) throw Error('操作无效。');
        const room=structuredClone(this.current(a.groupId));
        const g=room.group;
        switch (a.type) {
          case 'referenceAccess': this.setAccess(room,a);break;
          case 'draft':
            if (typeof a.text!=='string' || a.text.length>180_000) throw Error('草稿过长。');
            g.draft=a.text;
            this.save([room],undefined,false);
            break;
          case 'message': this.submit(room,a);break;
          case 'decide': this.decide(room,a);break;
          case 'pause':
            if (!active(g)) throw Error('本轮已结束。');
            this.halt(room);
            this.save([room]);this.abort(g.id);break;
          case 'resume':
            if (g.status!=='paused' && g.status!=='failed') throw Error('当前无需继续。');
            this.start(room);break;
          case 'stop':
            if (g.status==='idle') break;
            g.status='idle';room.steps=[];delete room.proposal;
            delete g.speaker;delete g.decision;delete g.error;delete g.jobs;
            this.touch(g);
            this.save([room]);this.abort(g.id);break;
          case 'model': {
            if (active(g) || g.status==='deciding') throw Error('请先结束当前讨论。');
            const profileId=clean(a.profileId,256,'模型');
            const choice=a.thinkingChoice===undefined?undefined:clean(a.thinkingChoice,80,'推理强度');
            if (profileId!==g.profileId) {
              g.referenceBotIds=[];
              delete room.proposal;
              delete room.referenceBinding;
            }
            g.profileId=this.env.worker.bind(profileId,choice).profileId;
            g.thinkingChoice=choice;
            this.touch(g);
            this.save([room]);break;
          }
          case 'preview': return {state:this.snapshot(),preview:this.files.read(g,a.fileId)};
          case 'export': {
            const file=g.files.find(f=>f.id===a.fileId);
            if (!file) throw Error('找不到本组文件。');
            const exported=await this.env.exportFile(file,()=>{this.check();return this.files.bytes(g,file.id);});
            this.check();
            return {state:this.snapshot(),exported};
          }
          default: throw Error('操作无效。');
        }
      }
    }
    return {state:this.snapshot(),id};
  }

  async close() {
    try { this.interrupt(); }
    finally {
      this.closed=true;
      clearTimeout(this.timer);
      await Promise.allSettled([...this.drains]);
    }
  }
}

// Native filesystem errors can include the profile directory. The renderer
// only needs a short actionable message, not the underlying private path.
export function publicError(e:unknown) {
  if (e instanceof Error && !('code' in e) && /[\u4e00-\u9fff]/u.test(e.message) &&
      e.message.length<180 && !e.message.includes('/') && !e.message.includes('\\')) return e.message;
  return '本次工作未完成，请核对资料与模型后重试。';
}
