import { randomUUID } from 'node:crypto';
import type { ContinuousAudioEvent } from './continuous-audio';
import type { VoiceDevice } from './personal-voice-service';
import { voiceBrief, type VoiceMode } from './personal-voice-contract';
import type { WorkVoiceEvent, WorkVoiceRequest, WorkVoiceScope, WorkVoiceTarget } from './work-voice-contract';
import { protectedVoiceValue, routeWorkVoice, type WorkVoiceKind } from './work-voice-policy';

export type WorkBinding = { identity:string; transcript?:string; run?:string; busy:boolean };
export type WorkReceipt = { status:'queued'|'received'|'unknown'; reply?:string };
type ServiceHost = {
  current: (sessionId:string,workspace:string)=>WorkBinding|undefined;
  available: ()=>boolean;
  device: (emit:(event:ContinuousAudioEvent)=>void)=>VoiceDevice;
  emit: (event:WorkVoiceEvent)=>void;
  send: (sessionId:string,requestId:string,text:string,kind:WorkVoiceKind)=>void;
  receipt: (sessionId:string,requestId:string)=>WorkReceipt;
};
type Selection = { sessionId:string; workspace:string; checkId?:string };
type Detail = WorkVoiceEvent extends infer E ? E extends WorkVoiceEvent ? Omit<E,'sessionId'|'callId'> : never : never;
type Turn = { binding:WorkBinding; checkId?:string };
type Call = WorkVoiceTarget & {
  identity:string; transcript?:string; scope:WorkVoiceScope; generation:number; mode:VoiceMode;
  device?:VoiceDevice; turn?:Turn; seen:Set<string>; review?:{turnId:string;binding:WorkBinding};
  buffer?:string; settle?:NodeJS.Timeout; timer?:NodeJS.Timeout; latest?:string;
  receipts:Map<string,{turnId:string;status?:WorkReceipt['status']}>;
};

const unavailable = '会话、项目或权限已变化，请重新核对。';
const valid = (s:unknown,max=200):s is string=>typeof s==='string' && !!s.trim() && s.length<=max && !s.includes('\0');
const same = (a:Selection|undefined,b:Selection) => a?.sessionId===b.sessionId && a.workspace===b.workspace;
const sameRun = (a:WorkBinding,b:WorkBinding) => a.identity===b.identity && a.busy===b.busy && a.run===b.run;

/** No operation here can answer a pending tool, change the selected session,
 * remove an existing queue item, consume a draft, or manipulate a file. */
