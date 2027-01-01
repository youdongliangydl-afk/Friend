import { randomUUID } from 'node:crypto';
import type { ContinuousAudioEvent } from './continuous-audio';
import type { VoiceDevice } from './personal-voice-service';
import { voiceBrief, type VoiceMode } from './personal-voice-contract';
import type { WorkVoiceEvent, WorkVoiceRequest, WorkVoiceScope, WorkVoiceTarget } from './work-voice-contract';
import { inspectionTarget, protectedVoiceValue, workDraftText, workVoiceAction, workVoiceKind, type WorkVoiceKind } from './work-voice-policy';
import type { VoiceIntent, VoiceInterpretation, VoiceInterpreter } from './voice-intent';
import type { QueueItem } from './shared';
import { approvalLifetime } from './execution-approval';

export type WorkBinding = { identity:string; transcript?:string; run?:string; busy:boolean };
export type WorkReceipt = { status:'queued'|'received'|'unknown'; reply?:string };
type ServiceHost = {
  interpret: VoiceInterpreter;
  queue?: (sessionId:string,requestId:string)=>QueueItem|undefined;
  current: (sessionId:string,workspace:string)=>WorkBinding|undefined;
  available: ()=>boolean;
  device: (emit:(event:ContinuousAudioEvent)=>void)=>VoiceDevice;
  emit: (event:WorkVoiceEvent)=>void;
  send: (sessionId:string,requestId:string,text:string,kind:WorkVoiceKind)=>void;
  receipt: (sessionId:string,requestId:string)=>WorkReceipt;
};
type Selection = { sessionId:string; workspace:string; checkId?:string };
type Detail = WorkVoiceEvent extends infer E ? E extends WorkVoiceEvent ? Omit<E,'sessionId'|'callId'> : never : never;
type Review = {turnId:string;binding:WorkBinding;text:string;editing?:boolean;expires:number;
  edited?:boolean;blocked?:boolean;playback:'pending'|'speaking'|'ready'|'silent'};
type Turn = {binding:WorkBinding;checkId?:string;segments:string[];review?:Review;
  speech?:boolean;ready?:boolean;safe?:boolean;partial?:string;conflict?:boolean};
type Call = WorkVoiceTarget & {
  identity:string; transcript?:string; scope:WorkVoiceScope; generation:number; mode:VoiceMode;
  last?:{text:string;at:number}; discardTail?:boolean; device?:VoiceDevice; turn?:Turn; seen:Set<string>; review?:Review; inference?:AbortController;
  buffer?:string; settle?:NodeJS.Timeout; timer?:NodeJS.Timeout; latest?:string;
  receipts:Map<string,{turnId:string;status?:WorkReceipt['status']}>;
};

const folded=(v:string)=>v.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
const invalidEdit='请明确本次调整。提问、定位和敏感操作请分开处理。';
const unavailable = '会话、项目或权限已变化，请重新核对。';
const valid = (s:unknown,max=200):s is string=>typeof s==='string' && !!s.trim() && s.length<=max && !s.includes('\0');
const same = (a:Selection|undefined,b:Selection) => a?.sessionId===b.sessionId && a.workspace===b.workspace;
const sameRun = (a:WorkBinding,b:WorkBinding) => a.identity===b.identity && a.busy===b.busy && a.run===b.run;

/** No operation here can answer a pending tool, change the selected session,
 * remove an existing queue item, consume the text composer or manipulate a file. */
export class WorkVoiceService {
  private selected?:Selection;
  private live?:Call;
  private poll?:NodeJS.Timeout;
  private editing?:AbortController;
  // A short-lived index of our own opaque handles, never transcripts or replies.
  // A user can check delivery after a one-shot device has already disconnected.
  private sent = new Map<string,{callId:string;turnId:string;identity:string;transcript?:string}>();
  constructor(private readonly host:ServiceHost, private readonly settleMs=420) {}
  get active() { return !!this.live; }

