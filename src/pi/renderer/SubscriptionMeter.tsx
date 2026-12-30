import { useEffect, useId, useRef, useState } from 'react';
import { freshBalance, type Balance, type Allowance } from '../subscription';
import type { Settings } from '../shared';
import './subscription-meter.css';

const palette = ['#da333c','#e4414b','#cf476d','#9161ce','#556ee4','#297fef','#139fc0','#0da99c','#13a975','#16a461','#18a858'];
function level(a?: Allowance) { return a?.remaining === 'unlimited' ? 100 : a?.remaining; }
export function meterColor(value?: number) {
  if (value === undefined) return 'var(--pi-muted)';
  const n = Math.max(0, Math.min(100,value)) / 10;
  const index = Math.min(9,Math.floor(n));
  return `color-mix(in oklab, ${palette[index]}, ${palette[index+1]} ${(n-index)*100}%)`;
}
function label(a?: Allowance) {
  if (!a) return '未知';
  if (a.remaining === 'unlimited') return '不限额';
  const n=a.remaining;
  return '剩余 ' + (n>0 && n<0.1 ? '<0.1' : n<100 && n>99.9 ? '>99.9' : Number(n.toFixed(1))) + '%';
}
function reset(a: Allowance|undefined, now:number) {
  if (!a?.resetAt || a.resetAt<=now) return null;
  const m=Math.ceil((a.resetAt-now)/60000);
  const days=Math.floor(m/1440), hours=Math.floor(m%1440/60);
  return <small>{days?days+'天':''}{hours?hours+'小时':''}{!days&&m%60?m%60+'分':''}后重置</small>;
}
// Geometry from build/icon.svg, with the fill clipped to the glass rather than the foam/handle.
export function BeerGauge({balance}:{balance?:Balance}) {
  const clip=useId();
  const five=level(balance?.five),week=level(balance?.week);
  const outline=week===undefined?'currentColor':`color-mix(in oklab, currentColor ${Math.min(72,week*3)}%, ${meterColor(week)})`;
  return <svg width="37" height="37" viewBox="0 0 1440 1440" aria-hidden="true" fill="none">
    <circle cx="720" cy="720" r="645" stroke="var(--pi-muted)" strokeOpacity={five===0?'.46':'.22'} style={{stroke:five===0?meterColor(0):undefined}} strokeWidth="115"/>
    <circle className="fm-arc" cx="720" cy="720" r="645" pathLength="100" transform="rotate(-90 720 720)"
      strokeWidth="111" strokeLinecap={five?'round':'butt'} stroke={meterColor(five)} strokeDasharray={five===undefined?'3 7':`${five} 100`} />
    <g transform="translate(1197 197) scale(-1 1) rotate(-13 497 530)" strokeLinejoin="round">
      <defs><clipPath id={clip}><path d="M182 262H672L668 788Q668 855 601 855H253Q186 855 186 788Z"/></clipPath></defs>
      <path fill={outline} d="M612 351H745Q857 351 857 463V611Q857 726 743 726H612V659H737Q790 659 790 606V469Q790 416 739 416H612Z"/>
      <g clipPath={`url(#${clip})`}>
        <rect width="700" height="900" fill="var(--pi-paper)"/>
        <rect className="fm-liquid" x="140" width="580" height="610" y={week?826-week*5.64:855} fill={meterColor(week)} />
        <path d="M300 412V737M510 438V737" stroke="var(--pi-paper)" strokeOpacity=".7" strokeWidth="44" strokeLinecap="round"/>
      </g>
      <path d="M182 262H672L668 788Q668 855 601 855H253Q186 855 186 788Z" stroke={outline} strokeWidth="53"/>
      <path d="M204 335C139 326 141 252 211 252 Q231 252 247 257C258 201 326 183 379 213C427 152 529 164 557 218C645 186 719 264 650 302Q615 321 546 307C475 293 427 297 407 347L396 384C384 428 335 424 332 385L330 350Q327 312 278 330Z" stroke={outline} strokeWidth="53" fill="var(--pi-paper)"/>
      <path fill={outline} d="M214 212C184 209 163 204 160 186C155 164 177 155 193 166Q211 178 221 199Q227 214 214 212ZM251 167C236 150 230 126 242 112C255 99 273 107 276 125Q278 144 266 166Q259 177 251 167Z"/>
      {week===undefined&&<text x="-430" y="736" transform="scale(-1 1)" textAnchor="middle" fontSize="396" fill="currentColor">?</text>}
    </g>
  </svg>;
}
export function SubscriptionMeter({settings,profile,mode,busy}:{settings?:Settings;profile?:string;mode:'work'|'personal';busy:boolean}) {
  const accounts=settings?.modelAccounts;
  const id=profile??accounts?.defaults[mode]??(mode==='work'?settings?.profiles.find(p=>p.active)?.id:undefined);
  const account=accounts?.services.find(a=>a.profiles.some(p=>p.id===id));
  if (!account || account.method==='key' || accounts?.locked || accounts?.loading || !['active','limited','offline'].includes(account.state))return null;
  return <AccountMeter key={account.accountId} id={account.accountId} name={account.method==='mmx'?'MiniMax':'ChatGPT'} busy={busy}/>;
}
function AccountMeter({id,name,busy}:{id:string;name:string;busy:boolean}) {
  const [value,setValue]=useState<Balance>();
  const [now,tick]=useState(Date.now);
  const [pinned,pin]=useState(false);
  const [hover,show]=useState(false);
  const ref=useRef<HTMLDivElement>(null);
  const refresh=useRef(()=>{});
  const open=hover||pinned;
  useEffect(()=>{
    let live=true,pending=false;
    async function load(){
      if(pending||document.hidden)return;
      pending=true;
      try {
        const result=await window.friendPi.act({type:'account',op:'balance',accountId:id});
        if(live){setValue(result.balance);tick(Date.now());}
      } catch {if(live)setValue(undefined);} finally {pending=false;}
    }
    refresh.current=load;
    const poll=window.setInterval(load,60_000);
    window.addEventListener('focus',load);
    return ()=>{live=false;window.clearInterval(poll);window.removeEventListener('focus',load);};
  },[id]);
  useEffect(()=>{refresh.current();},[id,busy,open]);
  useEffect(()=>{
    const timer=window.setInterval(()=>tick(Date.now()),open?1000:10000);
    return ()=>window.clearInterval(timer);
  },[open]);
  useEffect(()=>{
    if(!open)return;
    function close(){pin(false);show(false);}
    function outside(e:PointerEvent){if(!ref.current?.contains(e.target as Node))close();}
    function escape(e:KeyboardEvent){if(e.key==='Escape')close();}
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
    return ()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);};
  },[open]);
  const data=freshBalance(value,now);
  return <div ref={ref} className="fm-meter" onMouseEnter={()=>show(true)} onMouseLeave={()=>show(false)}>
    <button type="button" className="fm-trigger" aria-expanded={open} aria-label={`${name} 订阅余额，5 小时额度${label(data?.five)}，周额度${label(data?.week)}`}
      onFocus={e=>{if(e.target.matches(':focus-visible'))show(true);}} onBlur={()=>{show(false);pin(false);}}
      onClick={()=>{if(pinned)show(false);pin(!pinned);}}><BeerGauge balance={data}/></button>
    {open&&<div className="fm-pop" role="status"><strong>{name}</strong>
      {(['five','week'] as const).map(k=><div key={k}><span>{k==='five'?'5 小时额度':'周额度'}</span><b>{label(data?.[k])}</b>{reset(data?.[k],now)}</div>)}
    </div>}
  </div>;
}
