import { VoiceClock } from './VoiceClock';
import type { View } from '../shared';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { VoiceActionRequest,VoiceSignal,VoiceReference,VoiceControlsResult,VoiceInvitationTarget } from '../personal-voice-contract';
import type { DeliveryReaderHandle } from './DeliveryReader';
import type { ReaderEntry } from './delivery-reader';
import { VoicePrompt, returnToDraft } from './VoicePrompt';
import { VoiceApprovalCard, useCallApproval } from './VoiceApprovalCard';
import { VoiceCaption } from './VoiceCaption';
import './personal-voice.css';
import './voice-reading.css';

type UIState=Extract<VoiceSignal,{type:'state'}>;
type CallControl=Exclude<VoiceActionRequest['op'],'start'|'context'|'navigated'|'approval'|'observe'|'detach'>;
type Options={
  owner?:string;
  privateStep?:boolean;
  scope:()=>VoiceReference;
  scopeKey?:string;
  reader:RefObject<DeliveryReaderHandle|null>;
  toDraft:(text:string,dictationId?:string)=>boolean;
  settings:()=>void;
};
type Keys={ownerId:string;token:string;observer:string};
const mic='M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-4 0h8';
const paths={
  mic,muted:mic+'M2 2l20 20',hang:'M2 16v-2q0-5 10-5t10 5v2l-5 1-2-4q-3-1-6 0l-2 4z',
  wave:'M3 10v4M7.5 5v14M12 2v20M16.5 6v12M21 9v6',
  expand:'M14 4h6v6m-1-5L5 19m5 1H4v-6',compact:'M9 2v7H2M22 15h-7v7M9 9 3 3M15 15l6 6',
  x:'M5 5l14 14M5 19 19 5',pause:'M9 5v14M15 5v14',
};
function Glyph({icon}:{icon:keyof typeof paths}){
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[icon]}/></svg>
}
function message(error:unknown){
  return error instanceof Error ? error.message.split('Error: ').at(-1)?.slice(0,130) : '通话暂时不可用。';
}

