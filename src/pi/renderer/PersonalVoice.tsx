import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { VoiceActionRequest,VoiceSignal,VoiceReference,VoiceControlsResult } from '../personal-voice-contract';
import type { DeliveryReaderHandle } from './DeliveryReader';
import type { ReaderEntry } from './delivery-reader';
import './personal-voice.css';

type UIState=Extract<VoiceSignal,{type:'state'}>;
type Options={
  owner?:string;
  scope:()=>VoiceReference;
  scopeKey?:string;
  reader:RefObject<DeliveryReaderHandle|null>;
  toDraft:(text:string)=>boolean;
  settings:()=>void;
};
type Keys={ownerId:string;token:string};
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
function timeLabel(seconds:number){return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')}

export function usePersonalVoice(opts:Options) {
  const latest=useRef(opts);latest.current=opts;
  const current=useRef<Keys|undefined>(undefined);
  const pendingNav=useRef('');
  const [reader,setReader]=useState<ReaderEntry>();
  const [state,set]=useState<UIState>();
  const [manual,setManual]=useState('');
  const [error,fail]=useState('');
  const [focus,setFocus]=useState(false);
  const [notice,setNotice]=useState(false);
  const [ack,acknowledge]=useState(false);
  const level=useRef(0);
  const [startAt,setStartAt]=useState(0);
  const [seconds,elapsed]=useState(0);
  const [retry,retryText]=useState('');
  const scope=()=>{
    const base=latest.current.scope();
    if(!reader)return base;
    return {taskId:reader.taskId};
  };
  const getScope=useRef(scope);getScope.current=scope;
  const call=async(op:VoiceActionRequest['op']):Promise<VoiceControlsResult>=>{
    const keys=current.current;if(!keys)return {};fail('');
    try{
      return await window.friendPi.personalVoice({op,...keys} as VoiceActionRequest);
    }catch(e){if(keys===current.current)fail(message(e)??'通话不可用。');return {}}
  };
  useLayoutEffect(()=>{
    const owner=opts.owner;
    set(undefined);setManual('');fail('');setFocus(false);setNotice(false);setReader(undefined);retryText('');acknowledge(false);
    if(!owner||!window.friendPi.voiceEvent)return;
    const release=()=>{
      const keys=current.current;current.current=undefined;
      pendingNav.current='';
      if(keys)void window.friendPi.personalVoice({...keys,op:'close'}).catch(()=>{});
    };
    const event=async(e:VoiceSignal)=>{
      const keys=current.current;
      if(!keys||e.token!==keys.token||e.ownerId!==owner||owner!==latest.current.owner)return;
      switch(e.type){
        case 'level': level.current=e.level;break;
        case 'state':
          set(e);
          if(e.mode==='transcribing')pendingNav.current='';
          if(e.mode==='muted'||e.mode==='offline'||e.mode==='ending'){pendingNav.current='';level.current=0}
          if(e.mode==='ended'||e.mode==='error'){current.current=undefined;pendingNav.current='';setManual('');setFocus(false);level.current=0}
          break;
        case 'manual':
          setManual(e.text ?? '');
          if (!e.text) { retryText(''); pendingNav.current = ''; }
          setFocus(false);
          break;
        case 'accepted':break;
        case 'navigate':{
          pendingNav.current=e.ticket;
          const valid=()=>pendingNav.current===e.ticket&&keys===current.current&&latest.current.owner===owner;
          const target=e.target;
          let result:'opened'|'missing'|'invalid'|'ambiguous'='opened';
          try{
            setFocus(target.kind==='focus');
            if(target.kind==='focus')latest.current.reader.current?.close();
            if(target.kind!=='focus'&&target.kind!=='compact'){
              const ref=latest.current.scope();
              result=await latest.current.reader.current?.voiceNavigate(target,ref,valid)??'missing';
            }
          }catch{result='missing'}
          if(valid())await window.friendPi.personalVoice({...keys,op:'navigated',ticket:e.ticket,result});
        }
      }
    };
    const remove=window.friendPi.voiceEvent(e=>{void event(e).catch(()=>{if(current.current?.token===e.token)fail('当前资料已变化，请重新选择。')})});
    const offline=()=>{void call('offline')},online=()=>{void call('online')};
    const visibility=()=>{if(document.hidden&&current.current){release();set(undefined);setFocus(false);setManual('')}};
    window.addEventListener('offline',offline);window.addEventListener('online',online);
    window.addEventListener('pagehide',release);document.addEventListener('visibilitychange',visibility);
    return ()=>{
      remove();release();window.removeEventListener('offline',offline);window.removeEventListener('online',online);
      window.removeEventListener('pagehide',release);document.removeEventListener('visibilitychange',visibility);
    };
  },[opts.owner]);
  const active=!!state&&state.ownerId===opts.owner&&state.mode!=='ended'&&state.mode!=='error';
  // Opening the requested reader changes the scope but must not invalidate
  // its own pending ticket. The reader cancels replaced or closed entries.
  useLayoutEffect(()=>{pendingNav.current=''},[opts.scopeKey]);
  useLayoutEffect(()=>{
    const keys=current.current;
    if(!keys)return;
    try{void window.friendPi.personalVoice({...keys,op:'context',reference:getScope.current()}).catch(()=>{if(current.current===keys)void call('close')})}
    catch{void call('close')}
  },[opts.scopeKey,reader]);
  useEffect(()=>{
    if(!active||!startAt)return;
    const timer=setInterval(()=>elapsed(Math.floor((Date.now()-startAt)/1000)),1000);
    return ()=>clearInterval(timer);
  },[active,startAt]);
  useEffect(()=>{
    if(!focus)return;
    const exit=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setFocus(false)}};
    window.addEventListener('keydown',exit,true);return ()=>window.removeEventListener('keydown',exit,true);
  },[focus]);
  useEffect(()=>{
    if(state?.mode!=='ended')return;
    const t=setTimeout(()=>set(undefined),6500);return ()=>clearTimeout(t);
  },[state]);
  async function begin(){
    const ownerId=opts.owner;
    if(current.current||!ownerId||latest.current.owner!==ownerId)return;
    if(!navigator.onLine){fail('网络未连接，请恢复后再开启。');return}
    const token=crypto.randomUUID();
    const keys=current.current={ownerId,token};
    fail('');setNotice(false);setStartAt(Date.now());elapsed(0);setFocus(false);
    set({...keys,type:'state',mode:'starting',label:'正在准备通话'});
    try{
      await window.friendPi.personalVoice({...keys,op:'start',reference:getScope.current()});
      if(current.current===keys)acknowledge(true);
    }catch(e){
      if(keys===current.current){current.current=undefined;set(undefined);fail(message(e)??'请重新开始。')}
    }
  }
  async function draft(){
    const owner=latest.current.owner;
    const result=retry|| (await call('manual')).draft;
    if(result&&owner===latest.current.owner){
      if(latest.current.toDraft(result)){retryText('');fail('')}
      else{retryText(result);fail('原草稿和附件已保留，请先处理原稿。')}
    }
  }
  return {state,active,manual,focus,error,notice,retry,level,seconds,call,draft,
    revealChat() { latest.current.reader.current?.close(); setFocus(false); },
    setFocus: (value: boolean) => {
      if (value && reader) latest.current.reader.current?.close();
      setFocus(value);
    },
    start:()=>ack?void begin():setNotice(true),begin,
    dismiss:()=>{fail('');retryText('');setNotice(false);if(!active)set(undefined)},
    reader,setReader,settings:opts.settings};
}
export type CallModel=ReturnType<typeof usePersonalVoice>;

