import { decisionPrompt, sameDecision, type VoiceApprovalHost } from './personal-voice-decision';
import type { VoiceApproval } from './execution-approval';
export type { VoiceApprovalHost } from './personal-voice-decision';
import { randomUUID } from 'node:crypto';
import type { ContinuousAudioEvent } from './continuous-audio';
import { sceneActionText, voiceBrief, voicePrefix, type VoiceReference, type VoiceInvitationTarget, type VoiceSignal, type VoiceMode,
  type VoiceActionRequest, type VoiceControlsResult } from './personal-voice-contract';
import type { Message } from './shared';
import type { VoiceDispatch, VoiceIntent, VoiceInterpreter } from './voice-intent';

export type VoiceDevice = {
  start():Promise<void>;close():void;finish():Promise<void>;
  mute():void;resume():Promise<void>;stopSpeaking():void;speak(text:string,approval?:boolean):void;
};
type Turn={ownerId:string;requestId:string;text:string;reference:VoiceReference;closing:boolean;intent:VoiceDispatch};
export type VoiceActionTurn = (turn: Omit<Turn,'closing'> & {
  callId:string; signal:AbortSignal; valid:()=>boolean; recheckValid:()=>boolean; invitation?:VoiceInvitationTarget;
})=>Promise<string|undefined>;
export type VoiceOutgoing = {
  review:(owner:string,current:()=>boolean,send:boolean)=>Promise<string>;
  cancel:(owner:string)=>void;
};
type Host={
  allowed:(owner:string)=>boolean;
  startAllowed:()=>boolean;
  device:(cb:(event:ContinuousAudioEvent)=>void)=>VoiceDevice;
  interpret:VoiceInterpreter;
  send:(turn:Turn)=>void;
  /** Local, purpose-specific requests. Only unhandled voice can fall through to send. */
  actionTurn?:VoiceActionTurn;
  /** Only the native controller can attest the currently authorized operation. */
  takeOver?:(ownerId:string)=>boolean;
  /** Invalidate only this call's native requests. Work has a separate lifetime. */
  endVoiceDesktop?:(ownerId:string,requests:ReadonlySet<string>,callId:string,stopOnly?:boolean)=>void;
  allowSensitive?:(ownerId:string)=>boolean;
  outgoing?:VoiceOutgoing;
  approval?:VoiceApprovalHost;
  /** Return the owner's visible message projection, never Work tool messages. */
  messages:(owner:string)=>readonly Message[];
  emit:(event:VoiceSignal)=>void;
  verify?:(owner:string,ref:VoiceReference)=>boolean;
  verifyInvitation?:(owner:string,target:VoiceInvitationTarget)=>boolean;
  captureInvitationWithdrawal?:(owner:string,callId:string,target?:VoiceInvitationTarget)=>(()=>void)|undefined;
};
type VoiceStateSignal=Extract<VoiceSignal,{type:'state'}>;
type VoiceApprovalSignal=Extract<VoiceSignal,{type:'approval'}>;
type Live={
  decision?:{snapshot:VoiceApproval; id:string; playback:'deferred'|'pending'|'speaking'|'ready'|'silent'};
  polling?:ReturnType<typeof setInterval>;
  answer?:{id:string;ready:boolean;clean:boolean;partial?:string;conflict?:boolean;multiple?:boolean};
  inference?:AbortController;
  token:string;callId:string;ownerId:string;device?:VoiceDevice;generation:number;
  startedAt:number;lastState?:VoiceStateSignal;lastApproval?:VoiceApprovalSignal;
  mode:VoiceMode;reference:VoiceReference;utteranceRef?:VoiceReference;seen:Set<string>;
  heard?:string;speechStarted?:boolean;speechDecision?:string;lastFinal?:string;lastAt?:number;
  buffer?:string;segments?:string[];timer?:ReturnType<typeof setTimeout>;endTimer?:ReturnType<typeof setTimeout>;
  manual?:string;navigation?:string;afterOpen?:{ticket:string;taskId:string;original:string;intent:VoiceDispatch};muted:boolean;history:Set<string>;
  latestRequest?:string;awaiting?:string;reportRequests:Set<string>;respondAfter:number;
  desktopRequests:Set<string>;reviewRevision:number;
  delivery?:boolean;action?:AbortController;afterSpeech?:()=>void;silentAction?:AbortController;
  sourceRequests:Set<string>;receipts:Map<string,string>;spokenReceipts:Set<string>;readback?:string;playback?:boolean;
  latestAction?:string;latestHandled?:string;desktopTracked?:boolean;
  invitation?:{target:VoiceInvitationTarget;answered:boolean};
};
function ref(value:VoiceReference|undefined):VoiceReference {
  if(value===undefined)return {};
  const valid=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=200&&!x.includes('\0');
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('引用无效。');
  const {matterId,taskId,fileRef}=value;
  if(matterId!==undefined&&(!valid(matterId)||taskId!==undefined||fileRef!==undefined) ||
      taskId!==undefined&&!valid(taskId) ||fileRef!==undefined&&(!taskId||!fileRef||!valid(fileRef.version)||
      !valid(fileRef.sessionId)||typeof fileRef.path!=='string'||fileRef.path.length>800))throw Error('引用无效。');
  return {...(matterId&&{matterId}),...(taskId&&{taskId}),...(fileRef&&{fileRef:{path:fileRef.path,version:fileRef.version,sessionId:fileRef.sessionId}})};
}
function invitationTarget(value:VoiceInvitationTarget|undefined):VoiceInvitationTarget|undefined {
  if(value===undefined)return;
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.id!=='string'||
     !/^[a-z\d_-]{1,200}$/iu.test(value.id)||!Number.isSafeInteger(value.version)||value.version<0)
    throw Error('邀约已变化，请重新选择。');
  return {id:value.id,version:value.version};
}
// Compare ASR revisions without making any semantic decision. Losing a prefix
// (including a negation) can never turn an earlier partial into consent.
const comparable=(value:string)=>value.normalize('NFKC').replace(/[\p{P}\s]/gu,'');
const idle='我在听';
const privateValue=/(?:密码|口令|验证码|密钥|私钥|令牌|助记词|银行卡|身份证|\b(?:password|passcode|otp|api[_ -]?key|access[_ -]?token)\b)/iu;
const ticketSecret=/(?:入场码|取票码|票码|核销码|二维码)[\s:：是为号]*(?:[\da-z]{4,}|[零〇幺一二两三四五六七八九]{4,}|https?:)/iu;
const privateSpeech=(text:string)=>privateValue.test(text)||ticketSecret.test(text);
function forwarded(intent:VoiceDispatch) {
  if(intent.kind==='query')return true;
  switch(intent.route){
    case 'agent':case 'desktop':case 'stopTask':case 'workDesk':case 'fileCopies':case 'localDelivery':return true;
    case 'outgoing':{
      // A draft-only turn may continue to the writer. Never retry a send.
      const op=intent.args?.op;
      return op==='draft'||op==='revise'||op==='direct';
    }
    default:return false;
  }
}
function actionableMessage(m:Message) {
  return m.role==='assistant'&&!!m.id&&!m.error&&!m.running&&!!m.finalAnswer&&!!m.text.trim();
}
// A click on a decision already being answered is not a second authorization.
export class VoiceAnswerPending extends Error {}