export function usePersonalVoice(opts:Options) {
  const latest=useRef(opts);latest.current=opts;
  const current=useRef<Keys|undefined>(undefined);
  const observer=useRef<string|undefined>(undefined);
  const register=useRef<(()=>Promise<unknown>|undefined)|undefined>(undefined);
  const invitationCall=useRef(false);
  const joinedReference=useRef<VoiceReference|undefined>(undefined);
  const pendingNav=useRef('');
  const [lookup,checking]=useState<{ticket:string;title:string}>();
  const [reader,setReader]=useState<ReaderEntry>();
  const [state,set]=useState<UIState>();
  const {approval,setApproval,error:decisionError,approvalError}=useCallApproval();
  const [settled,setSettled]=useState<{ownerId:string;id:string}>();
  const [manual,setManual]=useState('');
  const [error,fail]=useState('');
  const [focus,setFocus]=useState(false);
  const [notice,setNotice]=useState(false);
  const [invitation,setInvitation]=useState<VoiceInvitationTarget>();
  // Omitting the displayed reference applies only to this call. The separate
  // file reply and the original message draft remain editable when it ends.
  const omitted=useRef<string | undefined>(undefined);
  const reference=()=>invitationCall.current||(omitted.current&&omitted.current===latest.current.scopeKey) ? {} : joinedReference.current ?? latest.current.scope();
  const level=useRef(0);
  const [startAt,setStartAt]=useState(0);
  const [retryDraft,setRetry]=useState<VoiceControlsResult>();
  const retry=retryDraft?.draft ?? '';
  const scope=(base=reference())=>{
    if(invitationCall.current||!reader || (base.fileRef && base.taskId===reader.taskId &&
        base.fileRef.path===reader.file?.path && base.fileRef.version===reader.file.version))return base;
    return {taskId:reader.taskId};
  };
  const getScope=useRef(scope);getScope.current=scope;
  const call=async(op:CallControl):Promise<VoiceControlsResult>=>{
    const keys=current.current;if(!keys)return {};fail('');
    try{
      return await window.friendPi.personalVoice({op,...keys});
    }catch(e){if(keys===current.current)fail(message(e)??'通话不可用。');return {}}
  };
  useLayoutEffect(()=>{
    const owner=opts.owner;
    setSettled(undefined);
    set(undefined);setApproval(undefined);setManual('');fail('');setFocus(false);setNotice(false);setInvitation(undefined);setReader(undefined);setRetry(undefined);omitted.current=undefined;
    if(!owner||!window.friendPi.voiceEvent)return;
    let nativeVisible:boolean|undefined;
    const observe=()=>{
      if(nativeVisible===false||document.hidden||observer.current)return;
      const ticket=observer.current=crypto.randomUUID();
      return window.friendPi.personalVoice({op:'observe',ownerId:owner,token:ticket}).catch(()=>{
        if(observer.current===ticket)observer.current=undefined;
      });
    };
    register.current=observe;
    const release=()=>{
      const ticket=observer.current;observer.current=undefined;
      current.current=undefined;
      invitationCall.current=false;joinedReference.current=undefined;
      pendingNav.current='';level.current=0;
      if(ticket)void window.friendPi.personalVoice({op:'detach',ownerId:owner,token:ticket}).catch(()=>{});
    };
    const event=async(e:VoiceSignal)=>{
      if(e.type==='joined'){
        if(!observer.current||e.observer!==observer.current||e.ownerId!==owner||owner!==latest.current.owner)return;
        const newCall=current.current?.token!==e.token;
        if(newCall||current.current?.observer!==e.observer)
          current.current={ownerId:owner,token:e.token,observer:e.observer};
        if(newCall){
          omitted.current=undefined;
          pendingNav.current='';level.current=0;
          setApproval(undefined);setManual('');setFocus(false);
        }
        joinedReference.current=e.reference;
        invitationCall.current=e.invitation;
        setNotice(false);setInvitation(undefined);fail('');
        setStartAt(e.startedAt);
        return;
      }
      const keys=current.current;
      if(!keys||e.token!==keys.token||e.ownerId!==owner||owner!==latest.current.owner)return;
      switch(e.type){
        case 'level': level.current=e.level;break;
        case 'state':
          set(e);
          if(e.mode==='transcribing')pendingNav.current='';
          if(e.mode==='muted'||e.mode==='offline'||e.mode==='reconnect'||e.mode==='ending'){pendingNav.current='';level.current=0;setApproval(undefined)}
          if(e.mode==='ended'||e.mode==='error'){current.current=undefined;invitationCall.current=false;joinedReference.current=undefined;pendingNav.current='';setApproval(undefined);setManual('');setFocus(false);level.current=0}
          break;
        case 'approval':
          if(e.settledId)setSettled({ownerId:e.ownerId,id:e.settledId});
          setApproval(e.approval);
          if(e.approval){setManual('');pendingNav.current=''}
          break;
        case 'manual':
          setManual(e.text ?? '');
          if (!e.text) { setRetry(undefined); pendingNav.current = ''; }
          setFocus(false);
          break;
        case 'accepted':break;
        case 'navigate':{
          pendingNav.current=e.ticket;
          const valid=()=>pendingNav.current===e.ticket&&keys===current.current&&latest.current.owner===owner;
          const target=e.target;
          let result:'opened'|'missing'|'invalid'|'ambiguous'|'cancelled'='opened';
          try{
            setFocus(target.kind==='focus');
            if(target.kind==='focus')latest.current.reader.current?.close();
            if(target.kind!=='focus'&&target.kind!=='compact'){
              const ref=reference();
              result=await latest.current.reader.current?.voiceNavigate(target,ref,valid,title=>{
                if(valid()) checking(title?{ticket:e.ticket,title}:undefined);
              })??'missing';
            }
          }catch{result='missing'}
          if(valid())await window.friendPi.personalVoice({...keys,op:'navigated',ticket:e.ticket,result});
        }
      }
    };
    const remove=window.friendPi.voiceEvent(e=>{void event(e).catch(()=>{if(current.current?.token===e.token)fail('当前资料已变化，请重新选择。')})});
    const offline=()=>{void call('offline')},online=()=>{void call('online')};
    const hide=()=>{release();set(undefined);setApproval(undefined);setFocus(false);setManual('');fail('')};
    const visibility=()=>{if(nativeVisible===false||document.hidden)hide();else observe()};
    const removeVisibility=window.friendPi.voiceWindowVisibility?.(visible=>{
      if(visible===nativeVisible)return;
      // An initial observe can race the first native show while the window
      // is still hidden. Never let that rejected ticket block registration.
      if(visible&&nativeVisible===undefined&&!current.current)observer.current=undefined;
      nativeVisible=visible;
      visibility();
    });
    observe();
    window.addEventListener('offline',offline);window.addEventListener('online',online);
    window.addEventListener('pagehide',hide);window.addEventListener('pageshow',observe);document.addEventListener('visibilitychange',visibility);
    return ()=>{
      register.current=undefined;removeVisibility?.();remove();release();window.removeEventListener('offline',offline);window.removeEventListener('online',online);
      window.removeEventListener('pagehide',hide);window.removeEventListener('pageshow',observe);document.removeEventListener('visibilitychange',visibility);
    };
  },[opts.owner]);
  const active=!!state&&state.ownerId===opts.owner&&state.mode!=='ended'&&state.mode!=='error';
  // Opening the requested reader changes the scope but must not invalidate
  // its own pending ticket. The reader cancels replaced or closed entries.
  useLayoutEffect(()=>{pendingNav.current='';omitted.current=undefined},[opts.scopeKey]);
  useLayoutEffect(()=>{
    const keys=current.current;
    if(!keys||document.hidden||!document.hasFocus()||invitationCall.current)return;
    try{
      const next=scope(latest.current.scope());
      if(!next.matterId&&!next.taskId&&!next.fileRef)return;
      let currentScope=true;
      void window.friendPi.personalVoice({...keys,op:'context',reference:next}).then(()=>{
        if(currentScope&&current.current===keys)joinedReference.current=next;
      }).catch(()=>{});
      return ()=>{currentScope=false};
    }catch{
      // The selected conversation changed while the reference was resolving.
    }
  },[opts.scopeKey,reader]);
  useEffect(()=>{
    if(!focus)return;
    const exit=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setFocus(false)}};
    window.addEventListener('keydown',exit,true);return ()=>window.removeEventListener('keydown',exit,true);
  },[focus]);
  useEffect(()=>{
    if(state?.mode!=='ended')return;
    const t=setTimeout(()=>set(undefined),6500);return ()=>clearTimeout(t);
  },[state]);
  async function begin(omitReference=false){
    const ownerId=opts.owner;
    if(!notice||current.current||!ownerId||latest.current.owner!==ownerId||opts.scopeKey!==latest.current.scopeKey)return;
    if(!navigator.onLine){setNotice(false);setInvitation(undefined);fail('网络未连接，请恢复后再开启。');return}
    // A restore while locked can legitimately fail observation. Only the
    // user's explicit start can initiate a fresh call after unlocking.
    const registration=observer.current?undefined:register.current?.();
    const ticket=observer.current;
    if(!ticket)return;
    omitted.current=omitReference ? opts.scopeKey : undefined;
    const token=crypto.randomUUID();
    const keys=current.current={ownerId,token,observer:ticket};
    invitationCall.current=!!invitation;
    fail('');setNotice(false);setInvitation(undefined);setApproval(undefined);setStartAt(Date.now());setFocus(false);
    set({...keys,type:'state',mode:'starting',label:'正在接通'});
    try{
      if(registration){
        await registration;
        if(current.current!==keys)return;
        if(observer.current!==ticket||latest.current.owner!==ownerId||latest.current.scopeKey!==opts.scopeKey)
          throw Error('通话暂不可用。');
      }
      await window.friendPi.personalVoice({...keys,op:'start',...(invitation?{invitation}:{reference:getScope.current()})});
    }catch(e){
      if(keys===current.current){current.current=undefined;invitationCall.current=false;set(undefined);fail(message(e)??'请重新开始。')}
    }
  }
  async function draft(){
    const owner=latest.current.owner;
    const result=retryDraft??await call('manual');
    if(result.draft&&owner===latest.current.owner){
      if(latest.current.toDraft(result.draft,result.dictationId)){setRetry(undefined);fail('')}
      else{setRetry(result);fail('原草稿和附件已保留，请先处理原稿。')}
    }
  }
  const opening=lookup && lookup.ticket===pendingNav.current ? {
    title:lookup.title,
    cancel:()=>{
      const keys=current.current;
      if (!keys || pendingNav.current!==lookup.ticket) return;
      pendingNav.current='';
      checking(undefined);
      void window.friendPi.personalVoice({...keys,op:'navigated',ticket:lookup.ticket,result:'cancelled'}).catch(()=>{});
    },
  } : undefined;
  return {state,active,manual,focus,error:decisionError||error,notice,invitation,retry,level,startAt,call,draft,privateStep:opts.privateStep,approval,...(settled&&{settled}),
    async decideApproval(approvalId:string, decision:'allow'|'deny'):Promise<VoiceControlsResult|void> {
      const keys=current.current;
      if (!keys || approval?.id !== approvalId || !document.hasFocus()) return {approvalBusy:true};
      approvalError();
      try { return await window.friendPi.personalVoice({...keys,op:'approval',approvalId,decision}); }
      catch (e) { if(keys===current.current)approvalError(message(e)??'请重试'); throw e; }
    },
    ...(opening && {opening}),
    revealChat() { latest.current.reader.current?.close(); setFocus(false); },
    setFocus: (value: boolean) => {
      if (value && reader) latest.current.reader.current?.close();
      setFocus(value);
    },
    start:()=>{if(!current.current&&!notice){setInvitation(undefined);setNotice(true)}},begin,
    startInvitation:(target:VoiceInvitationTarget)=>{
      if(current.current)return;
      latest.current.reader.current?.close();
      setInvitation(target);setNotice(true);
    },
    dismiss:()=>{fail('');setRetry(undefined);setNotice(false);setInvitation(undefined);if(!active)set(undefined)},
    reader,setReader,settings:opts.settings};
}
export type CallModel=ReturnType<typeof usePersonalVoice>;