export class WorkVoiceService {
  private selected?:Selection;
  private live?:Call;
  private poll?:NodeJS.Timeout;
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
  private release(c:Call) {
    c.generation++;
    clearTimeout(c.timer); clearTimeout(c.settle); clearTimeout(this.poll);
    this.poll=undefined;
    c.latest=c.buffer=undefined; c.turn=undefined;
    const device=c.device;
    c.device=undefined;
    device?.close();
  }
  close(label='已挂断') {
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
    try {this.emit(c,{type:'state',mode:'error',issue,label,subtitle:'未确认的语音不会发送。'})}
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
    } catch(error) {
      if(c.generation===generation)this.fail(c,error);
    }
  }
  private select(a:Extract<WorkVoiceRequest,{op:'select'}>) {
    const prior=this.selected;
    const next:Selection|undefined=valid(a.sessionId)&&valid(a.workspace,4096) &&
      (a.checkId===undefined||valid(a.checkId,512)) ?
        {sessionId:a.sessionId,workspace:a.workspace,checkId:a.checkId}:undefined;
    if(!next || !same(prior,next))this.sent.clear();
    this.selected=next;
    const c=this.live;
    if(!c)return;
    if(!next||!same(next,c))return this.close();
    if(prior?.checkId!==next.checkId && (c.scope==='locate'||c.turn))this.close('检查已变化，未使用刚才的语音。');
  }

  async command(a:WorkVoiceRequest):Promise<void | WorkReceipt['status']> {
    if(!a||typeof a!=='object')throw Error(unavailable);
    if(a.op==='select')return this.select(a);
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
        this.state(c,'offline','连接中断','已关闭收音，不会重发。');
        return;
      case 'online':
        if(c.mode==='offline'){
          this.state(c,'reconnect','连接已恢复','请核对上一条消息，点恢复后继续。');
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
        if(c.mode==='speaking')this.state(c,'listening','正在听','朗读已暂停，任务继续。');
        return;
      case 'submit':
      case 'discard': {
        if(!this.host.available() || !c.review || c.review.turnId!==a.turnId ||
           ['offline','reconnect','starting'].includes(c.mode))throw Error(unavailable);
        if(a.op==='submit'){
          if(!valid(a.text,5000)||!sameRun(c.review.binding,binding))throw Error('当前任务或调整内容已变化，请重新核对。');
          const text=a.text.trim();
          if(routeWorkVoice(text,'steer').kind!=='review')throw Error('请明确本次调整。提问、定位和敏感操作请分开处理。');
          c.review=undefined;
          this.dispatch(c,a.turnId,text,'adjust');
        } else c.review=undefined;
        if(c.scope==='steer'||(!c.device && c.mode==='waiting'))this.close(a.op==='submit'?'已停止收音':'已放弃口述');
        else if(c.mode!=='muted'&&a.op==='discard')this.state(c,'listening','正在听');
        return;
      }
      case 'finish': {
        if(!c.device||c.mode==='starting'||c.review)return this.close();
        this.state(c,'ending','正在结束');
        clearTimeout(c.settle);
        c.latest=undefined;
        const generation=c.generation;
        const finish=()=>{
          if(this.live!==c||c.generation!==generation)return;
          if(c.buffer&&this.binding(c))this.commit(c,true);
          if(this.live===c && !c.review)this.close();
        };
        c.timer=setTimeout(finish,9000);c.timer.unref();
        try{await c.device.finish()}finally{finish()}
        return;
      }
      default:throw Error('不支持的语音操作。');
    }
  }

  private audio(c:Call,e:ContinuousAudioEvent,binding:WorkBinding) {
    if(e.type==='error')return this.fail(c);
    if(e.type==='ended')return this.close('设备已停止');
    if(c.mode==='starting' || c.review || (c.mode==='ending'&&e.type!=='final'))return;
    if(e.type==='level'){
      if(Number.isFinite(e.level))this.emit(c,{type:'level',level:Math.min(1,Math.max(0,e.level))});
      return;
    }
    if(e.type==='speaking'){
      if(e.active&&!c.turn)this.state(c,'speaking','正在朗读');
      else if(!e.active&&c.mode==='speaking')this.state(c,'listening','正在听');
      return;
    }
    if(e.type==='silence'){
      if(c.buffer)this.settle(c);
      else{c.turn=undefined;this.state(c,'listening','正在听')}
      return;
    }
    if(e.type==='speech'||e.type==='partial'){
      if(!c.turn)c.turn={binding:{...binding},checkId:this.selected?.checkId};
      clearTimeout(c.settle);
      c.latest=undefined;
      if(e.type==='speech')c.device?.stopSpeaking();
      this.state(c,'transcribing','正在听',e.type==='partial'&&!protectedVoiceValue(e.text)?e.text.slice(0,500):'未发送');
      return;
    }
    if(!valid(e.id)||c.seen.has(e.id)||!e.text.trim())return;
    if(c.seen.size>=4096||e.text.length>5000)return this.close('请重新开启通话');
    c.seen.add(e.id);
    c.turn??={binding:{...binding},checkId:this.selected?.checkId};
    c.latest=undefined;
    c.buffer=c.buffer?c.buffer+'，'+e.text.trim():e.text.trim();
    if(c.buffer.length>5000)return this.close('这句话过长，未发送。');
    if(c.mode==='ending')return;
    const route=routeWorkVoice(c.buffer,c.scope);
    if(['mute','discard','finish','interrupt','locate'].includes(route.kind))return this.commit(c,false);
    this.state(c,'transcribing','等你说完',route.kind==='blocked'?'语音不会授权敏感操作。':c.buffer);
    this.settle(c);
  }

  private settle(c:Call) {
    clearTimeout(c.settle);
    const generation=c.generation;
    c.settle=setTimeout(()=>{
      if(c.generation===generation && this.binding(c))this.commit(c,false);
    },this.settleMs);
    c.settle.unref();
  }

  private commit(c:Call,ending:boolean) {
    const text=c.buffer, turn=c.turn, current=this.binding(c);
    clearTimeout(c.settle); c.turn=c.buffer=undefined;
    if(!current||!turn||!text)return;
    const route=routeWorkVoice(text,c.scope);
    const turnId=randomUUID();
    const once=c.scope!=='conversation';
    switch(route.kind) {
      case 'finish': return this.close();
      case 'mute': return void this.command({sessionId:c.sessionId,workspace:c.workspace,callId:c.callId,op:'mute'});
      case 'interrupt':
      case 'discard':
        c.device?.stopSpeaking();
        if(once)return this.close('已取消，未发送。');
        return this.state(c,'listening','正在听','朗读已暂停，任务继续。');
      case 'blocked':
      case 'clarify': {
        const message=route.kind==='blocked'?'请在输入框中核对后操作，语音不代替授权。':
          c.scope==='locate'?'没有找到明确的查看位置。':'还不能确定要调整什么，未发送。';
        if(once)return this.close(message);
        return this.state(c,'listening','正在听',message);
      }
      case 'locate': {
        const checkId=this.selected?.checkId;
        if(!checkId||checkId!==turn.checkId){
          if(once)return this.close('没有可核对的当前检查。');
          return this.state(c,'listening','正在听','请打开要查看的检查记录。');
        }
        this.emit(c,{type:'locate',turnId,text:route.text,checkId,ambiguous:route.ambiguous});
        if(once)return this.close('已停止收音');
        return this.state(c,'listening','正在听','仅查看当前位置，不改动文件。');
      }
      case 'review':
        if(!sameRun(current,turn.binding)){
          if(once)return this.close('任务已变化，未发送。');
          return this.state(c,'listening','正在听','原任务已变化，未发送。');
        }
        if(once||ending)this.release(c);
        c.review={turnId,binding:{...current}};
        this.state(c,'waiting','口述调整已转为草稿','先核对文字，再发送给当前会话。');
        this.emit(c,{type:'review',turnId,text:route.text});
        return;
      case 'query':
        this.dispatch(c,turnId,route.text,'query');
        return;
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