  private emit(c:Call, detail:Detail) {
    if(this.live===c) this.host.emit({sessionId:c.sessionId,callId:c.callId,...detail} as WorkVoiceEvent);
  }
  private state(c:Call,mode:VoiceMode,label:string,subtitle?:string) {
    c.mode=mode;
    this.emit(c,{type:'state',mode,label,subtitle});
  }
  private binding(c:Call) {
    if(this.live!==c || !same(this.selected,c)) return;
    const current=this.host.current(c.sessionId,c.workspace);
    if(current?.identity===c.identity && (!c.transcript || current.transcript===c.transcript)) {
      // An empty chat receives its first native transcript on initial input.
      c.transcript??=current.transcript;
      return current;
    }
    this.close(unavailable);
  }
  private clearTurn(c:Call) {
    c.inference?.abort();
    c.inference=undefined;
    clearTimeout(c.settle);
    c.turn=c.buffer=undefined;
  }
  private release(c:Call) {
    this.clearTurn(c);
    if(c.review)c.review.playback='silent';
    c.generation++;
    clearTimeout(c.timer); clearTimeout(this.poll);
    this.poll=undefined;
    c.latest=c.last=c.discardTail=undefined;
    const device=c.device;
    c.device=undefined;
    device?.close();
  }
  close(label='已挂断') {
    this.editing?.abort();
    const c=this.live;
    if(!c)return;
    this.release(c);
    try{this.state(c,'ended',label)}finally{this.live=undefined}
  }
  private fail(c:Call,err?:unknown) {
    if(this.live!==c)return;
    this.release(c);
    const code=(err as {code?:unknown})?.code;
    const issue=code==='permission'||code==='assets'?code:'device';
    const label=issue==='permission'?'没有麦克风权限':issue==='assets'?'请先安装本机语音资源':'语音设备已断开';
    try {this.emit(c,{type:'state',mode:'error',issue,label})}
    finally{this.live=undefined}
  }
  private async connect(c:Call) {
    const generation=++c.generation;
    this.state(c,'starting','正在准备本机语音');
    try{
      const device=this.host.device(event=>{
        if(this.live!==c || c.generation!==generation)return;
        const binding=this.binding(c);
        if(binding)this.audio(c,event,binding);
      });
      c.device=device;
      await device.start();
      if(this.live!==c || c.generation!==generation || !this.binding(c)){device.close();return}
      this.state(c,'listening','正在听');
      if(c.review)this.readDraft(c,c.review);
    } catch(error) {
      if(c.generation===generation)this.fail(c,error);
    }
  }
  private select(a:Extract<WorkVoiceRequest,{op:'select'}>) {
    const prior=this.selected;
    const next:Selection|undefined=valid(a.sessionId)&&valid(a.workspace,4096) &&
      (a.checkId===undefined||valid(a.checkId,512)) ?
        {sessionId:a.sessionId,workspace:a.workspace,checkId:a.checkId}:undefined;
    if(!next || !same(prior,next)){this.sent.clear();this.editing?.abort()}
    this.selected=next;
    const c=this.live;
    if(!c)return;
    if(!next||!same(next,c))return this.close();
    if(prior?.checkId!==next.checkId && (c.scope==='locate'||c.turn))this.close('检查已变化，未使用刚才的语音。');
  }

  private async interpret(input:VoiceInterpretation) {
    const signal=AbortSignal.any([input.signal,AbortSignal.timeout(30_000)]);
    const deadline=Date.now()+30_000;
    try {
      const stop=new Promise<undefined>(resolve=>signal.addEventListener('abort',()=>resolve(undefined),{once:true}));
      const action=await Promise.race([this.host.interpret({...input,signal}),stop]);
      if(!signal.aborted && Date.now()<deadline)return action;
    }catch{/* No model result confers authority. */}
  }

  // A keyboard revision must be a complete Work adjustment on its own.
  // The model cannot rewrite the edit or borrow a live voice confirmation.
  private async verifyEdit(sessionId:string,callId:string,binding:WorkBinding,text:string,signal:AbortSignal) {
    if(!valid(text,5000)||protectedVoiceValue(text))throw Error(invalidEdit);
    const result=await this.interpret({surface:'work',ownerId:sessionId,callId,signal,scope:'steer',
      busy:binding.busy,editing:true,utterance:text});
    if(signal.aborted || result?.kind!=='review' || workDraftText(result,text)!==text)throw Error(invalidEdit);
  }
  private async checkEdit(a:Extract<WorkVoiceRequest,{op:'checkEdit'}>) {
    if(!same(this.selected,a) || workVoiceKind(a.requestId)!=='adjust' || !Number.isSafeInteger(a.revision))throw Error(unavailable);
    const current=()=>{
      const row=this.host.queue?.(a.sessionId,a.requestId);
      if(!same(this.selected,a)||!this.host.available()||row?.id!==a.requestId||row.status!=='queued'||
         (row.revision??0)!==a.revision)return;
      return this.host.current(a.sessionId,a.workspace);
    };
    const binding=current();
    if(!binding)throw Error(unavailable);
    this.editing?.abort();
    const job=this.editing=new AbortController();
    try {
      await this.verifyEdit(a.sessionId,randomUUID(),binding,a.text,job.signal);
      const after=current();
      if(job.signal.aborted || !after || !sameRun(binding,after) || after.transcript!==binding.transcript)throw Error(unavailable);
    }finally{if(job===this.editing)this.editing=undefined}
  }

