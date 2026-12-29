import { randomUUID } from 'node:crypto';
import type { ContinuousAudioEvent } from './continuous-audio';
import { stopDesktopIntent } from './freefall-intent';
import { sceneActionText, spokenTurn, spokenWithdrawal, voiceBrief, voiceReview, voicePrefix, type VoiceReference, type VoiceSignal, type VoiceMode,
  type VoiceActionRequest, type VoiceControlsResult } from './personal-voice-contract';
import type { Message } from './shared';

export type VoiceDevice = {
  start():Promise<void>;close():void;finish():Promise<void>;
  mute():void;resume():Promise<void>;stopSpeaking():void;speak(text:string):void;
};
type Turn={ownerId:string;requestId:string;text:string;reference:VoiceReference;closing:boolean};
export type VoiceOutgoing = {
  intent:(text:string)=>'review'|'cancel'|undefined;
  review:(owner:string,current:()=>boolean)=>Promise<string>;
  cancel:(owner:string)=>void;
};
type Host={
  allowed:(owner:string)=>boolean;
  startAllowed:()=>boolean;
  device:(cb:(event:ContinuousAudioEvent)=>void)=>VoiceDevice;
  send:(turn:Turn)=>void;
  /** Only the native controller can attest the currently authorized operation. */
  takeOver?:(ownerId:string,utterance:string)=>boolean;
  /** Invalidate only this call's native requests. Work has a separate lifetime. */
  endVoiceDesktop?:(ownerId:string,requests:ReadonlySet<string>)=>void;
  allowSensitive?:(ownerId:string)=>boolean;
  outgoing?:VoiceOutgoing;
  /** Return the owner's visible message projection, never Work tool messages. */
  messages:(owner:string)=>readonly Message[];
  emit:(event:VoiceSignal)=>void;
  verify?:(owner:string,ref:VoiceReference)=>boolean;
};
type Live={
  token:string;ownerId:string;device?:VoiceDevice;generation:number;
  mode:VoiceMode;reference:VoiceReference;utteranceRef?:VoiceReference;seen:Set<string>;
  heard?:string;speechStarted?:boolean;lastFinal?:string;lastAt?:number;
  buffer?:string;timer?:ReturnType<typeof setTimeout>;endTimer?:ReturnType<typeof setTimeout>;
  manual?:string;navigation?:string;afterOpen?:{ticket:string;taskId:string;text:string};muted:boolean;history:Set<string>;
  latestRequest?:string;awaiting?:string;reportRequests:Set<string>;respondAfter:number;
  desktopRequests:Set<string>;reviewRevision:number;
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
const idle='我在听';
const privateValue=/(?:密码|口令|验证码|密钥|私钥|令牌|助记词|银行卡|身份证|\b(?:password|passcode|otp|api[_ -]?key|access[_ -]?token)\b)/iu;
function actionableMessage(m:Message) {
  return m.role==='assistant'&&!!m.id&&!m.error&&!m.running&&!!m.finalAnswer&&!!m.text.trim();
}
export class PersonalVoiceService {
  private live?:Live;
  private historyPoll?:ReturnType<typeof setTimeout>;
  constructor(private readonly host:Host,private readonly settleMs=720){}
  get active(){return !!this.live}
  private current(s:Live){return this.live===s&&this.host.allowed(s.ownerId)}
  private emit(s:Live,event:VoiceSignal extends infer T ? T extends VoiceSignal ? Omit<T,'ownerId'|'token'> : never : never) {
    if(this.live===s)this.host.emit({...event,ownerId:s.ownerId,token:s.token} as VoiceSignal);
  }
  private state(s:Live,mode:VoiceMode,label:string,subtitle?:string,issue?:'permission'|'assets'|'device'|'connection') {
    s.mode=mode;this.emit(s,{type:'state',mode,label,subtitle,issue});
  }
  private release(s:Live) {
    clearTimeout(s.timer);clearTimeout(s.endTimer);clearTimeout(this.historyPoll);
    this.historyPoll=undefined;s.generation++;s.buffer=s.heard=s.awaiting=s.navigation=undefined;
    s.utteranceRef=s.afterOpen=undefined;s.speechStarted=false;s.reportRequests.clear();
    const device=s.device;s.device=undefined;
    try{device?.close();return true}catch{return false}
  }
  private endDesktop(s:Live) {
    if(!s.desktopRequests.size)return;
    const requests=s.desktopRequests;
    s.desktopRequests=new Set();
    this.host.endVoiceDesktop?.(s.ownerId,requests);
  }
  /** Not an IPC action. Invalidate callbacks before releasing the device.
   * A later application/window recheck cannot resume a microphone. */
  privateStep(ownerId:string):boolean {
    const s=this.live;
    if(!s || ownerId!==s.ownerId)return false;
    s.muted=true;
    const stopped=this.release(s);
    s.manual=s.latestRequest=s.lastFinal=undefined;
    s.lastAt=undefined;
    s.history.clear();s.seen.clear();
    this.emit(s,{type:'manual'});
    if(!stopped){
      this.state(s,'error','无法确认语音设备已停止','请先核实麦克风和播报已关闭。','device');
      this.live=undefined;
      this.endDesktop(s);
      return false;
    }
    this.state(s,'muted','已静音','麦克风和播报已关闭，办完后再继续。');
    return true;
  }
  close(label='通话已结束') {
    const s=this.live;if(!s)return;
    this.release(s);s.manual=undefined;
    try {this.state(s,'ended',label,'麦克风已关，已交办的后台工作继续。')}finally{this.live=undefined;this.endDesktop(s)}
  }
  private fail(s:Live,error?:unknown) {
    if(this.live!==s)return;
    const code=(error as {code?:string})?.code;
    const message=error instanceof Error?error.message:'';
    const issue=code==='permission'||/授权|权限|拒绝/u.test(message)?'permission':
      code==='assets'||/模型|资源|词表/u.test(message)?'assets':'device';
    this.release(s);
    this.state(s,'error',issue==='permission'?'没有麦克风权限':issue==='assets'?'缺少本机语音资源':'语音已断开',
      issue==='permission'?'请本人在系统设置允许麦克风，再重新开启。':issue==='assets'?'请在设置中选择本地语音模型目录。':'收音已停止。请检查设备后重新开启，未确认的内容不会重发。',issue);
    this.live=undefined;
    this.endDesktop(s);
  }
  private async connect(s:Live,resume=false){
    const generation=++s.generation;
    this.state(s,'starting','正在准备本机语音');
    try{
      const device=this.host.device(e=>{
        if(this.live!==s||s.generation!==generation)return;
        if(!this.current(s)){this.close();return}
        this.audio(s,e);
      });
      s.device=device;
      await device.start();
      if(!this.current(s)||generation!==s.generation){device.close();return}
      if(s.mode==='starting')this.state(s,'listening',idle,resume?'没有重发上一句。':'随时可以插话。');
    }catch(e){if(s.generation===generation)this.fail(s,e)}
  }
  async command(a:VoiceActionRequest):Promise<VoiceControlsResult>{
    if(!a||typeof a.ownerId!=='string'||typeof a.token!=='string'||!/^[0-9a-f-]{32,50}$/i.test(a.token))
      throw Error('语音通话标识无效。');
    let s=this.live;
    if(a.op==='start'){
      if(s||!this.host.allowed(a.ownerId)||!this.host.startAllowed())throw Error('请先返回个人助理，结束已有语音输入。');
      const reference=ref(a.reference);
      if(this.host.verify&&!this.host.verify(a.ownerId,reference))throw Error('引用已变化，请重新选择。');
      const history=new Set(this.host.messages(a.ownerId).filter(actionableMessage).map(m=>m.id));
      s={ownerId:a.ownerId,token:a.token,generation:0,mode:'starting',reference,history,seen:new Set(),
        reportRequests:new Set(),desktopRequests:new Set(),reviewRevision:0,muted:false,respondAfter:0};
      this.live=s;await this.connect(s);return {};
    }
    if(!s||s.ownerId!==a.ownerId||s.token!==a.token){
      if(a.op==='close'||a.op==='finish')return {};
      throw Error('通话已切换。');
    }
    if(a.op==='close'||!this.current(s)){this.close();return {}}
    if(s.mode==='ending')return {};
    switch(a.op){
      case 'context': {
        const next=ref(a.reference);
        if(this.host.verify&&!this.host.verify(s.ownerId,next)){this.close('引用已失效');return {}}
        if(JSON.stringify(next)!==JSON.stringify(s.reference)){
          if(s.utteranceRef||s.buffer){this.close('引用已变化，已停止收音');return {}}
          // A newly opened viewer may report its own scope before the UI
          // acknowledges it. A context switch can never carry over an edit.
          s.reference=next;s.awaiting=s.afterOpen=undefined;s.reportRequests.clear();
          s.reviewRevision++;
          s.device?.stopSpeaking();
        }
        break;
      }
      case 'interrupt':
        s.awaiting=undefined;s.device?.stopSpeaking();
        if(!s.muted)this.state(s,'listening','已停播','工作仍在继续。');
        break;
      case 'offline':
        this.release(s);s.muted=true;
        this.state(s,'offline','连接中断','已关闭麦克风。保留已提交的消息，不会自动重发。','connection');
        this.endDesktop(s);
        break;
      case 'online':
        if(s.mode==='offline'){
          let received=false;
          try{received=!!s.latestRequest&&this.host.messages(s.ownerId).some(m=>
            m.role==='user'&&m.personalTurn?.requestId===s.latestRequest)}catch{/* Uncertain. */}
          this.state(s,'reconnect','连接已恢复',received?'已核对，上一条提交已收到。点恢复继续，不会重发。':
            '请核对原对话中的上一句，点恢复后继续。不会自动重发。');
        }
        break;
      case 'mute': if(s.device&&!s.muted&&s.mode!=='starting'){
        s.muted=true;s.reviewRevision++;clearTimeout(s.timer);s.awaiting=s.buffer=s.heard=s.navigation=undefined;
        s.utteranceRef=undefined;s.speechStarted=false;s.reportRequests.clear();
        s.afterOpen=undefined;s.device.mute();this.state(s,'muted','已静音','麦克风和播报已关闭，点恢复后继续。');
      }break;
      case 'resume': if(s.muted&&s.mode!=='offline'&&this.host.startAllowed()){
        s.muted=false;
        if(!s.device)await this.connect(s,true);
        else{
          const generation=s.generation;
          this.state(s,'starting','正在恢复通话');
          try{await s.device.resume();if(this.current(s)&&s.generation===generation&&s.mode==='starting')this.state(s,'listening',idle)}
          catch(e){if(s.generation===generation)this.fail(s,e)}
        }
      }break;
      case 'discard':
      case 'manual': {
        const draft=a.op==='manual'?s.manual:undefined;
        if(draft&&!this.host.startAllowed())throw Error('请在当前窗口核对。');
        s.manual=undefined;this.emit(s,{type:'manual'});
        if(!s.muted)this.state(s,'listening',idle,draft?'已转到文字草稿，未提交。':'已取消，没有执行。');
        return {draft};
      }
      case 'navigated':
        if(a.ticket===s.navigation&&s.navigation&&!s.muted){
          s.navigation=undefined;
          const after=s.afterOpen;
          s.afterOpen=undefined;
          if(a.result==='opened'&&after?.ticket===a.ticket&&s.reference.taskId===after.taskId&&!s.manual){
            s.buffer=after.text;
            this.commit(s,false);
            return {};
          }
          const message=a.result==='cancelled'?'已取消打开。':a.result==='opened'?'已打开。':a.result==='ambiguous'?'有多份资料，请先选定要看的文件。':
            a.result==='invalid'?'没有这一页，请核对页码。':'当前没有可打开的对应资料。';
          this.state(s,'listening',idle,message);
        }
        break;
      case 'finish': {
        if(!s.device||s.muted||s.mode==='starting'){this.close();break}
        this.state(s,'ending','正在结束','已停止收音，正在处理最后一句。');
        s.awaiting=undefined;s.reportRequests.clear();clearTimeout(s.timer);s.device.stopSpeaking();
        const current=s,generation=s.generation;
        // Do this before draining the decoder, even if it never returns.
        this.endDesktop(s);
        if(this.live!==s||s.generation!==generation)return {};
        const complete=()=>{
          if(this.live!==current||s.generation!==generation)return;
          if(this.current(current)&&current.buffer)this.commit(current,true);
          if(this.live===current)this.close();
        };
        s.endTimer=setTimeout(complete,9000);s.endTimer.unref();
        try{await s.device.finish()}catch{/* Never replay uncertain tail audio. */}finally{complete()}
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
      if(e.active&&!s.utteranceRef)this.state(s,'speaking','助理在说',s.heard);
      else if(!e.active&&s.mode==='speaking')this.state(s,'listening',idle);
      return;
    }
    if(e.type==='silence'){
      s.speechStarted=false;
      clearTimeout(s.timer);
      if(s.buffer){
        s.timer=setTimeout(()=>{if(this.current(s)&&!s.muted)this.commit(s,false)},this.settleMs);
        s.timer.unref();
      }else{
        s.utteranceRef=undefined;
        if(s.mode==='transcribing')this.state(s,'listening',idle);
      }
      return;
    }
    if(e.type==='speech'||e.type==='partial'){
      clearTimeout(s.timer);s.utteranceRef??=s.reference;s.awaiting=s.navigation=s.afterOpen=undefined;
      s.reviewRevision++;
      s.speechStarted=true;s.respondAfter=Date.now()+1800;
      const caption=e.type==='partial'? [s.buffer,e.text].filter(Boolean).join('，').slice(-5000) :s.buffer||'正在听…';
      this.state(s,'transcribing','正在听你说',privateValue.test(caption)?'涉及私密信息，未提交。':caption);
      return;
    }
    if(e.type!=='final'||!e.id||s.seen.has(e.id)||!e.text.trim())return;
    s.seen.add(e.id);
    if(s.seen.size>4096){this.close('请重新开启通话');return}
    const part=e.text.trim();
    // A decoder can replay a final with a new id before the current buffer
    // settles. Only a new speech onset distinguishes deliberate repetition.
    if(part===s.lastFinal&&Date.now()-(s.lastAt||0)<2000&&!s.speechStarted)return;
    s.speechStarted=false;
    s.lastAt=Date.now();s.lastFinal=part;
    s.reviewRevision++;
    // A standalone final withdrawing this buffer is independent of the
    // earlier sentence's punctuation, including a spoken question mark.
    const combined=s.buffer&&!spokenWithdrawal(part,true)?s.buffer+'，'+part:part;
    const withdrawn=spokenWithdrawal(combined);
    if(s.mode!=='ending'&&this.host.takeOver&&(!withdrawn||(!s.buffer&&stopDesktopIntent(part)))){
      // A complete takeover outranks a pending correction or local draft.
      // Do not combine a quoted/conditional fragment with an isolated stop.
      const indirect=/[「“"？?]|如果|假如|例如|比如|他说|她说|不要停|别停/u;
      const tail=part.split(/[，,。!！…]/u).map(word=>word.trim()).filter(Boolean).at(-1);
      const stop=stopDesktopIntent(part)?part:tail&&!indirect.test(part)&&stopDesktopIntent(tail)?tail:undefined;
      if(stop&&(!s.buffer||!indirect.test(s.buffer))){
        clearTimeout(s.timer);
        s.buffer=s.awaiting=s.navigation=s.afterOpen=s.utteranceRef=undefined;
        if(s.manual){s.manual=undefined;this.emit(s,{type:'manual'})}
        s.device?.stopSpeaking();
        this.host.takeOver(s.ownerId,stop);
        this.endDesktop(s);
        if(this.current(s)&&!s.muted)this.state(s,'listening',idle,'请核对当前窗口的操作状态。');
        return;
      }
    }
    s.utteranceRef??=s.reference;
    s.buffer=combined;
    clearTimeout(s.timer);
    if(s.buffer.length>5000){this.close('这句话过长，请分段说');return}
    const allowSensitive=this.host.allowSensitive?.(s.ownerId)===true;
    const parsed=spokenTurn(s.buffer,allowSensitive);
    if(s.mode==='ending')return;
    if(privateValue.test(sceneActionText(s.buffer,allowSensitive))){
      s.utteranceRef=undefined;s.buffer=undefined;
      this.state(s,'listening',idle,'涉及私密信息，未提交。请本人在原应用处理。');
      if(parsed.finish)this.close();
      return;
    }
    if(parsed.finish||(parsed.local&&!parsed.pendingCorrection)||parsed.navigate||parsed.sensitive||s.manual){
      this.commit(s,false);
      return;
    }
    this.state(s,'transcribing',parsed.pendingCorrection?'等你改口':'等你说完',parsed.text);
    s.timer=setTimeout(()=>{if(this.current(s)&&!s.muted)this.commit(s,false)},this.settleMs);
    s.timer.unref();
  }
  private commit(s:Live,ending:boolean){
    const original=s.buffer,reference=s.utteranceRef||s.reference;
    s.buffer=undefined;s.utteranceRef=undefined;clearTimeout(s.timer);
    if(!original||!this.current(s))return;
    const allowSensitive=this.host.allowSensitive?.(s.ownerId)===true;
    if(privateValue.test(sceneActionText(original,allowSensitive))){
      if(!ending)this.state(s,'listening',idle,'涉及私密信息，请本人在原应用处理。');
      return;
    }
    const {text,finish,local,navigate,sensitive}=spokenTurn(original,allowSensitive);
    if(!ending && !finish && !s.manual && local!=='discard' && this.host.takeOver?.(s.ownerId,original)){
      s.device?.stopSpeaking();
      s.awaiting=s.navigation=s.afterOpen=undefined;
      this.state(s,'listening',idle,'请核对当前窗口的操作状态。');
      return;
    }
    if(finish){this.release(s);s.muted=true;this.endDesktop(s)}
    if(!ending&&!finish&&this.host.outgoing){
      const action=this.host.outgoing.intent(original);
      if(action==='cancel'||(action==='review'&&!s.manual)){
        s.awaiting=undefined;
        s.device?.stopSpeaking();
        if(action==='cancel'){
          s.manual=undefined;
          this.emit(s,{type:'manual'});
          try{
            this.host.outgoing.cancel(s.ownerId);
            this.state(s,'listening',idle,'已取消草稿核对，没有提交新的发送请求。');
          }catch{
            this.state(s,'listening',idle,'未能取消核对，请到主对话查看。');
          }
        }else{
          void this.preview(s,this.host.outgoing);
        }
        return;
      }
    }
    // A spoken edit while looking at a source is conditional on the same
    // receipt opening successfully. On ambiguity, interruption or switch
    // no part of the edit can silently go to another assignment.
    const compound=!ending&&!finish&&!local&&!sensitive&&!s.manual&&reference.taskId&&
      text.match(/^(?:请|先|帮我)*(?:切回|回到|打开)(?:刚才的|这份)?(?:简报|报告|交付物)[,。]\s*(.+)$/u);
    if(compound&&reference.taskId){
      const ticket=s.navigation=randomUUID();
      s.afterOpen={ticket,taskId:reference.taskId,text:compound[1]};
      this.state(s,'listening',idle,'正在打开对应交付…');
      this.emit(s,{type:'navigate',target:{kind:'report'},ticket});
      return;
    }
    if(!text||local||navigate||s.manual||sensitive){
      if(finish){this.close();return}
      if(ending)return;
      if(local==='mute'){void this.command({op:'mute',ownerId:s.ownerId,token:s.token});return}
      if(local==='discard'){
        s.device?.stopSpeaking();
        s.awaiting=s.navigation=s.afterOpen=undefined;
        if(s.manual)void this.command({op:'discard',ownerId:s.ownerId,token:s.token});
        else this.state(s,'listening',idle,'已取消这句话，未提交。');
        return;
      }
      if(local){s.device?.stopSpeaking();this.state(s,'listening','已停播','后台工作不受影响。');return}
      if(s.manual||sensitive){
        const repeated=!!s.manual;
        s.manual??=text;this.emit(s,{type:'manual',text:s.manual});
        if(repeated)this.state(s,'listening','等你核对','口头答复不会授权。请在屏幕确认或取消。');
        else this.reply(s,voiceReview(s.manual));
        return;
      }
      if(navigate){
        s.navigation=randomUUID();
        this.state(s,'listening',idle,text);
        this.emit(s,{type:'navigate',target:navigate,ticket:s.navigation});
      }
      return;
    }
    if(this.host.verify&&!this.host.verify(s.ownerId,reference)){this.close('引用已变化');return}
    const requestId='voice-'+randomUUID(), transportGeneration=s.generation;
    try{
      if(!ending&&!finish)s.desktopRequests.add(requestId);
      this.host.send({ownerId:s.ownerId,text:voicePrefix+text,reference,requestId,closing:finish||ending});
      // A trusted private stop can be raised synchronously by the controller
      // during admission. Never restore its cleared buffer, TTS or waiting state.
      if(this.live!==s||s.generation!==transportGeneration)return;
      s.latestRequest=requestId;
      this.emit(s,{type:'accepted',requestId});
      if(finish){this.close();return}
      if(ending)return;
      s.respondAfter=0;s.awaiting=requestId;s.reportRequests.add(requestId);
      this.state(s,'waiting','已提交，仍可插话',text);
      this.changed();
    }catch{
      if(this.live!==s||s.generation!==transportGeneration)return;
      if(ending||finish){this.close('最后一句未能确认，请核对主对话');return}
      this.state(s,'listening','请核对上一句','没有自动重发。请查看主对话和待处理事项。');
    }
  }
  private async preview(s:Live,outgoing:VoiceOutgoing){
    const revision=s.reviewRevision,generation=s.generation;
    const current=()=>this.current(s)&&generation===s.generation&&revision===s.reviewRevision&&!s.muted&&s.mode!=='ending';
    this.state(s,'waiting','正在核对草稿','不会自动发送。');
    try{
      const result=await outgoing.review(s.ownerId,current);
      if(current())this.reply(s,result);
    }catch{
      if(current())this.state(s,'listening',idle,'无法打开核对，请在主对话查看草稿。未发送。');
    }
  }
  private reply(s:Live,text:string){
    if(!this.current(s)||s.muted||!s.device||s.mode==='ending'||s.utteranceRef)return;
    s.heard=voiceBrief(text);
    this.state(s,'listening',idle,s.heard);
    try{s.device.speak(s.heard)}catch{this.state(s,'listening',idle,'暂时不能播报，请查看文字。')}
  }
  /** Only speak a new, matched reply or a final report from this call. */
  changed(id?:string) {
    const s=this.live;
    if(!s||(id&&s.ownerId!==id)||this.historyPoll)return;
    if(!this.current(s)){this.close();return}
    if(s.muted||s.mode==='ending'||(!s.awaiting&&!s.reportRequests.size))return;
    this.historyPoll=setTimeout(()=>{
      this.historyPoll=undefined;
      if(!this.current(s)||s.muted||s.mode==='ending')return;
      try{
        const messages=this.host.messages(s.ownerId);
        let last:string|undefined,brief:string|undefined;
        for(const m of messages){
          if(m.role==='user'){last=m.personalTurn?.requestId;continue}
          if(!actionableMessage(m)||s.history.has(m.id))continue;
          s.history.add(m.id);
          const report=m.personalDelivery;
          if(report&&s.reportRequests.delete(report.delegationId)){
            const v=report.verification;
            brief=v?[v.conclusion,...v.limitations.slice(0,1)].join(' '):
              report.items.length===1&&report.items[0].status!=='failed'&&!report.unstarted?.length?
              report.items[0].summary:m.text;
            if(s.awaiting===report.delegationId)s.awaiting=undefined;
          }else if(!report&&last&&last===s.awaiting){
            brief=m.text;s.awaiting=undefined;
          }
        }
        if(brief&&Date.now()>=s.respondAfter&&s.mode!=='speaking')this.reply(s,brief);
      }catch{this.close('主会话已变化')}
    },100);
    this.historyPoll.unref();
  }
}