function Meter({call,big}:{call:CallModel;big:boolean}){
  const canvas=useRef<HTMLCanvasElement>(null);
  const speaking=call.state?.mode==='speaking';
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
    const repaint=()=>{color=colors()};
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
  },[big,speaking,call.level]);
  return <canvas className={big?'pv-large':'pv-wave'} width={big?1000:160} height={big?300:64} ref={canvas} aria-hidden/>;
}

export function VoiceButton({call,disabled}:{call:CallModel;disabled:boolean}){
  return !call.active?<button className="pv-dial" type="button" aria-label="语音通话" title="持续交流，听写草稿不会随通话发送" disabled={disabled} onClick={call.start}><Glyph icon="wave"/><span>语音通话</span></button>:null;
}
export function VoiceBar({call,floating=false}:{call:CallModel;floating?:boolean}){
  return <>
    {!floating && !call.focus && !call.reader && <div data-freefall-dock="" />}
    <VoiceContent call={call} floating={floating}/>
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
  const close=<button type="button" aria-label="收起语音提示" className="pv-icon" onClick={call.dismiss}><Glyph icon="x"/></button>;
  if(call.notice)return <section className="pv-notice"><strong>开始持续语音通话？</strong>
    <p>本机识别，完整文字会发给当前模型。回复会读出，请留意周围的人。挂断或锁屏即停止收音，原工作继续。</p>
    <div><button onClick={call.dismiss}>暂不开启</button><button className="pv-primary" onClick={()=>void call.begin()}>开始通话</button></div></section>;
  if(!state||!active)return <div className="pv-note" role="status"><Glyph icon="muted"/><span>{error||state?.label} {state?.subtitle}</span>
    {state?.issue==='permission'&&<button type="button" onClick={()=>void window.friendPi.showMicrophonePrivacy()}>打开系统设置</button>}
    {state?.issue==='assets'&&<button type="button" onClick={call.settings}>打开设置</button>}{close}</div>;
  const controls = (
    <div className="pv-actions">
      {speaking&&<button type="button" className="pv-icon" aria-label="只停播" title="只停播，不停止工作" onClick={()=>void call.call('interrupt')}><Glyph icon="pause"/></button>}
      {!busy&&(muted?<button type="button" className="pv-resume" onClick={()=>void call.call('resume')}>恢复通话</button>:
        <button type="button" className="pv-icon" aria-label="静音" title="静音并停止收音" onClick={()=>void call.call('mute')}><Glyph icon="mic"/></button>)}
      <button type="button" className="pv-icon" aria-label={big?'收起专注':'专注模式'} title={big?'收起专注':'专注模式'} onClick={()=>call.setFocus(!big)}><Glyph icon={big?'compact':'expand'}/></button>
      <button type="button" aria-label="结束通话" title="结束通话，后台工作继续" className="pv-icon pv-end" onClick={()=>void call.call('finish')}><Glyph icon="hang"/></button>
    </div>
  );
  return <section className={'pv-bar'+(big?' pv-focus':'')+(floating?' pv-float':'')} data-voice={state.mode} aria-label="持续语音">
    {big && <div data-freefall-focus="" />}
    <div className="pv-row">
      {muted||busy?<Glyph icon="muted"/>:<Meter call={call} big={false}/>}
      <strong>{state.label}</strong><time>{timeLabel(call.seconds)}</time>
      {!big&&!floating&&state.mode==='transcribing'&&<small className="pv-wait">还没提交</small>}
      {!big && controls}
    </div>
    {big&&!busy&&!muted&&<Meter call={call} big/>}
    <div className="pv-caption" role="status">{error||state.subtitle||(speaking?'正在朗读…':muted?'麦克风已关。':'随时开口，或继续打字。')}</div>
    {big&&!muted&&!busy&&<small className="pv-interrupt-hint">随时可以插话</small>}
    {big && controls}
    {(manual||call.retry)&&<div className="pv-check"><b>请在屏幕上核对 · 尚未执行</b><p>{manual||call.retry}</p>
      <small>转成草稿后，请核对对象与范围，再决定是否发送。口头同意不会提交。</small>
      <div><button type="button" onClick={()=>{call.dismiss();void call.call('discard')}}>取消操作</button>
      <button type="button" className="pv-primary" onClick={()=>void call.draft()}>转为文字草稿</button></div></div>}
  </section>;
}