  async command(a:WorkVoiceRequest):Promise<void | WorkReceipt['status']> {
    if(!a||typeof a!=='object')throw Error(unavailable);
    if(a.op==='select')return this.select(a);
    if(a.op==='checkEdit')return this.checkEdit(a);
    if(!valid(a.sessionId)||!valid(a.workspace,4096)||!valid(a.callId)||!/^[\da-f-]{32,50}$/iu.test(a.callId))
      throw Error('通话标识无效。');
    if(a.op==='recheck') {
      const sent=this.sent.get(a.requestId);
      if(!sent||!same(this.selected,a)||sent.callId!==a.callId||sent.turnId!==a.turnId)
        throw Error(unavailable);
      const current=this.host.current(a.sessionId,a.workspace);
      if(!current||current.identity!==sent.identity||(sent.transcript&&current.transcript!==sent.transcript))
        throw Error(unavailable);
      // Do not speak the reply, re-admit a command or touch the active call.
      return this.host.receipt(a.sessionId,a.requestId).status;
    }
    if(a.op==='start') {
      const current=this.host.current(a.sessionId,a.workspace);
      if(this.live||!current||!this.host.available()||!same(this.selected,a)||
          !['conversation','steer','locate'].includes(a.scope) ||
          (a.scope==='steer'&&!current.busy) ||
          (a.scope==='locate' && (!a.checkId||a.checkId!==this.selected?.checkId)) ||
          (a.checkId!==undefined && a.checkId!==this.selected?.checkId))
        throw Error('请先核对当前可写会话和语音输入状态。');
      const c:Call={sessionId:a.sessionId,workspace:a.workspace,callId:a.callId,scope:a.scope,
        identity:current.identity,transcript:current.transcript,mode:'starting',generation:0,seen:new Set(),receipts:new Map()};
      this.live=c;
      return this.connect(c);
    }
    const c=this.live;
    if(!c || c.callId!==a.callId || !same(c,a)){
      if(a.op==='close'||a.op==='finish')return;
      throw Error(unavailable);
    }
    if(a.op==='close')return this.close();
    const binding=this.binding(c);
    if(!binding)throw Error(unavailable);
    if(c.mode==='ending')return;
    switch(a.op) {
      case 'offline':
        if(c.scope!=='conversation')return this.close('已断开，未发送。');
        this.release(c);
        this.state(c,'offline','连接中断','收音已关闭');
        return;
      case 'online':
        if(c.mode==='offline'){
          this.state(c,'reconnect','连接已恢复','请核对上一条消息。');
          this.changed(c.sessionId);
        }
        return;
      case 'mute':
        if(c.scope!=='conversation')return this.close('已停止收音');
        if(c.mode==='offline'||c.mode==='reconnect')return;
        this.release(c);
        this.state(c,'muted','已静音','麦克风和播报已关闭。');
        return;
      case 'resume':
        if(!['muted','reconnect'].includes(c.mode)||!this.host.available())throw Error(unavailable);
        return this.connect(c);
      case 'interrupt':
        c.latest=undefined;
        c.device?.stopSpeaking();
        if(c.mode==='speaking')this.state(c,'listening','正在听','朗读已暂停');
        return;
      case 'editing':
      case 'verify':
      case 'submit':
      case 'discard': {
        const review=c.review;
        if(!this.host.available() || !review || review.turnId!==a.turnId ||
           ['offline','reconnect','starting'].includes(c.mode))throw Error(unavailable);
        if(a.op==='discard')return this.discard(c);
        if(a.op==='editing') {
          if(c.turn?.speech)c.discardTail=true;
          this.clearTurn(c);
          review.editing=true;
          review.playback='silent';
          c.device?.stopSpeaking();
          return;
        }
        if(c.turn || c.inference || !valid(a.text,5000) || !sameRun(review.binding,binding))throw Error(unavailable);
        const text=a.text.trim();
        if(a.op==='submit' && (review.blocked || review.editing || (review.edited && text!==review.text)))throw Error(unavailable);
        if(text!==review.text) {
          const job=c.inference=new AbortController();
          try{
            await this.verifyEdit(c.sessionId,c.callId,binding,text,job.signal);
            const after=this.binding(c);
            if(job.signal.aborted || !this.host.available() || !after || !sameRun(binding,after) || c.review!==review)throw Error(unavailable);
          }finally{if(c.inference===job)c.inference=undefined}
          review.text=text;
          review.edited=true;
          review.playback='silent';
        }
        review.editing=false;
        review.blocked=false;
        if(a.op==='submit')this.submit(c,review);
        return;
      }
      case 'finish': {
        if(!c.device||c.mode==='starting'||c.review)return this.close();
        this.state(c,'ending','正在结束');
        clearTimeout(c.settle);
        c.inference?.abort();
        c.latest=undefined;
        const generation=c.generation;
        c.timer=setTimeout(()=>{if(c.generation===generation)this.close()},9000);c.timer.unref();
        try{await c.device.finish()}finally{
          if(this.live===c&&c.generation===generation){
            clearTimeout(c.timer);
            if(c.buffer&&this.binding(c))await this.commit(c,true);
            if(this.live===c && !c.review)this.close();
          }
        }
        return;
      }
      default:throw Error('不支持的语音操作。');
    }
  }