export class PersonalVoiceService {
  private live?:Live;
  private historyPoll?:ReturnType<typeof setTimeout>;
  constructor(private readonly host:Host,private readonly settleMs=720){}
  get active(){return !!this.live}
  owns(owner:string):boolean {
    const s=this.live;
    return !!s&&s.ownerId===owner&&s.mode!=='ended'&&s.mode!=='error';
  }
  /** Send a display snapshot to one observer, without touching the device or routing a command. */
  replay(owner:string,observer:string,emit:(event:VoiceSignal)=>void):boolean {
    const s=this.live;
    if(!s||!this.owns(owner)||!this.current(s)||!s.lastState)return false;
    const credentials={ownerId:s.ownerId,token:s.token};
    const state={...s.lastState};
    const manual=s.manual;
    const decision=s.decision;
    const approval=s.lastApproval?.approval;
    const snapshot=decision?.snapshot;
    const pending=approval&&snapshot&&snapshot.expiresAt>Date.now()&&
      sameDecision(snapshot,this.host.approval?.pending(this.scope(s)))
      ? {...approval,...(approval.targets&&{targets:[...approval.targets]})}
      : undefined;
    emit({...credentials,type:'joined',observer,startedAt:s.startedAt,reference:ref(s.reference),invitation:!!s.invitation});
    if(!this.current(s))return true;
    emit(state);
    if(!this.current(s))return true;
    if(pending&&s.decision===decision)emit({...credentials,type:'approval',approval:pending});
    if(manual&&this.current(s)&&s.manual===manual)emit({...credentials,type:'manual',text:manual});
    return true;
  }
  /** Stop collecting audio when the final visible observer leaves. */
  unobserved():void {
    const s=this.live;
    if(!s||s.muted)return;
    if(!s.device||s.mode==='starting'||s.mode==='ending'){this.close();return}
    try{this.mute(s)}catch{this.close()}
  }
  private mute(s:Live) {
    if(!s.device||s.muted||s.mode==='starting')return;
    s.muted=true;
    this.retire(s,true);
    s.reviewRevision++;clearTimeout(s.timer);s.awaiting=s.buffer=s.segments=s.heard=s.navigation=undefined;
    s.readback=undefined;s.receipts.clear();this.cancelAction(s);
    s.utteranceRef=undefined;s.speechStarted=false;s.reportRequests.clear();
    s.afterOpen=undefined;s.device.mute();this.state(s,'muted','已静音');
  }
  currentCall(owner:string,requestId:string) {
    const s=this.live;
    if(s?.ownerId===owner&&s.sourceRequests.has(requestId)&&!s.muted&&s.mode!=='ending'&&this.current(s))return s.callId;
  }
  desktopStopped(owner:string,request?:string) {
    const s=this.live;
    if(!s || owner!==s.ownerId || !request || !s.sourceRequests.has(request))return;
    if(s.decision || s.answer){
      clearTimeout(s.timer);
      s.buffer=s.segments=s.utteranceRef=undefined;
    }
    this.retire(s,true);
  }
  /** Only a receipt already verified by the main process can reach this entry. */
  announce(owner:string,callId:string,receiptId:string,text:string) {
    const s=this.live;
    if(!s||s.ownerId!==owner||s.callId!==callId||!this.current(s)||s.muted||s.mode==='ending'||
       !receiptId||!text.trim()||s.spokenReceipts.has(receiptId)||s.receipts.has(receiptId))return false;
    s.receipts.set(receiptId,text);
    this.flushReceipts(s);
    return true;
  }
  private flushReceipts(s:Live) {
    if(!this.current(s)||s.muted||s.decision||!s.device||s.mode==='ending'||s.playback||s.utteranceRef||s.action)return;
    const next=s.receipts.entries().next().value;
    if(!next)return;
    const [receipt,text]=next;
    s.receipts.delete(receipt);s.spokenReceipts.add(receipt);
    this.reply(s,text,true);
  }
  private scope(s:Live) {
    return {owner:s.ownerId,callId:s.callId,requestIds:new Set(s.sourceRequests)};
  }
  private retire(s:Live, cancel=false) {
    if(cancel)this.abortInference(s);
    const previous=s.decision;
    s.decision=s.answer=undefined;
    if(cancel){
      clearInterval(s.polling);s.polling=undefined;
      const scope=this.scope(s);
      s.sourceRequests.clear();
      if(scope.requestIds.size)this.host.approval?.revoke(scope);
    }
    if(previous){
      this.emit(s,{type:'approval'});
      s.device?.stopSpeaking();
    }
  }
  /** A broken audio segment invalidates only its own grant. It is not a
   * user rejection and must never withdraw a replacement on the same task. */
  private invalidateAnswer(s:Live) {
    const item=s.decision?.snapshot;
    this.discardAnswer(s);
    if(!item||!sameDecision(item,this.host.approval?.pending(this.scope(s)))){
      this.checkDecision(s);
      return;
    }
    s.sourceRequests.delete(item.requestId);
    s.reportRequests.delete(item.requestId);
    this.host.approval?.revoke({owner:s.ownerId,callId:s.callId,requestIds:new Set([item.requestId])});
    this.retire(s);
    if(this.current(s)&&!s.muted)this.state(s,'listening',idle,'请再说一次');
  }
  private poll(s:Live) {
    if(!this.host.approval||s.polling)return;
    s.polling=setInterval(()=>this.checkDecision(s),200);
    s.polling.unref();
  }
  private abortInference(s:Live) {
    const active=s.inference;
    s.inference=undefined;
    active?.abort();
  }
  private discardAnswer(s:Live) {
    this.abortInference(s);
    clearTimeout(s.timer);
    s.timer=s.buffer=s.segments=s.utteranceRef=s.answer=undefined;
    // Keep the audio segment bound to its original decision until the next
    // onset. An old decoder tail cannot become an answer to the replacement.
  }
  private checkDecision(s:Live) {
    if(!this.host.approval||!s.sourceRequests.size||s.muted||s.mode==='ending'||this.live!==s)return;
    if(!this.current(s)){this.close();return}
    const next=this.host.approval.pending(this.scope(s));
    if(s.decision){
      if(sameDecision(s.decision.snapshot,next)&&s.decision.snapshot.expiresAt>Date.now())return;
      this.discardAnswer(s);
      this.retire(s);
      this.state(s,'listening',idle);
    }
    if(!next||!s.sourceRequests.has(next.requestId)||next.expiresAt<=Date.now()||s.utteranceRef||
       (s.speechStarted&&!s.speechDecision)||s.buffer||s.manual||!s.device)return;
    const prompt=decisionPrompt(next);
    if(!prompt)return;
    const {spoken,...fields}=prompt;
    const id=randomUUID();
    s.device.stopSpeaking();
    s.decision={snapshot:next,id,playback:spoken?'pending':'silent'};
    this.emit(s,{type:'approval',approval:{id,...fields,pendingId:next.pendingId,
      ...(next.targets && next.targets.length>1 && {targets:next.targets})}});
    this.state(s,'waiting','等你确认');
    s.heard=spoken;
    s.readback=undefined;
    if(spoken)this.readDecision(s);
  }
  private readDecision(s:Live) {
    if(!s.decision||!s.device||!s.heard)return;
    // ContinuousAudio cannot play while the old segment is draining.
    if(s.speechStarted){s.decision.playback='deferred';return}
    s.decision.playback='pending';
    try{s.playback=true;s.device.speak(s.heard,true)}
    catch{s.playback=false;if(s.decision)s.decision.playback='silent'}
  }
  private decide(s:Live,id:string,allow:boolean) {
    const bridge=this.host.approval, pending=s.decision;
    if(!bridge||!pending||pending.id!==id||s.muted||s.mode==='ending'||!this.current(s))return;
    const scope=this.scope(s), item=pending.snapshot;
    if(!scope.requestIds.has(item.requestId)||item.expiresAt<=Date.now()||
        !sameDecision(item,bridge.pending(scope))){
      this.discardAnswer(s);
      this.retire(s);
      this.state(s,'listening',idle,'操作已变化');
      return;
    }
    // An allow click cannot outrun a spoken correction. A cancellation of
    // this exact, still pending proposal wins until the host consumes it.
    if(s.answer || s.utteranceRef || s.buffer || s.inference){
      if(allow)throw new VoiceAnswerPending();
      this.discardAnswer(s);
    }
    // The original owner consumes the versioned operation synchronously.
    // Clear the local handle first to make re-entrant UI callbacks harmless.
    s.decision=s.answer=undefined;
    const result=bridge.decide(scope,item,allow);
    const settledId=result==='accepted'||result==='rejected'?item.pendingId:undefined;
    this.emit(s,{type:'approval',...(settledId&&{settledId})});
    s.device?.stopSpeaking();
    if(result==='accepted'){
      s.awaiting=item.requestId;
      s.respondAfter=0;
      this.state(s,'waiting','执行中');
      this.changed();
    }else{
      s.awaiting=undefined;
      // A refused proposal must not be read back as a failed execution.
      // Other tasks and their reports remain live.
      if(result==='rejected')s.reportRequests.delete(item.requestId);
      this.state(s,'listening',idle,result==='rejected'?'已取消':'操作已变化');
    }
    return result;
  }
  private current(s:Live){return this.live===s&&this.host.allowed(s.ownerId)}
  private emit(s:Live,event:VoiceSignal extends infer T ? T extends VoiceSignal ? Omit<T,'ownerId'|'token'> : never : never) {
    if(this.live!==s)return;
    const signal={...event,ownerId:s.ownerId,token:s.token} as VoiceSignal;
    if(signal.type==='state')s.lastState=signal;
    if(signal.type==='approval')s.lastApproval=signal.approval?signal:undefined;
    this.host.emit(signal);
  }
  private state(s:Live,mode:VoiceMode,label:string,subtitle?:string,issue?:'permission'|'assets'|'device'|'connection') {
    s.mode=mode;this.emit(s,{type:'state',mode,label,subtitle,issue});
  }
  // Stop a pending delivery before any asynchronous lookup or preview can
  // advance. A transport that already accepted it owns its durable receipt.
  private freezeDelivery(s:Live) {
    if(!s.delivery||!s.action)return;
    s.latestAction=undefined;
    this.cancelAction(s);
  }
  private cancelAction(s:Live) {
    const action=s.action;s.action=s.silentAction=s.afterSpeech=undefined;
    action?.abort();
  }
  private afterSpeech(s:Live) {
    const finish=s.afterSpeech;s.afterSpeech=undefined;finish?.();
  }
  private release(s:Live) {
    this.retire(s,true);
    clearTimeout(s.timer);clearTimeout(s.endTimer);clearTimeout(this.historyPoll);
    this.historyPoll=undefined;s.generation++;s.buffer=s.segments=s.heard=s.awaiting=s.navigation=undefined;
    s.utteranceRef=s.afterOpen=s.readback=undefined;s.speechStarted=s.playback=false;s.reportRequests.clear();
    s.receipts.clear();
    this.cancelAction(s);
    const device=s.device;s.device=undefined;
    try{device?.close();return true}catch{return false}
  }
  private endDesktop(s:Live,stopOnly=false) {
    if(!s.desktopTracked)return;
    const requests=s.desktopRequests;
    s.desktopRequests=new Set();
    if(!stopOnly)s.desktopTracked=false;
    this.host.endVoiceDesktop?.(s.ownerId,requests,s.callId,stopOnly);
  }
  /** Not an IPC action. Invalidate callbacks before releasing the device.
   * A later application/window recheck cannot resume a microphone. */
  privateStep(ownerId:string):boolean {
    const s=this.live;
    if(!s || ownerId!==s.ownerId)return false;
    s.muted=true;
    const stopped=this.release(s);
    s.manual=s.latestRequest=s.latestHandled=s.lastFinal=undefined;
    s.lastAt=undefined;
    s.history.clear();s.seen.clear();
    this.emit(s,{type:'manual'});
    if(!stopped){
      this.state(s,'error','无法确认语音设备已停止','请先核实麦克风和播报已关闭。','device');
      this.live=undefined;
      this.endDesktop(s);
      return false;
    }
    this.state(s,'muted','已静音');
    return true;
  }
  close(label='通话已结束') {
    const s=this.live;if(!s)return;
    this.release(s);s.manual=undefined;
    try {this.state(s,'ended',label,'麦克风已关闭')}finally{this.live=undefined;this.endDesktop(s)}
  }
  private fail(s:Live,error?:unknown) {
    if(this.live!==s)return;
    const code=(error as {code?:string})?.code;
    const message=error instanceof Error?error.message:'';
    const issue=code==='permission'||/授权|权限|拒绝/u.test(message)?'permission':
      code==='assets'||/模型|资源|词表/u.test(message)?'assets':'device';
    this.release(s);
    this.state(s,'error',issue==='permission'?'没有麦克风权限':issue==='assets'?'缺少本机语音资源':'语音已断开',
      issue==='permission'?'请本人在系统设置允许麦克风，再重新开启。':issue==='assets'?'请在设置中选择本地语音模型目录。':'收音已停止，请检查设备后重试。',issue);
    this.live=undefined;
    this.endDesktop(s);
  }
  private async connect(s:Live){
    const generation=++s.generation;
    this.state(s,'starting','正在准备本机语音');
    if(this.live!==s||s.generation!==generation)return;
    if(!this.current(s)){this.close();return}
    try{
      const device=this.host.device(e=>{
        if(this.live!==s||s.generation!==generation)return;
        if(!this.current(s)){this.close();return}
        this.audio(s,e);
      });
      if(this.live!==s||s.generation!==generation){device.close();return}
      s.device=device;
      await device.start();
      if(this.live!==s||s.generation!==generation)return;
      if(!this.current(s)){this.close();return}
      if(s.mode==='starting')this.state(s,'listening',idle);
    }catch(e){if(s.generation===generation)this.fail(s,e)}
  }
  async command(a:VoiceActionRequest):Promise<VoiceControlsResult>{
    if(!a||typeof a.ownerId!=='string'||typeof a.token!=='string'||!/^[0-9a-f-]{32,50}$/i.test(a.token))
      throw Error('语音通话标识无效。');
    let s=this.live;
    if(a.op==='start'){
      if(s||!this.host.allowed(a.ownerId)||!this.host.startAllowed())throw Error('通话暂不可用。');
      const reference=ref(a.reference);
      const target=invitationTarget(a.invitation);
      if(target&&(Object.keys(reference).length||!this.host.actionTurn||!this.host.verifyInvitation?.(a.ownerId,target)))
        throw Error('邀约已变化，请重新选择。');
      if(this.host.verify&&!this.host.verify(a.ownerId,reference))throw Error('引用已变化，请重新选择。');
      const history=new Set(this.host.messages(a.ownerId).filter(actionableMessage).map(m=>m.id));
      s={ownerId:a.ownerId,token:a.token,callId:randomUUID(),startedAt:Date.now(),generation:0,mode:'starting',reference,history,seen:new Set(),
        reportRequests:new Set(),desktopRequests:new Set(),sourceRequests:new Set(),receipts:new Map(),spokenReceipts:new Set(),
        reviewRevision:0,muted:false,respondAfter:0,...(target&&{invitation:{target,answered:false}})};
      this.live=s;await this.connect(s);return {};
    }
    if(!s||s.ownerId!==a.ownerId||s.token!==a.token){
      if(a.op==='close'||a.op==='finish')return {};
      throw Error('通话已切换。');
    }
    if(a.op==='close'||!this.current(s)){this.close();return {}}
    if(s.mode==='ending')return {};
    switch(a.op){
      case 'approval': {
        if((a.decision!=='allow'&&a.decision!=='deny')||!this.host.startAllowed()||s.muted||
           !this.decide(s,a.approvalId,a.decision==='allow'))throw Error('操作已变化');
        return {};
      }
      case 'context': {
        if(s.invitation)break;
        const next=ref(a.reference);
        if(this.host.verify&&!this.host.verify(s.ownerId,next)){this.close('引用已失效');return {}}
        if(JSON.stringify(next)!==JSON.stringify(s.reference)){
          if(s.utteranceRef||s.buffer){this.close('引用已变化，已停止收音');return {}}
          // A newly opened viewer may report its own scope before the UI
          // acknowledges it. A context switch can never carry over an edit.
          this.retire(s,true);
          s.reference=next;s.awaiting=s.afterOpen=s.readback=undefined;s.reportRequests.clear();
          this.cancelAction(s);
          s.reviewRevision++;
          s.device?.stopSpeaking();
        }
        break;
      }
      case 'interrupt':
        if(s.decision){this.discardAnswer(s);this.retire(s,true);}
        s.awaiting=s.readback=undefined;s.receipts.clear();s.device?.stopSpeaking();
        if(!s.muted)this.state(s,'listening','已停播');
        break;
      case 'offline':
        if(s.mode==='offline')break;
        this.release(s);s.muted=true;
        this.state(s,'offline','连接中断','麦克风已关闭','connection');
        this.endDesktop(s);
        break;
      case 'online':
        if(s.mode==='offline'){
          let received=false;
          try{received=!!s.latestRequest&&(s.latestRequest===s.latestHandled||this.host.messages(s.ownerId).some(m=>
            m.role==='user'&&m.personalTurn?.requestId===s.latestRequest))}catch{/* Uncertain. */}
          this.state(s,'reconnect','连接已恢复',received?'上一条已收到':
            '请先核对上一条消息。');
        }
        break;
      case 'mute': this.mute(s); break;
      case 'resume': if(s.muted&&s.mode!=='offline'&&this.host.startAllowed()){
        s.muted=false;
        if(!s.device)await this.connect(s);
        else{
          const generation=s.generation, device=s.device;
          this.state(s,'starting','正在恢复通话');
          if(this.live!==s||s.generation!==generation)break;
          if(!this.current(s)){this.close();break}
          try{await device.resume();if(this.current(s)&&s.generation===generation&&s.mode==='starting')this.state(s,'listening',idle)}
          catch(e){if(s.generation===generation)this.fail(s,e)}
        }
      }break;
      case 'discard':
      case 'manual': {
        const draft=a.op==='manual'?s.manual:undefined;
        if(draft&&!this.host.startAllowed())throw Error('请在当前窗口核对。');
        if(s.manual)this.discardAnswer(s);
        s.manual=s.readback=undefined;this.cancelAction(s);this.emit(s,{type:'manual'});
        if(!s.muted)this.state(s,'listening',idle,draft?'已转到文字草稿，未提交。':'已取消，没有执行。');
        return {draft};
      }
      case 'navigated':
        if(a.ticket===s.navigation&&s.navigation&&!s.muted){
          s.navigation=undefined;
          const after=s.afterOpen;
          s.afterOpen=undefined;
          if(a.result==='opened'&&after?.ticket===a.ticket&&s.reference.taskId===after.taskId&&!s.manual){
            this.dispatch(s,after.original,s.reference,after.intent,false);
            return {};
          }
          const message=a.result==='cancelled'?'已取消打开。':a.result==='opened'?'已打开。':a.result==='ambiguous'?'有多份资料，请先选定要看的文件。':
            a.result==='invalid'?'没有这一页，请核对页码。':'当前没有可打开的对应资料。';
          this.state(s,'listening',idle,message);
        }
        break;
      case 'finish': {
        if(!s.device||s.muted||s.mode==='starting'){this.close();break}
        if(s.decision||s.answer||s.inference)this.discardAnswer(s);
        this.retire(s,true);
        this.state(s,'ending','正在结束','已停止收音，正在处理最后一句。');
        this.cancelAction(s);
        s.awaiting=undefined;s.reportRequests.clear();clearTimeout(s.timer);s.device.stopSpeaking();
        const current=s,generation=s.generation;
        // Do this before draining the decoder, even if it never returns.
        this.endDesktop(s);
        if(this.live!==s||s.generation!==generation)return {};
        const close=()=>{
          if(this.live===current&&s.generation===generation)this.close();
        };
        s.endTimer=setTimeout(close,9000);s.endTimer.unref();
        try{
          await s.device.finish();
          if(this.current(current)&&s.generation===generation&&current.buffer)await this.commit(current,true);
        }catch{/* Never replay uncertain tail audio. */}finally{close()}
        break;
      }
      default:throw Error('不支持的语音操作。');
    }
    return {};
  }
  private audio(s:Live,e:ContinuousAudioEvent){
    if(s.mode==='ending'&&e.type!=='final')return;
    if(e.type==='error'){this.fail(s,Error(e.message));return}
    if(e.type==='ended'){this.close('设备已停止');return}
    if(s.muted||s.mode==='starting')return;
    if(e.type==='level'){
      if(Number.isFinite(e.level))this.emit(s,{type:'level',level:Math.max(0,Math.min(1,e.level))});
      return;
    }
    if(e.type==='speaking'){
      if(s.decision){
        if(e.active && s.decision.playback==='pending')s.decision.playback='speaking';
        if(!e.active){
          s.playback=false;
          s.decision.playback=s.decision.playback==='speaking'&&e.completed===true?'ready':'silent';
          this.state(s,'waiting','等你确认');
        }
        return;
      }
      if(e.active&&!s.utteranceRef)this.state(s,'speaking','助理在说',s.heard);
      else if(!e.active){
        s.playback=false;
        if(s.mode==='speaking')this.state(s,'listening',idle,s.readback);
        queueMicrotask(()=>this.flushReceipts(s));
      }
      return;
    }
    if(e.type==='speech')s.speechDecision=s.decision?.id;
    // A version change can precede the next poll. Check before a veto,
    // correction or second onset can revoke the new scope via the old turn.
    if(s.decision && (e.type!=='partial'||s.buffer)){
      const item=s.decision.snapshot;
      if(item.expiresAt<=Date.now()||!sameDecision(item,this.host.approval?.pending(this.scope(s)))){
        this.discardAnswer(s);
        this.retire(s);
        this.state(s,'listening',idle,'操作已变化');
      }
    }
    if(s.speechDecision && s.speechDecision!==s.decision?.id){
      if(e.type==='speech'||e.type==='partial'){s.speechStarted=true;return}
      if(e.type==='final'){
        if(!e.id||s.seen.has(e.id))return;
        s.seen.add(e.id);
        if(s.seen.size>4096){this.close('请重新开启通话');return}
      }
      s.speechStarted=false;
      if(s.decision?.playback==='deferred')this.readDecision(s);
      return;
    }
    if(e.type==='silence'){
      // Lost audio must not be combined with the preceding answer. No
      // partial text can by itself grant, reject or modify a proposal.
      if(s.answer?.partial||s.answer?.conflict||s.answer?.multiple)this.invalidateAnswer(s);
      if(!s.buffer)s.answer=undefined;
      s.speechStarted=false;
      if(s.buffer)this.schedule(s);
      else{
        s.utteranceRef=undefined;
        if(s.mode==='transcribing')this.state(s,'listening',idle);
        this.afterSpeech(s);
        this.flushReceipts(s);
      }
      return;
    }
    if(e.type==='speech'||e.type==='partial'){
      this.freezeDelivery(s);
      this.abortInference(s);
      if(s.decision&&s.buffer&&s.answer){
        // A second onset voids the earlier affirmative, even if the new
        // segment has no final. Keep the original version bound until EOF.
        s.answer.multiple=true;
        if(e.type==='speech')s.answer.partial=undefined;
      }
      if(e.type==='speech' && s.decision && !s.buffer)
        s.answer={id:s.decision.id,ready:s.decision.playback==='ready',clean:false};
      if(e.type==='partial'&&s.answer){
        const revision=comparable(e.text);
        if(!revision.startsWith(s.answer.partial??''))s.answer.conflict=true;
        s.answer.partial=revision;
      }
      s.readback=undefined;
      clearTimeout(s.timer);s.utteranceRef??=s.reference;s.awaiting=s.navigation=s.afterOpen=undefined;
      s.reviewRevision++;
      s.speechStarted=true;s.respondAfter=Date.now()+1800;
      const caption=e.type==='partial'? [s.buffer,e.text].filter(Boolean).join('，').slice(-5000) :s.buffer||'正在听…';
      this.state(s,'transcribing','正在听你说',privateSpeech(caption)?'涉及私密信息，未提交。':caption);
      return;
    }
    if(e.type!=='final'||!e.id||s.seen.has(e.id)||!e.text.trim())return;
    s.seen.add(e.id);
    if(s.seen.size>4096){this.close('请重新开启通话');return}
    const part=e.text.trim();
    // A decoder can replay a final with a new id before the current buffer
    // settles. Only a new speech onset distinguishes deliberate repetition.
    if(part===s.lastFinal&&Date.now()-(s.lastAt||0)<2000&&!s.speechStarted)return;
    this.freezeDelivery(s);
    this.abortInference(s);
    if(s.answer){
      s.answer.clean=(!s.buffer||s.answer.clean)&&s.speechStarted===true&&e.approvalSafe===true;
      if(!comparable(part).startsWith(s.answer.partial??''))s.answer.conflict=true;
    }
    s.readback=undefined;
    s.speechStarted=false;
    s.lastAt=Date.now();s.lastFinal=part;
    s.reviewRevision++;
    s.utteranceRef??=s.reference;
    s.segments=s.buffer?[...(s.segments??[s.buffer]),part]:[part];
    s.buffer=s.segments.join('，');
    clearTimeout(s.timer);
    if(s.buffer.length>5000){this.close('这句话过长，请分段说');return}
    if(privateSpeech(sceneActionText(s.buffer,this.host.allowSensitive?.(s.ownerId)===true))){
      this.discardAnswer(s);
      if(s.decision)this.retire(s,true);
      if(s.mode!=='ending')this.state(s,'listening',idle,'请本人输入私密信息');
      return;
    }
    if(s.mode==='ending')return;
    this.state(s,'transcribing','等你说完',s.buffer);
    this.schedule(s);
  }
  private schedule(s:Live){
    clearTimeout(s.timer);
    s.timer=setTimeout(()=>{if(this.current(s)&&!s.muted)void this.commit(s,false)},this.settleMs);
    s.timer.unref();
  }
  /** Keep the original utterance and decision occupied until the model
   * returns. A new onset, click, version change or close invalidates it. */
  private async commit(s:Live,ending:boolean){
    const original=s.buffer, reference=s.utteranceRef||s.reference;
    if(!original||!this.current(s)||s.muted||s.inference)return;
    const pending=s.decision, answer=s.answer, item=pending?.snapshot;
    const generation=s.generation, controller=new AbortController();
    const invitation=s.invitation&&!s.invitation.answered?s.invitation.target:undefined;
    // An open report can accompany an invitation. Only a separate matter
    // excludes the invitation route in CompanionService.voiceAction.
    const withdrawInvitation=!pending&&!answer&&!ending&&!s.manual&&!reference.matterId
      ? this.host.captureInvitationWithdrawal?.(s.ownerId,s.callId,invitation) : undefined;
    const played=!!answer?.ready&&pending?.playback==='ready';
    const deadline=Date.now()+30_000;
    clearTimeout(s.timer);
    s.inference=controller;
    const timeout=setTimeout(()=>controller.abort(),30_000);
    timeout.unref();
    let intent:VoiceIntent|undefined;
    try{
      const cancelled=new Promise<undefined>(resolve=>{
        controller.signal.addEventListener('abort',()=>resolve(undefined),{once:true});
      });
      intent=await Promise.race([cancelled,this.host.interpret({
        surface:'personal',ownerId:s.ownerId,callId:s.callId,utterance:original,
        segments:s.segments?.slice(),reference:ref(reference),signal:controller.signal,
        manual:s.manual,invitation:!!invitation,boundInvitation:invitation&&{...invitation},ending,busy:!!s.action||!!s.awaiting,
        pending:item&&{target:item.target,count:item.count,unit:item.unit,
          consequence:item.consequence,spokenComplete:played},
      })]);
    }catch{/* No fallback to a keyword, task or implicit decision. */}
    finally{clearTimeout(timeout)}
    if(s.inference!==controller||this.live!==s||generation!==s.generation)return;
    s.inference=undefined;
    if(!this.current(s)){this.close();return}
    if(s.muted||ending!==(s.mode==='ending')||reference!==s.reference||pending!==s.decision||
      answer!==s.answer||s.buffer!==original)return;
    s.answer=s.utteranceRef=s.buffer=s.segments=undefined;
    if(item&&(item.expiresAt<=Date.now()||!sameDecision(item,this.host.approval?.pending(this.scope(s))))){
      this.checkDecision(s);
      return;
    }
    if(!this.host.startAllowed()||controller.signal.aborted||Date.now()>=deadline)intent=undefined;
    if(!intent){
      this.cancelAction(s);
      if(pending)this.state(s,'waiting','请再说一次');
      else if(!ending)this.state(s,'listening',idle,'请再说一次');
      this.flushReceipts(s);
      return;
    }
    if(ending){
      if(!pending&&!answer&&!invitation&&!s.manual&&
        (intent.kind==='query'||intent.kind==='task'&&intent.route==='agent'))
        this.dispatch(s,original,reference,intent,true);
      return;
    }
    if(intent.kind==='interrupt'){
      s.silentAction=s.action;
      s.receipts.clear();
    }else{
      if(intent.kind!=='takeover')s.latestAction=undefined;
      this.cancelAction(s);
    }
    if(pending){
      const fresh=answer?.id===pending.id&&answer.clean&&played&&pending.playback==='ready';
      if(intent.kind==='approve'||intent.kind==='deny'){
        if(answer?.conflict||intent.kind==='approve'&&answer?.multiple){
          this.invalidateAnswer(s);
          return;
        }
        if(fresh&&Object.keys(intent).length===1)this.decide(s,pending.id,intent.kind==='approve');
        else this.state(s,'waiting','请再说一次');
        return;
      }
      if(intent.kind==='revise'){
        // Cancel exactly the original scope before handing the new request
        // to the agent. Never answer the replacement on this utterance.
        if(!fresh||intent.finish||intent.route!=='agent'){this.invalidateAnswer(s);return}
        if(this.decide(s,pending.id,false)!=='rejected'||!this.current(s)||s.muted)return;
      }else if(intent.kind==='interrupt'){
        s.device?.stopSpeaking();
        this.state(s,'waiting','已停播');
        return;
      }else if(intent.kind!=='finish'&&intent.kind!=='mute'&&intent.kind!=='takeover'){
        // A question or uncertainty is neither a decision nor an instruction
        // to the agent. Read only the host's description of this same action.
        this.state(s,'waiting','请再说一次');
        if(intent.kind==='query'||intent.kind==='clarify')this.readDecision(s);
        return;
      }
    }else if(answer||intent.kind==='approve'){
      this.state(s,'listening',idle);
      return;
    }else if(intent.kind==='revise'||intent.kind==='deny'||intent.kind==='discard'){
      // A request may already have reached Work before the first UI poll.
      this.retire(s,true);
    }
    switch(intent.kind){
      case 'finish':this.close();return;
      case 'mute':this.mute(s);return;
      case 'takeover':{
        this.retire(s,true);
        const taken=this.host.takeOver?.(s.ownerId);
        s.awaiting=s.navigation=s.afterOpen=undefined;
        if(s.manual){s.manual=undefined;this.emit(s,{type:'manual'})}
        s.device?.stopSpeaking();
        this.endDesktop(s,true);
        if(this.current(s)&&!s.muted)this.state(s,'listening',idle,taken?'已交给你':'没有正在操作的窗口');
        return;
      }
      case 'interrupt':
        s.device?.stopSpeaking();this.state(s,'listening','已停播');this.afterSpeech(s);return;
      case 'deny':
      case 'discard':
        if(intent.kind==='discard')withdrawInvitation?.();
        s.device?.stopSpeaking();
        s.awaiting=s.navigation=s.afterOpen=undefined;
        if(s.manual)void this.command({op:'discard',ownerId:s.ownerId,token:s.token});
        else this.state(s,'listening',idle,s.delivery?undefined:'已取消这句话，未提交。');
        this.flushReceipts(s);
        return;
      case 'outgoingCancel':
      case 'outgoingReview':
        if(!this.host.outgoing||invitation||intent.kind==='outgoingReview'&&s.manual)break;
        s.awaiting=undefined;
        s.device?.stopSpeaking();
        if(intent.kind==='outgoingCancel'){
          s.manual=undefined;
          this.emit(s,{type:'manual'});
          try{
            this.host.outgoing.cancel(s.ownerId);
            this.state(s,'listening',idle,s.delivery?undefined:'已取消草稿核对');
            this.flushReceipts(s);
          }catch{
            this.state(s,'listening',idle,'未能取消核对，请到主对话查看。');
          }
        }else void this.preview(s,this.host.outgoing,intent.send);
        return;
      case 'review':
        if(invitation)break;
        this.manual(s,original,intent.highlights);
        return;
      case 'navigate':{
        if(invitation||s.manual)break;
        const target=intent.target;
        if(target.kind==='page'&&(!Number.isSafeInteger(target.page)||target.page<1||target.page>9999))break;
        const ticket=randomUUID();
        if(intent.after!==undefined){
          if(target.kind!=='report'||!reference.taskId||!intent.after.trim()||!original.includes(intent.after))break;
          const revision=intent.revision;
          if(revision!==undefined&&!['scope','priority','rework'].includes(revision))break;
          s.afterOpen={ticket,taskId:reference.taskId,original,intent:revision
            ? {kind:'task',route:'agent',text:intent.after,args:{project:{revision}}}
            : {kind:'query',text:intent.after}};
        }
        s.navigation=ticket;
        this.state(s,'listening',idle,s.afterOpen?'正在打开对应交付…':original);
        this.emit(s,{type:'navigate',target,ticket});
        return;
      }
      case 'query':
      case 'task':
      case 'revise':
        if(intent.finish&&(s.manual||invitation)){this.close();return}
        if(s.manual||invitation&&(intent.kind==='query'||intent.route!=='invitation'))break;
        this.dispatch(s,original,reference,intent,false,invitation);
        return;
    }
    this.state(s,'listening',idle,'请再说一次');
    this.flushReceipts(s);
  }
  private dispatch(s:Live,text:string,reference:VoiceReference,intent:VoiceDispatch,ending:boolean,invitation?:VoiceInvitationTarget) {
    if(!this.current(s)||s.muted||s.reference!==reference)return;
    if(this.host.verify&&!this.host.verify(s.ownerId,reference)){this.close('引用已变化');return}
    if(invitation&&!this.host.verifyInvitation?.(s.ownerId,invitation)){
      this.state(s,'listening',idle,'邀约已变化，请重新选择。');
      return;
    }
    const finish=!ending&&intent.finish===true;
    if(!ending&&!finish&&this.host.actionTurn){
      void this.routeAction(s,text,reference,intent,this.host.actionTurn,invitation);
      return;
    }
    if(intent.kind!=='query'&&intent.route!=='agent'){
      if(finish)this.close();
      else if(!ending)this.state(s,'listening',idle,'请再说一次');
      this.flushReceipts(s);
      return;
    }
    if(finish){this.release(s);s.muted=true;this.endDesktop(s)}
    this.submit(s,text,reference,'voice-'+randomUUID(),intent,ending,finish);
  }
  private manual(s:Live,text:string,highlights?:string[]) {
    const repeated=!!s.manual;
    s.manual??=text;this.emit(s,{type:'manual',text:s.manual});
    if(repeated){this.state(s,'listening','等你核对');return}
    // Only two short, literal, non-private spans may be echoed. Never
    // synthesize a recipient or read the contents of a manual draft aloud.
    const [subject,recipient]=highlights??[];
    const echo=highlights?.length===2&&subject!==recipient&&
      /^[\p{Script=Han}a-zA-Z]{1,15}$/u.test(subject)&&/^[\p{Script=Han}a-zA-Z]{1,20}$/u.test(recipient)&&
      text.includes(subject)&&text.includes(recipient)&&!privateSpeech(text)&&
      !/支付|账号|机密|保密|隐私/u.test(text);
    this.reply(s,echo?'你说把'+subject+'发给'+recipient+'。':'需要本人核对。');
  }
  private async routeAction(s:Live,text:string,reference:VoiceReference,intent:VoiceDispatch,route:VoiceActionTurn,invitation?:VoiceInvitationTarget) {
    this.cancelAction(s);
    const requestId='voice-'+randomUUID(), controller=new AbortController();
    const generation=s.generation;
    s.action=controller;s.sourceRequests.add(requestId);s.desktopRequests.add(requestId);s.desktopTracked=true;
    s.delivery=intent.kind!=='query'&&(intent.route==='outgoing'||intent.route==='invitation'||
      intent.route==='watch'||intent.route==='desktop'&&!!intent.args?.draft);
    s.latestAction=requestId;
    s.awaiting=undefined;s.device?.stopSpeaking();
    const active=()=>this.current(s)&&generation===s.generation&&!s.muted&&s.mode!=='ending'&&reference===s.reference;
    const admitted=()=>active()&&s.action===controller&&!controller.signal.aborted;
    const valid=()=>admitted()&&!s.utteranceRef;
    const recheckValid=()=>active()&&!s.utteranceRef&&s.latestAction===requestId&&!s.action;
    const finish=(result:string|undefined,failed=false)=>{
      if(!valid())return;
      const silent=s.silentAction===controller;
      s.action=s.silentAction=undefined;
      if(result!==undefined||invitation){
        if(result!==undefined&&!failed){
          if(invitation&&s.invitation?.target===invitation)s.invitation.answered=true;
          s.latestRequest=s.latestHandled=requestId;
          this.emit(s,{type:'accepted',requestId});
        }
        const response=result??'没有更新这份邀约。';
        if(silent){s.readback=voiceBrief(response);this.state(s,'listening',idle,s.readback);}
        else this.reply(s,response,true);
      }else if(!forwarded(intent)){
        this.state(s,'listening',idle,'请再说一次');
      }else{
        this.submit(s,text,reference,requestId,intent,false,false,silent);
      }
      this.flushReceipts(s);
    };
    const settle=(result:string|undefined,failed=false)=>{
      if(s.utteranceRef)s.afterSpeech=()=>finish(result,failed);
      else finish(result,failed);
    };
    this.poll(s);
    this.state(s,'waiting','正在处理',text);
    try{
      const result=await route({ownerId:s.ownerId,callId:s.callId,requestId,text,reference,intent,signal:controller.signal,valid,recheckValid,invitation});
      if(admitted())settle(result);
    }catch{
      if(admitted())settle(invitation?'请打开原邀约核对。':'请核对主对话，再决定是否重试。',true);
    }
  }
  private submit(s:Live,text:string,reference:VoiceReference,requestId:string,intent:VoiceDispatch,ending:boolean,finish:boolean,silent=false) {
    const transportGeneration=s.generation;
    try{
      if(!ending&&!finish){s.desktopRequests.add(requestId);s.desktopTracked=true;s.sourceRequests.add(requestId);}
      this.host.send({ownerId:s.ownerId,text:voicePrefix+text,reference,requestId,intent,closing:finish||ending});
      // A trusted private stop can be raised synchronously by the controller
      // during admission. Never restore its cleared buffer, TTS or waiting state.
      if(this.live!==s||s.generation!==transportGeneration)return;
      if(!ending&&!finish)this.poll(s);
      s.latestRequest=requestId;
      this.emit(s,{type:'accepted',requestId});
      if(finish){this.close();return}
      if(ending)return;
      s.respondAfter=0;
      if(!silent){s.awaiting=requestId;s.reportRequests.add(requestId);}
      this.state(s,'waiting','已提交',text);
      this.changed();
    }catch(error){
      if(this.live!==s||s.generation!==transportGeneration)return;
      if(ending||finish){this.close('最后一句待核实');return}
      if((error as {code?:string})?.code==='modelScope'){
        this.state(s,'listening',idle,'请在「外部模型」授权对话与附件');
        return;
      }
      this.state(s,'listening',idle,'上一句提交结果待核实');
    }
  }
  private async preview(s:Live,outgoing:VoiceOutgoing,send:boolean){
    s.delivery=send;
    const revision=s.reviewRevision,generation=s.generation;
    const current=()=>this.current(s)&&generation===s.generation&&revision===s.reviewRevision&&!s.muted&&s.mode!=='ending';
    this.state(s,'waiting','正在核对草稿');
    try{
      const result=await outgoing.review(s.ownerId,current,send);
      if(current())this.reply(s,result);
    }catch{
      if(current())this.state(s,'listening',idle,'无法打开核对，请在主对话查看草稿。未发送。');
    }
  }
  private reply(s:Live,text:string,retain=false){
    if(!this.current(s)||s.muted||s.decision||!s.device||s.mode==='ending'||s.utteranceRef)return;
    s.heard=voiceBrief(text);
    s.readback=retain?s.heard:undefined;
    this.state(s,'listening',idle,s.heard);
    try{
      s.device.stopSpeaking();s.playback=true;
      s.device.speak(s.heard);
    }catch{
      s.playback=false;
      this.state(s,'listening',idle,s.readback??'暂时不能播报，请查看文字。');
    }
  }
  /** Only speak a new, matched reply or a final report from this call. */
  changed(id?:string) {
    const s=this.live;
    if(!s||(id&&s.ownerId!==id))return;
    if(!this.current(s)){this.close();return}
    if(s.muted||s.mode==='ending'||(!s.awaiting&&!s.reportRequests.size))return;
    // The host notifies the owner before the main conversation refreshes.
    // Bind the matching card now instead of painting a second approval first.
    if(id===s.ownerId&&s.awaiting&&s.mode==='waiting'&&!s.decision&&s.polling){
      try{this.checkDecision(s)}catch{this.close('主会话已变化');return}
      if(s.decision||this.live!==s)return;
    }
    if(this.historyPoll)return;
    this.historyPoll=setTimeout(()=>{
      this.historyPoll=undefined;
      if(!this.current(s)||s.muted||s.mode==='ending')return;
      try{
        this.checkDecision(s);
        if(s.decision)return;
        const messages=this.host.messages(s.ownerId);
        let last:string|undefined,reply:{text:string;retain:boolean}|undefined;
        for(const m of messages){
          if(m.role==='user'){last=m.personalTurn?.requestId;continue}
          if(!actionableMessage(m)||s.history.has(m.id))continue;
          s.history.add(m.id);
          const report=m.personalDelivery;
          if(report&&s.reportRequests.delete(report.delegationId)){
            const v=report.verification;
            const brief=v?[v.conclusion,...v.limitations.slice(0,1)].join(' '):
              report.items.length===1&&report.items[0].status!=='failed'&&!report.unstarted?.length?
              report.items[0].summary:m.text;
            // Keep the matched delivery readable after short playback, just like a direct receipt.
            reply={text:brief,retain:true};
            if(s.awaiting===report.delegationId)s.awaiting=undefined;
          }else if(!report&&last&&last===s.awaiting){
            reply={text:m.text,retain:false};s.awaiting=undefined;
          }
        }
        if(reply?.text&&Date.now()>=s.respondAfter&&s.mode!=='speaking')this.reply(s,reply.text,reply.retain);
      }catch{this.close('主会话已变化')}
    },100);
    this.historyPoll.unref();
  }
}