function Meter({call,big}:{call:CallModel;big:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const speaking=call.state?.mode==='speaking';
  const waiting=!big&&!!call.approval&&call.state?.mode==='waiting';
  useEffect(()=>{
    const c=canvas.current;if(!c)return;
    const ctx=c.getContext('2d');if(!ctx)return;
    const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Match the active appearance without restarting speech. Keep the
    // original two-tone wave for the blue preset only.
    const colors=()=>{
      const root=document.documentElement;
      const style=root.dataset.appearanceStyle;
      const brand=getComputedStyle(root).getPropertyValue('--pi-brand').trim();
      const custom=style&&style!=='blue'&&brand&&CSS.supports('color',brand);
      const gradient=ctx.createLinearGradient(0,0,c.width,0);
      gradient.addColorStop(0,custom?brand:'#3876f8');
      gradient.addColorStop(1,custom?brand:'#0cb6dd');
      return gradient;
    };
    let color=colors();
    let painted=-1;
    const repaint=()=>{color=colors();painted=-1};
    window.addEventListener('friend:palette',repaint);
    let frame=0,prev=0,volume=0;
    function paint(t:number){
      if(!ctx||!c)return;
      frame=requestAnimationFrame(paint);
      if(t-prev<(reduce?180:36))return;
      prev=t;const w=c.width,h=c.height;
      const phase=reduce?0:t/180;
      const amp=speaking?.74+.2*Math.sin(phase):Math.min(1,.09+Math.sqrt(call.level.current)*1.2);
      volume+=.34*(amp-volume);
      // Keep the live meter responsive without continuously repainting
      // sub-pixel fluctuations while the user considers a decision.
      if(waiting&&volume<.14&&Math.abs(painted-volume)<.012) return;
      painted=volume;
      ctx.clearRect(0,0,w,h);ctx.strokeStyle=color;ctx.lineCap='round';
      for(let j=0;j<(big?13:16);j++){
        ctx.beginPath();
        if(big){
          for(let x=0;x<=w;x+=2){
            const ratio=x/w,env=Math.sin(ratio*Math.PI)**2;
            const y=h*.5+env*h*.4*volume*(.68*Math.sin(11*ratio+phase*.72+j*.17)+.36*Math.cos(28*ratio-phase*.6+j*.24));
            x?ctx.lineTo(x,y):ctx.moveTo(x,y);
          }
          ctx.globalAlpha=j===6?.98:.24;ctx.lineWidth=j===6?4:2;
        }else{
          const n=(.22+.68*Math.sin(j/16*Math.PI))*(.6+.4*Math.sin(phase*1.5+j*5.3)*Math.cos(phase*.63+j*4.3));
          const a=1+volume*h*.52*n;
          ctx.moveTo(5+j*10,h/2-a);ctx.lineTo(5+j*10,h/2+a);ctx.lineWidth=5.6;
        }
        ctx.stroke();
      }
    }
    frame=requestAnimationFrame(paint);return ()=>{cancelAnimationFrame(frame);window.removeEventListener('friend:palette',repaint)};
  },[big,speaking,waiting,call.level]);
  return <canvas className={big?'pv-large':'pv-wave'} width={big?1000:160} height={big?300:64} ref={canvas} aria-hidden/>;
}

export function VoiceButton({call,disabled}:{call:CallModel;disabled:boolean}){
  return !call.active&&!call.notice?<button className="pv-dial" type="button" aria-label="语音通话" disabled={disabled} onClick={call.start}><Glyph icon="wave"/><span>语音通话</span></button>:null;
}
type Prompt = {
  model?:string;
  draft:boolean;
  attachments:number;
  input:RefObject<HTMLTextAreaElement|null>;
  reference?:{ id:string; title:string; meta?:string; invalid?:boolean; file?:boolean };
  disabled:boolean;
};

function PersonalPrompt({call,prompt}:{call:CallModel;prompt?:Prompt}) {
  const [omit, withoutReference] = useState(false);
  const reference = call.invitation ? undefined : prompt?.reference;
  const title = call.invitation ? '口述补充' : '语音通话';
  return <VoicePrompt showCancelHint={false} className="pv-notice" label={title}
    disabled={prompt?.disabled || (!omit && reference?.invalid)}
    cancel={()=>{call.dismiss();returnToDraft(prompt?.input.current ?? null)}}
    start={()=>void call.begin(omit)} startLabel="开始通话">
    <header><Glyph icon="wave"/><strong>{title}</strong>{prompt?.model && <small>{prompt.model}</small>}</header>
    {reference && <div className="pv-preflight" data-file={reference.file || undefined} data-omitted={omit || undefined}>
      <b>{reference.title}</b>
      {!omit && reference.meta && <span>{reference.meta}</span>}
      <button type="button" onClick={()=>withoutReference(!omit)}>{omit?'恢复引用':'不带引用'}</button>
    </div>}
  </VoicePrompt>;
}

// Present the same host decision once. Neither the original session view nor
// approval authority changes. A different request, question or call stays put.
export function personalComposerView(view:View,call?:CallModel):View {
  if(view.session.kind!=='assistant'||!call)return view;
  const state=call.state;
  const live=call.active&&!call.notice&&!call.privateStep&&state&&state.ownerId===view.session.id&&
    ['waiting','listening','speaking','transcribing'].includes(state.mode)?call.approval?.pendingId:undefined;
  // The host can finish before a fresh conversation view arrives. A consumed
  // id is never a second opportunity to decide, even during that short gap.
  const done=call.settled?.ownerId===view.session.id?call.settled.id:undefined;
  if(!live&&!done)return view;
  const pending=view.pending.filter(request=>!(request.kind==='approval'&&request.critical&&
    (request.id===live||request.id===done)));
  return pending.length===view.pending.length?view:{...view,pending};
}

export function VoiceBar({call,floating=false,prompt}:{call:CallModel;floating?:boolean;prompt?:Prompt}){
  return <>
    {!floating && !call.focus && !call.reader && <div data-freefall-dock="" />}
    {call.notice && !floating ? <PersonalPrompt key={call.invitation?.id??prompt?.reference?.id} call={call} prompt={prompt}/> :
      <VoiceContent call={call} floating={floating}/>}
  </>;
}
function VoiceContent({call,floating}:{call:CallModel;floating:boolean}){
  const {state,manual,active,error}=call;
  if(!floating&&call.reader&&active)return null;
  const big=call.focus&&!floating;
  const muted=state?.mode==='muted'||state?.mode==='reconnect';
  const busy=state?.mode==='starting'||state?.mode==='ending'||state?.mode==='offline';
  const speaking=state?.mode==='speaking';
  if(!active&&!call.notice&&!error&&!state&&!call.retry)return null;
  if(!active&&floating&&state?.mode!=='ended')return null;
  if (call.privateStep && active) return <div className="pv-note" role="status">
    <Glyph icon="muted"/><span>通话已暂停</span>
    <button type="button" onClick={() => void call.call('close')}>结束通话</button>
  </div>;
  const close=<button type="button" aria-label="收起语音提示" className="pv-icon" onClick={call.dismiss}><Glyph icon="x"/></button>;
  if(!state||!active)return <div className="pv-note" role="status"><Glyph icon="muted"/><span>{error||state?.label} {state?.subtitle}</span>
    {state?.issue==='permission'&&<button type="button" onClick={()=>void window.friendPi.showMicrophonePrivacy()}>打开系统设置</button>}
    {state?.issue==='assets'&&<button type="button" onClick={call.settings}>打开设置</button>}{close}</div>;
  const controls = (
    <div className="pv-actions">
      {speaking&&<button type="button" className="pv-icon" aria-label="只停播" title="只停播" onClick={()=>void call.call('interrupt')}><Glyph icon="pause"/>{big&&"只停播"}</button>}
      {!busy&&(muted?<button type="button" className="pv-resume" onClick={()=>void call.call('resume')}>恢复通话</button>:
        <button type="button" className="pv-icon" aria-label="静音" title="静音" onClick={()=>void call.call('mute')}><Glyph icon="mic"/>{big&&"静音"}</button>)}
      <button type="button" className="pv-icon" aria-label={big?'收起专注':'专注模式'} title={big?'收起专注':'专注模式'} onClick={()=>call.setFocus(!big)}><Glyph icon={big?'compact':'expand'}/>{big&&'收起'}</button>
      <button type="button" aria-label="结束通话" title="结束通话" className="pv-icon pv-end" onClick={()=>void call.call('finish')}><Glyph icon="hang"/>{big&&"挂断"}</button>
    </div>
  );
  return <section className={'pv-bar'+(big?' pv-focus':'')+(floating?' pv-float':'')} data-voice={state.mode} data-call-error={!!error || undefined} aria-label="持续语音">
    {big && <div data-freefall-focus="" />}
    <div className="pv-row">
      {muted||busy?<Glyph icon="muted"/>:<Meter call={call} big={false}/>}
      {state.mode==='waiting' && !big && !floating && <span hidden className="pv-request-wave"><Glyph icon="wave"/></span>}
      <strong>{call.approval&&!busy&&!muted&&state.mode!=='transcribing'&&state.label!=='请再说一次'?'等你确认':state.mode==='waiting'&&state.label==='已提交'?'处理中':state.label}</strong><VoiceClock startedAt={call.startAt}/>
      {!big && controls}
    </div>
    {!big&&!floating&&<div data-freefall-status=""/>}
    {big&&!busy&&!muted&&<Meter call={call} big/>}
    {call.opening ? <div className="pv-lookup" role="status"><span>{call.opening.title}</span>
      <button type="button" onClick={call.opening.cancel}>取消打开</button></div> :
      (error || state.subtitle && (!call.approval || state.mode==='transcribing')) && <VoiceCaption speaking={speaking} transcribing={state.mode==='transcribing'}
      text={error||state.subtitle!}/>}
    {big && controls}
    {call.approval&&!busy&&!muted&&<VoiceApprovalCard key={call.approval.id} approval={call.approval} decide={call.decideApproval}/>}
    {!call.approval&&(manual||call.retry)&&<div className="pv-check"><p>{manual||call.retry}</p>
      <div><button type="button" onClick={()=>{call.dismiss();void call.call('discard')}}>取消操作</button>
      <button type="button" className="pv-primary" onClick={()=>void call.draft()}>转为文字草稿</button></div></div>}
  </section>;
}