  private discard(c:Call) {
    if(c.turn?.speech)c.discardTail=true;
    this.clearTurn(c);
    const review=c.review;
    c.review=undefined;
    c.device?.stopSpeaking();
    if(review)this.emit(c,{type:'discarded',turnId:review.turnId});
    if(!c.device && c.mode==='waiting')return this.close('已放弃口述');
    if(c.scope!=='conversation')return this.close('已取消，未发送。');
    if(c.device)this.state(c,'listening','正在听');
  }

  private submit(c:Call,review:Review) {
    // Consume before calling the existing host. No agent tool approval
    // handle is accepted or issued here.
    if(c.review!==review)return;
    c.review=undefined;
    c.device?.stopSpeaking();
    this.dispatch(c,review.turnId,review.text,'adjust');
  }

  private readDraft(c:Call,review:Review) {
    if(!c.device || review.editing || review.blocked || review.edited || review.text.length>500 ||
       review.expires<=Date.now() || c.review!==review)return;
    review.playback='pending';
    try{c.device.speak(review.text+'。发送调整？',true)}catch{review.playback='silent'}
  }

  private audio(c:Call,e:ContinuousAudioEvent,binding:WorkBinding) {
    if(e.type==='error')return this.fail(c);
    if(e.type==='ended')return this.close('设备已停止');
    if(c.mode==='starting' || c.review?.editing || (c.mode==='ending'&&e.type!=='final'))return;
    if(e.type==='level'){
      if(Number.isFinite(e.level))this.emit(c,{type:'level',level:Math.min(1,Math.max(0,e.level))});
      return;
    }
    const review=c.review;
    if(e.type==='speaking'){
      if(review) {
        if(e.active && review.playback==='pending')review.playback='speaking';
        if(!e.active)review.playback=review.playback==='speaking'&&e.completed===true?'ready':'silent';
      }
      if(e.active&&!c.turn)this.state(c,'speaking','正在朗读');
      else if(!e.active&&c.mode==='speaking')this.state(c,'listening','正在听');
      return;
    }
    if(e.type==='speech')c.discardTail=false;
    if(c.discardTail)return;
    if(e.type==='silence'){
      if(review && c.turn?.conflict){this.clearTurn(c);return this.state(c,'listening','正在听')}
      if(c.buffer){if(!c.inference || c.inference.signal.aborted)this.settle(c)}
      else{this.clearTurn(c);this.state(c,'listening','正在听')}
      return;
    }
    if(e.type==='final'){
      if(!valid(e.id)||c.seen.has(e.id)||!e.text.trim())return;
      if(c.seen.size>=4096||!valid(e.text,5000))return this.close('请重新开启通话');
      c.seen.add(e.id);
      // A late decoder callback must never be rebound to a newer draft.
      if(review && !c.turn?.speech){
        // Two distinct finals for one onset are not a unique answer.
        if(c.turn?.segments.length){
          this.clearTurn(c);
          this.state(c,'listening','正在听');
        }
        return;
      }
      if(!c.turn?.speech && c.last?.text===e.text.trim() && Date.now()-c.last.at<2000)return;
      c.last={text:e.text.trim(),at:Date.now()};
    }
    if(review && e.type==='partial' && !c.turn?.speech)return;
    // An interruption invalidates inference before a late result can act.
    // Keep all earlier final segments together for the model to resolve.
    c.inference?.abort();
    clearTimeout(c.settle);
    c.latest=undefined;
    if(!c.turn)c.turn={binding:{...binding},checkId:this.selected?.checkId,review,segments:[]};
    const turn=c.turn;
    if(e.type==='speech'||e.type==='partial'){
      if(turn.segments.length || (e.type==='speech' && turn.speech)){
        turn.conflict=true;
        turn.safe=false;
      }
      if(e.type==='speech'){
        turn.speech=true;
        turn.ready=review?.playback==='ready' && Date.now()<review.expires;
        // ContinuousAudio already interrupted playback. Do not clear its
        // completed readback token when the user starts answering a draft.
        if(!review)c.device?.stopSpeaking();
      } else if(review) {
        const partial=folded(e.text);
        if(turn.partial && !partial.startsWith(turn.partial))turn.conflict=true;
        turn.partial=partial;
      }
      this.state(c,'transcribing','正在听',e.type==='partial'&&!protectedVoiceValue(e.text)?e.text.slice(0,500):'未发送');
      return;
    }
    const part=e.text.trim();
    turn.safe=turn.speech===true && turn.ready===true && e.approvalSafe===true && !turn.conflict &&
      !turn.segments.length && (!turn.partial || folded(part).startsWith(turn.partial));
    turn.speech=false;
    turn.segments.push(part);
    c.buffer=turn.segments.join('，');
    if(c.buffer.length>5000)return this.close('这句话过长，未发送。');
    if(c.mode==='ending')return;
    this.state(c,'transcribing','等你说完',protectedVoiceValue(c.buffer)?'未发送':c.buffer);
    this.settle(c);
  }

  private settle(c:Call) {
    clearTimeout(c.settle);
    const generation=c.generation;
    c.settle=setTimeout(()=>{
      if(c.generation===generation && this.binding(c))void this.commit(c,false);
    },this.settleMs);
    c.settle.unref();
  }

  private async commit(c:Call,ending:boolean) {
    const text=c.buffer, turn=c.turn, before=this.binding(c);
    clearTimeout(c.settle);
    if(!before||!turn||!text||!this.host.available())return this.clearTurn(c);
    const review=turn.review;
    const once=c.scope!=='conversation';
    const job=c.inference=new AbortController();
    const ready=!!review && !review.blocked && turn.safe===true && review.playback==='ready' && Date.now()<review.expires &&
      sameRun(before,review.binding) && !ending;
    let intent:VoiceIntent|undefined;
    if(protectedVoiceValue(text))intent={kind:'blocked'};
    else {
      intent=await this.interpret({
        surface:'work',ownerId:c.sessionId,callId:c.callId,utterance:text,segments:[...turn.segments],
        scope:c.scope,checkId:turn.checkId,busy:before.busy,ending,signal:job.signal,
        ...(review&&{manual:review.text,pending:{
          target:'当前语音调整',
          consequence:'发送调整',spokenComplete:ready && review.text.length<=500,
        }}),
      });
    }
    if(job.signal.aborted || c.inference!==job || c.turn!==turn || c.review!==review)return;
    c.inference=undefined;
    this.clearTurn(c);
    const current=this.binding(c);
    if(!current||!this.host.available())return;
    const route=workVoiceAction(intent,c.scope,!!review);
    const clarify=()=>{
      if(review && route.kind!=='approve') {
        review.blocked=true;
        review.playback='silent';
        this.emit(c,{type:'review',turnId:review.turnId,text:review.text,blocked:true});
        return this.state(c,'waiting','请明确本次调整');
      }
      const message=route.kind==='blocked'?'请在输入框中核对后操作，语音不代替授权。':
        c.scope==='locate'?'没有找到明确的查看位置。':'还不能确定要调整什么，未发送。';
      if(once)return this.close(message);
      this.state(c,'listening','正在听',message);
    };
    switch(route.kind) {
      case 'finish': return this.close();
      case 'mute': return this.command({sessionId:c.sessionId,workspace:c.workspace,callId:c.callId,op:'mute'});
      case 'interrupt':
        c.device?.stopSpeaking();
        return this.state(c,'listening','正在听','朗读已暂停');
      case 'deny':case 'discard':return this.discard(c);
      case 'approve':
        if(!review || !ready || review.playback!=='ready' || review.text.length>500 || review.editing ||
          Date.now()>=review.expires || !sameRun(current,review.binding) || !sameRun(current,turn.binding))return clarify();
        this.emit(c,{type:'submitted',turnId:review.turnId,text:review.text});
        return this.submit(c,review);
      case 'locate': {
        const checkId=this.selected?.checkId;
        if(!checkId||checkId!==turn.checkId){
          if(once)return this.close('没有可核对的当前检查。');
          return this.state(c,'listening','正在听','请打开要查看的检查记录。');
        }
        const target=inspectionTarget(route);
        if(!target || (target.path!==undefined && !text.includes(target.path)))return clarify();
        this.emit(c,{type:'locate',turnId:randomUUID(),checkId,target});
        if(once)return this.close('已停止收音');
        return this.state(c,'listening','正在听');
      }
      case 'review': {
        const draft=workDraftText(route,text,review?.text);
        if(!draft)return clarify();
        if(review)this.discard(c);
        if(!sameRun(current,turn.binding) || (review && !sameRun(current,review.binding))){
          if(once)return this.close('任务已变化，未发送。');
          return this.state(c,'listening','正在听','原任务已变化，未发送。');
        }
        if(once||ending)this.release(c);
        const turnId=randomUUID();
        const next:Review={turnId,binding:{...current},text:draft,expires:Date.now()+approvalLifetime,playback:'silent'};
        c.review=next;
        this.state(c,'waiting','口述调整已转为草稿','请核对后发送。');
        this.emit(c,{type:'review',turnId,text:draft,highlights:route.highlights});
        this.readDraft(c,next);
        return;
      }
      case 'query':
        if(!sameRun(current,turn.binding))return this.state(c,'listening','正在听','原任务已变化，未发送。');
        this.dispatch(c,randomUUID(),text,'query');
        return;
      default:return clarify();
    }
  }

  private dispatch(c:Call,turnId:string,text:string,kind:WorkVoiceKind) {
    const requestId='work-voice-'+(kind==='query'?'query-':'')+randomUUID();
    c.receipts.set(requestId,{turnId});
    if(c.device && c.mode!=='ending')c.latest=requestId;
    try{
      this.host.send(c.sessionId,requestId,text,kind);
    }catch{
      // A local error can follow admission. Consult the same receipt and
      // never retry or claim that a request did not reach the worker.
    }
    if(!this.binding(c))return;
    this.sent.set(requestId,{callId:c.callId,turnId,identity:c.identity,transcript:c.transcript});
    if(this.sent.size>128)this.sent.delete(this.sent.keys().next().value!);
    this.readReceipt(c,requestId);
    if(c.mode!=='ending' && c.mode!=='muted' && c.device)
      this.state(c,'listening','正在听');
    if(!c.device&&c.mode==='waiting')this.close('已停止收音');
  }

  private readReceipt(c:Call,id:string) {
    const item=c.receipts.get(id);
    if(!item)return;
    let result:WorkReceipt;
    try {result=this.host.receipt(c.sessionId,id)}catch{result={status:'unknown'}}
    if(item.status!==result.status) {
      item.status=result.status;
      this.emit(c,{type:'receipt',turnId:item.turnId,requestId:id,status:item.status});
    }
    if(result.status==='unknown' || (result.status==='received' && id!==c.latest))c.receipts.delete(id);
    if(result.status==='received' && id===c.latest && result.reply && this.binding(c)){
      c.latest=undefined;
      c.receipts.delete(id);
      const brief=voiceBrief(result.reply);
      if(!c.turn && !c.review && c.device && c.mode!=='ending' && brief){
        try{c.device.speak(brief)}catch{this.state(c,'listening','正在听','请查看文字回复。')}
      }
    }
  }
  changed(id?:string) {
    const c=this.live;
    if(!c || (id && id!==c.sessionId) || this.poll)return;
    this.poll=setTimeout(()=>{
      this.poll=undefined;
      if(!this.binding(c)||c.mode==='offline'||c.mode==='muted')return;
      for(const requestId of c.receipts.keys())this.readReceipt(c,requestId);
    },90);
    this.poll.unref();
  }
}
