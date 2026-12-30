import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { AccountInfo, AccountMode, AccountModel, AccountReply, ModelAccountAction, ModelRoute } from '../account-contract';
import type { CatalogItem } from '../model-catalog';
import { services, serviceCompany, companyKey } from '../model-services';
import { validReasoningEffort } from '../session-thinking';
import type { Settings } from '../shared';
import { FriendMark } from './FriendMark';
import { AccountKeyForm } from './AccountKeyForm';
import { AccountModelEditor } from './AccountModelEditor';
import { ServiceMark } from './ServiceMark';
import { safeConnectionError } from './model-errors';
import {MmxSteps} from './MmxSteps';
import {mmxInitialModel,mmxSource,mmxSuggested,mmxNotice,mmxPurpose,type MmxStatus} from '../mmx-contract';
import './account-services.css';

type Page='mmx'|'mmx-check'|'mmx-login'|'start'|'settings'|'method'|'plan'|'login'|'key'|'models'|'editor'|'assign'|'account'|'legacy';
type Confirmation='capability'|'denied'|'commitSwap'|'swap'|'disconnect'|'stop'|'revoke'|'test';
type Row=AccountModel & {enabled:boolean;verified?:boolean};
type Props={settings:Settings;done?:()=>Promise<void>;accountDone?:(id:string)=>Promise<void>;saving?:(active:boolean)=>void;
  permissions?:(id?:string)=>void;headerSlot?:HTMLElement|null;advanced?:(query:string, accountMatches:boolean)=>ReactNode};
const custom:ModelRoute={provider:'custom',region:'自定义',label:'',api:'openai-completions',baseUrl:''};
const modes=['personal','work'] as const;
const modeLabel={personal:'Personal',work:'Work'};
const states={active:'已连接',locked:'未解锁',off:'已断开',expired:'登录已过期',revoked:'已撤销',offline:'连接中断',limited:'额度暂不可用'};
const defaultLimits={contextWindow:1_048_576,maxOutputTokens:32_768};
export function arkFlashModel(id:string,route:ModelRoute) {
  return serviceCompany(undefined,route.baseUrl)==='ark' && /^deepseek[-_. ]?(?:v\d+(?:\.\d+)?[-_. ]?)?flash(?:-\d+)?$/i.test(id);
}
export function imported(item:CatalogItem,route:ModelRoute):Row{
  const {id,reasoningEffortLevels,...spec}=item;
  const levels=reasoningEffortLevels?.filter(r=>validReasoningEffort(route.api,r));
  return {...spec,...(arkFlashModel(id,route)?defaultLimits:{}),model:id,source:'catalog',enabled:false,...(levels?.length?{
    thinkingMode:'reasoning-effort' as const,reasoningEffortLevels:levels,
    reasoningEffort:levels.includes('medium')?'medium':levels[0],
  }:{})};
}
function merge(account:AccountInfo,catalog:CatalogItem[],prior:Row[]):Row[]{
  const saved=new Map(prior.map(p=>[p.model,p]));
  const found=catalog.map(item=>{
    const old=saved.get(item.id);saved.delete(item.id);
    if(!old)return imported(item,account);
    return {...old,denied:item.denied,enabled:old.enabled&&!item.denied};
  });
  for(const old of saved.values()){
    found.push(account.method==='chatgpt'?{...old,denied:true,enabled:false}:old);
  }
  return found;
}
function Tile({id,title,help,action,extra}:{id:string;title:string;help:string;action:()=>void;extra?:ReactNode}){
  return <button className="ma-tile" onClick={action}><ServiceMark id={id}/>
    <span className="ma-grow"><strong>{title}</strong>{help&&<small>{help}</small>}</span>{extra}<span aria-hidden="true">›</span></button>;
}
export function AccountServices({settings,done,accountDone,saving,permissions,advanced,headerSlot}:Props){
  const [serviceQuery, setServiceQuery] = useState('');
  const snapshot=settings.modelAccounts!;
  const initial=!!done;
  const [page,go]=useState<Page>(initial?'start':'settings');
  const [route,setRoute]=useState<ModelRoute>(custom);
  const [owner,select]=useState<string>();
  const account=snapshot.services.find(i=>i.accountId===owner);
  const [pending,stage]=useState<AccountInfo>();
  const [rows,setRows]=useState<Row[]>([]);
  const [filter,search]=useState('');
  const [roles,setRoles]=useState({personal:'',work:''});
  const [editing,edit]=useState<{index:number;value:AccountModel}>();
  const [confirm,ask]=useState<Confirmation>();
  const [testIndex,target]=useState(-1);
  const [message,notice]=useState('');
  const [mmxPlan,setMmxPlan]=useState(true);
  const [mmxState,setMmxState]=useState<MmxStatus>();
  const [challenge,setChallenge]=useState<string>();
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState<AccountReply['state']>();
  const [reauth,renew]=useState(false);
  const [saved,setSaved]=useState<string>();
  const [waiting,setWaiting]=useState(false);
  const modal=useRef<HTMLDialogElement>(null);
  const focus=useRef<HTMLElement|null>(null);
  const triggers=useRef(new Map<Page,{control?:string;tag:string;label:string;scroll:number}>());
  const returning=useRef<Page|undefined>(undefined);
  const previousPage=useRef(page);
  function rememberFocus(control:HTMLElement){
    triggers.current.set(page,{
      control:control.dataset.maTrigger,tag:control.tagName,
      label:control.ariaLabel||control.innerText,scroll:body.current?.scrollTop||0,
    });
  }
  function restoreFocus(target:Page){ returning.current=target; }
  useLayoutEffect(()=>{
    const panel=body.current;
    if(!panel)return;
    const changed=previousPage.current!==page;
    previousPage.current=page;
    const section=panel.closest('section')??panel;
    const before=returning.current===page?triggers.current.get(page):undefined;
    returning.current=undefined;
    panel.scrollTop=before?.scroll??0;
    if(page==='editor'){
      panel.querySelector<HTMLInputElement>('.account-editor input:not([readonly]):enabled')?.focus();
    }else if(before){
      const controls=Array.from(section.querySelectorAll<HTMLElement>('.ma-body button:enabled,.ma-body input:enabled,.ma-body select:enabled,.ma-footer button:enabled'));
      const original=controls.find(el=>before.control
        ? el.dataset.maTrigger===before.control
        : el.tagName===before.tag && (el.ariaLabel||el.innerText)===before.label);
      (original??controls[0]??section.querySelector<HTMLElement>('.ma-back'))?.focus();
    }else if(changed){
      // When navigation removes its trigger, keep Escape within the account flow.
      // Never focus a submit or authorization action automatically.
      const tile=panel.querySelector<HTMLButtonElement>('button.ma-tile:enabled');
      const back=section.querySelector<HTMLButtonElement>('.ma-back:enabled');
      (tile??back??section.querySelector<HTMLElement>('h1'))?.focus({preventScroll:true});
    }
  },[page]);
  useLayoutEffect(()=>{
    const dialog=modal.current;
    if(!dialog||!confirm){
      const prior=focus.current;
      if(prior?.isConnected)prior.focus();
      focus.current=null;
      return;
    }
    dialog.showModal();
    dialog.querySelector('button')?.focus();
    return ()=>dialog.close();
  },[confirm]);
  const active=useRef(''),lock=useRef(false),body=useRef<HTMLDivElement>(null);
  const mmx=pending?.method==='mmx';
  const limited=(row:Row)=>pending?.plan?.exhausted?.[row.model];
  const chosen=rows.filter(p=>p.enabled&&!p.denied&&(!limited(p)||
    (account?.accountId===pending?.accountId&&account?.profiles.some(saved=>saved.model===p.model))));
  const boundExpired=!!pending && pending.accountId===account?.accountId &&
    (account.state==='expired'||problem==='expired');
  const needle=filter.trim().toLowerCase();
  const matches=(p:Row)=>(p.model+' '+(p.name||'')).toLowerCase().includes(needle);
  const eligible=rows.filter(p=>!p.denied&&!limited(p)&&matches(p));
  const allSelected=eligible.length>0&&eligible.every(p=>p.enabled);
  function toggleAll(){
    setRows(list=>list.map(p=>!p.denied&&!limited(p)&&matches(p)?{...p,enabled:!allSelected}:p));
  }
  const linked=settings.profiles.find(p=>p.id==='environment' && p.providerName==='Ark' && p.modelLabel);
  const legacy=settings.profiles.filter(p=>!p.accountId && p!==linked);
  const archived=snapshot.archived??[];
  const operator=serviceCompany(route.provider,route.baseUrl)||'custom';
  useEffect(()=>()=>{if(active.current)void window.friendPi.act({type:'account',op:'cancel',attempt:active.current}).catch(()=>{});},[]);
  useEffect(()=>{
    if(page!=='mmx-login')return;
    const attempt=active.current;
    let valid=true;
    const poll=setInterval(()=>{
      void window.friendPi.act({type:'account',op:'mmx-progress',attempt}).then(r=>{
        if(valid&&active.current===attempt)setChallenge(r.challenge);
      }).catch(()=>{});
    },350);
    return ()=>{valid=false;clearInterval(poll);};
  },[page]);
  function stopDraft(){
    setChallenge(undefined);setMmxState(undefined);
    const id=active.current;
    active.current='';lock.current=false;setBusy(false);stage(undefined);setRows([]);search('');notice('');setProblem(undefined);ask(undefined);
    if(id)void window.friendPi.act({type:'account',op:'cancel',attempt:id}).catch(()=>{});
  }
  function back(){
    if(saved)return;
    if(confirm){ask(undefined);return;}
    if(page==='mmx-login'||page==='mmx-check'||(page==='key'&&route.provider.startsWith('minimax'))){
      restoreFocus('mmx');stopDraft();go('mmx');return;
    }
    const priorPage=page==='editor'||page==='assign'?'models':page==='plan'||(page==='key'&&route.provider==='openai')?'method':
      page==='account'||page==='legacy'||page==='start'?'settings':page==='login'?'plan':account?'account':'start';
    restoreFocus(priorPage);
    notice('');setProblem(undefined);
    if(page==='editor'||page==='assign'){go('models');return;}
    if(page==='plan'){go('method');return;}
    if(page==='account'||page==='legacy'||page==='start'){go('settings');return;}
    stopDraft();
    if(page==='login'){notice('已取消授权');go('plan');return;}
    if(page==='key'&&route.provider==='openai'){go('method');return;}
    go(account?'account':'start');
  }
  async function run(action:ModelAccountAction,success:(r:AccountReply)=>void|Promise<void>){
    if(lock.current)return;
    const token=active.current;
    lock.current=true;setBusy(true);setWaiting(false);notice('');setProblem(undefined);
    try {
      const response=await window.friendPi.act(action);
      if(active.current!==token)return;
      if(response.state==='busy'){notice(response.message||'任务进行中');setProblem('busy');return;}
      await success(response);
    }catch(error){
      if(active.current===token){notice(safeConnectionError(error,action));if(page==='plan'||action.op==='begin')setProblem('cancelled');}
    }finally{
      if(active.current===token){lock.current=false;setBusy(false);}
    }
  }
  function connect(next:ModelRoute,replacing?:AccountInfo,verify=false){
    stopDraft();select(replacing?.accountId);renew(verify);setRoute(next);
    if(next.provider==='minimax-cn'||next.provider==='minimax'){
      setMmxPlan(!replacing||replacing.method==='mmx');go('mmx');return;
    }
    go(verify&&replacing?.method==='chatgpt'?'plan':next.provider==='openai'?'method':'key');
  }
  function checkTool(){
    if(lock.current)return;
    go('mmx-check');setMmxState(undefined);
    void run({type:'account',op:'mmx-check'},r=>setMmxState(r.mmx??'offline'));
  }
  function signInMmx(){
    if(lock.current||mmxState!=='ready')return;
    stopDraft();
    const attempt=active.current=crypto.randomUUID();
    go('mmx-login');
    void run({type:'account',op:'begin',method:'mmx',attempt,route,replace:owner},r=>{
      setChallenge(undefined);
      if(!r.account?.plan){setMmxState(r.mmx??'unknown');go('mmx-check');return;}
      const a=r.account;
      stage(a);
      setRows(merge(a,a.catalog??[],[]).map(m=>({...m,enabled:
        mmxSuggested(a.plan,m.model)})));
      go('models');
    }).finally(()=>{
      if(active.current===attempt){
        setChallenge(undefined);
        if(lock.current===false)go(current=>current==='mmx-login'?'mmx-check':current);
      }
    });
  }
  function replace(verify=false){
    if(!account)return;
    const standard=services.find(s=>s.id===account.company)?.routes.find(r=>r.baseUrl===account.baseUrl&&r.api===account.api);
    connect({...(standard||custom),baseUrl:account.baseUrl,api:account.api,label:account.label,region:account.region},account,verify);
  }
  async function loadCatalog(info:AccountInfo,prior:Row[],token:string){
    const result=await window.friendPi.act({type:'account',op:'catalog',attempt:token});
    if(active.current!==token)return;
    const catalog=result.catalog??[];
    const updated=merge(info,catalog.length?catalog:info.catalog??[],prior);
    if (!prior.length && !info.profiles.length && info.method==='key') {
      const recommended=updated.find(m=>arkFlashModel(m.model,info) && !m.denied);
      if (recommended) recommended.enabled=true;
    }
    if(catalog.length)stage({...info,catalog});
    setRows(updated);go('models');
    setProblem(result.state);
    notice(result.message||(!catalog.length?'未获取到型号，请刷新或手动补录。':''));
  }
  function begin(apiKey?:string,headers?:Record<string,string>){
    if(lock.current)return;
    const bound=snapshot.services.find(i=>i.company===companyKey(route.provider,route.baseUrl));
    if(bound&&bound.accountId!==owner){
      select(bound.accountId);go('account');notice('已有账号，请先确认换号。');return;
    }
    stopDraft();const attempt=active.current=crypto.randomUUID();
    if(!apiKey)go('login');
    void run({type:'account',op:'begin',method:apiKey?'key':'chatgpt',route,apiKey,headers,attempt,replace:owner,reauthorize:reauth},async response=>{
      if(!response.account){setProblem(response.state);notice(response.message||'未取得授权。');return;}
      stage(response.account);
      await loadCatalog(response.account,[],attempt);
    });
  }
  function manage(){
    if(!account||lock.current)return;
    stopDraft();const attempt=active.current=crypto.randomUUID();
    void run({type:'account',op:'manage',accountId:account.accountId,attempt},r=>{
      if(!r.account)return;
      stage(r.account);setRoute(r.account);
      setRows(merge(r.account,r.catalog??[],r.account.profiles.map(p=>({...p,enabled:!p.denied}))));
      go('models');
    });
  }
  function refreshCatalog(){
    if(!pending||boundExpired)return;
    void run({type:'account',op:'catalog',attempt:active.current},r=>{
      const catalog=r.catalog??[];
      if(catalog.length)stage({...pending,...r.account,catalog});
      setRows(merge(pending,catalog.length?catalog:pending.catalog??[],rows));
      notice(r.message||(!catalog.length?'服务未返回目录，请重新获取或手动补录。':''));
      setProblem(r.state);
    });
  }
  function openEdit(index:number){
    edit({index,value:rows[index]||{model:'',source:'manual',...defaultLimits}});notice('');go('editor');
  }
  function finishEdit(){
    if(!editing)return;
    const {index,value}=editing;
    const model=value.model.trim();
    if(!model||rows.some((p,i)=>i!==index&&p.model===model)){notice('请填写不重复的型号或接入点 ID。');return;}
    if((value.contextWindow??32768)<=(value.maxOutputTokens??4096)){notice('上下文窗口应大于最大输出。');return;}
    if(value.thinkingMode==='reasoning-effort'&&!value.reasoningEffort){notice('请选择默认推理等级。');return;}
    const item={...value,model,enabled:rows[index]?.enabled??true,verified:false};
    setRows(index<0?[item,...rows]:rows.map((p,i)=>i===index?item:p));
    if(index<0||!matches(item))search('');
    restoreFocus('models');notice('');go('models');
  }
  const connected=settings.profiles.filter(p=>!p.locked&&!p.unlocking);
  function assignment(){
    if(!pending)return;
    const values={personal:'',work:''};
    for(const mode of modes){
      const id=snapshot.defaults[mode]===undefined?settings.profiles.find(p=>p.active)?.id:snapshot.defaults[mode];
      const p=settings.profiles.find(p=>p.id===id);
      if(p?.locked&&p.accountId===pending.accountId&&chosen.some(m=>m.model===p.model&&limited(m))){
        values[mode]=p.model;
        continue;
      }
      if(p&&companyKey(p.provider,p.baseUrl)!==pending.company)values[mode]='id:'+p.id;
      else if(p?.accountId===pending.accountId&&chosen.some(m=>m.model===p?.model))values[mode]=p.model;
      else if(!p && id===undefined && chosen.some(m=>arkFlashModel(m.model,pending)))values[mode]=chosen.find(m=>arkFlashModel(m.model,pending))!.model;
      else if(initial&&!mmx)values[mode]=chosen[0].model;
      else if(initial&&mmx&&id===undefined&&!settings.profiles.length){
        // Pre-fill on first install only. A public fallback is never a suggestion.
        values[mode]=mmxInitialModel(pending.plan,chosen,true);
      }
    }
    setRoles(values);notice('');go('assign');
  }
  function roleFields(assign=false){
    const options=connected.filter(p=>!assign||!pending||companyKey(p.provider,p.baseUrl)!==pending.company);
    return <div className="ma-pair">{modes.map(mode=>{
      const fallback=settings.profiles.find(p=>p.active)?.id;
      const id=snapshot.defaults[mode]===undefined?fallback:snapshot.defaults[mode];
      return <label key={mode}><span>{modeLabel[mode]} 主模型</span>
        <select aria-label={modeLabel[mode]+' 主模型'} disabled={busy} value={assign?roles[mode]:id||''} onChange={e=>changeRole(mode,e.currentTarget.value,assign)}>
          <option value="">暂不选择</option>
          {assign&&chosen.filter(p=>!limited(p)||p.model===roles[mode]).map(p=><option key={p.model} value={p.model}>{p.name||p.model} · {pending?.label}</option>)}
          {options.map(p=><option key={p.id} value={(assign?'id:':'')+p.id}>{p.modelLabel||p.model} · {p.providerName||new URL(p.baseUrl).host}</option>)}
        </select></label>;
    })}</div>;
  }
  function changeRole(mode:AccountMode,id:string,assign:boolean){
    if(assign)setRoles({...roles,[mode]:id});
    else void run({type:'account',op:'default',mode,profileId:id||null},r=>notice(r.message||''));
  }
  async function save(){
    if(lock.current)return;
    saving?.(true);
    let persisted=false;
    await run({type:'account',op:'save',attempt:active.current,models:chosen,personal:roles.personal||null,work:roles.work||null},async r=>{
      if(!r.account){notice(r.message||'请重新核对授权。');setProblem(r.state);return;}
      if(done){
        persisted=true;setSaved(r.account.accountId);
        if(accountDone)await accountDone(r.account.accountId);else await done();
        return;
      }
      select(r.account.accountId);notice(r.message||'已保存');stage(undefined);go('settings');
    });
    if(!persisted)saving?.(false);
  }
  function confirmed(){
    const op=confirm;ask(undefined);
    if(op==='capability')return;
    if(op==='denied'){refreshCatalog();return;}
    if(op==='swap'){replace();return;}
    if(op==='commitSwap'){void save();return;}
    if(op==='test'){
      const model=rows[testIndex];
      void run({type:'account',op:'probe',model,confirmed:true,attempt:active.current},r=>{
        notice(r.message||'');setProblem(r.state);
        setRows(rows.map((p,i)=>i===testIndex?{...p,verified:r.state==='verified'}:p));
      });return;
    }
    if(!account||!op)return;
    void run({type:'account',op,accountId:account.accountId,confirmed:true},r=>{
      notice(r.message||'');if(op!=='stop')go('settings');
    });
  }
  const actions:Record<Confirmation,[string,string,string]>={
    capability:['型号来源与能力',
      (rows[testIndex]?.model??'')+' · '+mmxSource(pending?.plan,rows[testIndex]?.model)+
      ' · 1,000,000 Token · 仅文本','知道了'],
    denied:['当前账号不具权限',
      pending?.catalog?.some(item=>item.id===rows[testIndex]?.model&&item.denied)
        ? rows[testIndex]?.model+' 暂不可用。请换用其他型号或刷新目录。'
        : '当前套餐目录未列出 '+rows[testIndex]?.model+'。请核对账号和工作区，或选择其他可用型号。',
      '刷新目录'],
    commitSwap:['确认更换账号','将从 '+account?.identity+' 切换到 '+pending?.identity+'（'+pending?.region+'）。新连接使用'+(mmx?'官方工具套餐':pending?.method==='chatgpt'?' ChatGPT 套餐':'标准 API 计费')+'。旧会话保留，模型与资料权限需重新核对。','确认换号'],
    test:['确认测试连接','将向 '+pending?.label+' 的 '+rows[testIndex]?.model+' 发送一条测试文本，可能产生费用。','测试连接'],
    swap:['确认更换账号','保存后将替换当前账号，原有授权需重新确认。','继续换号'],
    disconnect:['断开连接','Personal 与 Work 将同时断开。本机清除这份凭据，保留模型参数、对话和文件。服务商处的授权仍需另行管理。','断开连接'],
    revoke:['撤销套餐授权','本机断开并请求服务商撤销授权。两个模式都将停止使用这个连接。','撤销授权'],
    stop:['停止相关工作','将停止此账号的在途请求。','确认停止'],
  };
  function content():[string,string,ReactNode,ReactNode?,string?]{
    if(saved)return ['连接已保存','',null,
      <button className="ma-primary" disabled={busy} onClick={()=>{if(!accountDone)return;setBusy(true);void accountDone(saved).catch(e=>notice(safeConnectionError(e))).finally(()=>setBusy(false));}}>重新进入</button>];
    switch(page){
      case 'start':return ['连接模型服务','',
        <div className="ma-tiles">{services.map(service=>{
          const bound=snapshot.services.find(i=>i.company===service.id);
          return <Tile id={service.id} key={service.id} title={service.name} help={bound?.identity||service.detail} extra={bound&&<small>管理</small>}
            action={()=>{if(bound){select(bound.accountId);go('account');}else connect({...service.routes[0],label:service.name});}}/>;
        })}<Tile id="custom" title="自定义连接" help="自有网关或其他服务商" action={()=>connect(custom)}/></div>,
        initial?<button onClick={()=>void done?.()}>稍后设置</button>:undefined];
      case 'settings': {
        const add = <button type="button" className="pref-add-service" disabled={busy} onClick={()=>{stopDraft();select(undefined);go('start');}}><Icon name="plus" size={16}/> 添加服务</button>;
        const found = snapshot.services.filter(i => [i.label,i.identity,...i.profiles.map(p=>p.name||p.model)].join(' ').toLowerCase().includes(serviceQuery.trim().toLowerCase()));
        return ['模型服务','',
          <div className="ma-stack ma-overview">
            {headerSlot ? createPortal(add,headerSlot) : add}
            {!!connected.length&&<section><h2>主模型</h2>{roleFields()}</section>}
            <div className="ma-line ma-services-head" data-pref-anchor="模型供应商">
              <h2 className="ma-grow">服务与账号</h2>
              <label className="pi-model-search-field"><Icon name="search" size={15}/>
                <input type="search" aria-label="搜索模型或供应商" placeholder="搜索模型或供应商" value={serviceQuery}
                  onChange={e=>setServiceQuery(e.target.value)} onKeyDown={e=>{if(e.key==='Escape'&&serviceQuery){e.preventDefault();e.stopPropagation();setServiceQuery('');}}}/>
              </label>
            </div>
            {!!found.length&&<div className="ma-list">{found.map(i=><Tile id={i.company} key={i.company} title={i.label} help={i.identity+' · '+i.region+' · '+i.profiles.length+' 个型号'}
              extra={<small className="ma-tag">{states[i.state]}</small>} action={()=>{select(i.accountId);notice('');go('account');}}/>)}</div>}
            {!settings.profiles.length&&!snapshot.services.length&&!serviceQuery&&<p className="ma-note">暂无连接</p>}
            {advanced?.(serviceQuery,!!found.length)}
            {!!(legacy.length+archived.length)&&<button className="ma-row" onClick={()=>go('legacy')}>旧配置待绑定<span>{legacy.length+archived.length} 项　›</span></button>}
          </div>];
      }
      case 'legacy':return ['旧配置待绑定','',
        <div className="ma-stack">{[...legacy.map(p=>({title:p.model,url:p.baseUrl,api:p.api})),...archived.map(i=>({title:i.label+' · '+i.profiles.map(m=>m.model).join('、'),url:i.baseUrl,api:i.api}))].map((p,index)=>
          <div key={index} className="ma-item"><div className="ma-grow"><strong>{p.title}</strong><small>{p.url}</small></div>
          <button onClick={()=>{
            const s=services.find(s=>s.id===serviceCompany(undefined,p.url));
            const bound=snapshot.services.find(i=>i.company===companyKey(undefined,p.url));
            if(bound){select(bound.accountId);go('account');return;}
            const r=s?.routes.find(r=>r.baseUrl===p.url);
            connect(r?{...r,label:s!.name}:{...custom,baseUrl:p.url,api:p.api||custom.api});
          }}>核对并连接</button></div>)}</div>];
      case 'account':return [account?.label||'模型服务','',account&&<div className="ma-stack">
        <div className="ma-item"><ServiceMark id={account.company}/><div className="ma-grow"><strong>{account.identity} · {states[account.state]}</strong><small>{account.region} · {account.baseUrl}</small></div>
          <button onClick={()=>ask('swap')}>更换账号</button></div>
        {account.method==='mmx'&&<p className="ma-note">{mmxPurpose} {account.state==='expired'?mmxNotice.expired:account.state==='offline'?mmxNotice.offline:''}</p>}
        {account.state!=='active'&&<div className="ma-note"><button onClick={()=>replace(account.state==='expired')}>{account.state==='expired'?'重新登录':'重新连接'}</button></div>}
        <div className="ma-line"><strong className="ma-grow">已启用模型</strong>
          {['active','limited','offline'].includes(account.state)&&<button disabled={busy} onClick={manage}>管理模型</button>}</div>
        {account.profiles.map(p=><div className="ma-item" key={p.id}><div className="ma-grow"><strong>{p.name||p.model}</strong><small>{p.name&&p.model+' · '}{p.contextWindow?.toLocaleString()||'会话默认 32,768'} Token</small></div>
          <small>{p.denied?'无权限':account.plan?.exhausted?.[p.model]||(p.verified?'文本已验证':account.plan?'待验证':'未验证')}</small></div>)}
        {permissions&&<button className="ma-row" onClick={()=>permissions(account.profiles[0]?.id)}>核对资料权限<span>›</span></button>}
        {!['off','revoked'].includes(account.state)&&<div className="ma-bar">
          {account.method==='chatgpt'&&<button onClick={()=>ask('revoke')}>撤销套餐授权</button>}<button onClick={()=>ask('disconnect')}>断开连接</button></div>}
      </div>];
      case 'mmx':
      case 'mmx-check':
      case 'mmx-login':{
        const method=page==='mmx',waiting=page==='mmx-login';
        const region=route.provider==='minimax-cn'?'cn':'global';
        return [method?'连接 MiniMax':waiting?'等待浏览器确认':'通过官方工具授权',
          waiting?route.region:'',
          <div className="ma-stack"><MmxSteps step={method?'method':waiting?'waiting':'prepare'}
            region={region} setRegion={v=>setRoute({...services.find(s=>s.id==='minimax')!.routes[v==='cn'?0:1],label:'MiniMax'})}
            plan={mmxPlan} setPlan={setMmxPlan} challenge={challenge} state={method||waiting?undefined:mmxState}/>
          {['missing','legacy'].includes(mmxState??'')&&<details><summary>安装说明</summary>
            <p>按 GitHub 上 MiniMax-AI/cli 的说明安装，再点「重新检测」。</p>
          </details>}</div>,
          method?<button className="ma-primary" onClick={()=>mmxPlan?checkTool():go('key')}>{mmxPlan?'继续浏览器授权':'设置标准 API'}</button>:
          waiting?<button onClick={back}>取消授权</button>:
          <button className="ma-primary" disabled={busy} onClick={mmxState==='ready'?signInMmx:checkTool}>{mmxState==='ready'?'打开浏览器授权':'重新检测'}</button>];
      }
      case 'method':return ['连接 OpenAI','',<div className="ma-stack">
        <Tile id="openai" title="使用 ChatGPT 套餐" help="在系统浏览器登录并核对可用范围" action={()=>go('plan')}/>
        <Tile id="custom" title="使用 API Key" help="OpenAI 开放平台按量计费" action={()=>go('key')}/></div>];
      case 'plan':return ['使用 ChatGPT 套餐','',<div className="ma-stack">
        <div className="ma-item"><ServiceMark id="openai"/><div><strong>ChatGPT · 订阅授权</strong><small>登录身份、读取可用模型、使用套餐发起推理</small></div></div>
</div>,
        <button className="ma-primary" disabled={busy} onClick={()=>begin()}>前往浏览器授权</button>];
      case 'login':return [busy?'等待浏览器授权':problem==='identity'?'还缺套餐授权':'未完成授权','',<div className="ma-center"><FriendMark size={46}/><ServiceMark id="openai"/>
        {busy&&<p>请在浏览器中确认账号和工作区。</p>}</div>,
        busy?<button onClick={back}>取消授权</button>:<button onClick={()=>begin()}>重新授权</button>];
      case 'key':return [(account?'更换账号 · ':'连接 ')+(route.provider==='custom'?'自定义服务':route.label),'',
        <AccountKeyForm route={route} onChange={r=>{setRoute(r);notice('');}} onConnect={begin} busy={busy}/>];
      case 'models':return [mmx?'核对文本模型':'选择要启用的模型','',pending&&<div className="ma-stack">
        <div className="ma-line"><ServiceMark id={pending.company}/><div className="ma-grow"><strong>{pending.label}</strong><small>{pending.region} · {pending.identity}</small></div>
          <button disabled={busy||boundExpired} onClick={refreshCatalog}>刷新目录</button></div>
        <div className="ma-line"><input className="ma-grow" type="search" placeholder="搜索模型或接入点 ID" value={filter} onChange={e=>search(e.target.value)}/>
          {!!rows.length&&<button type="button" disabled={busy||boundExpired||!eligible.length} onClick={toggleAll}>
            {allSelected?'取消全选':'全选'}{needle?'筛选结果':''}</button>}
          {pending.method==='key'&&<button data-ma-trigger="manual" disabled={busy||boundExpired} onClick={()=>openEdit(-1)}>手动补录</button>}</div>
        <div className="ma-list">{rows.map((p,i)=>matches(p)&&
          <div className="ma-item" key={p.model}>
            <label className="ma-line ma-grow"><input type="checkbox" checked={p.enabled} disabled={!!limited(p)||busy||boundExpired||p.denied} onChange={()=>setRows(rows.map((r,j)=>j===i?{...r,enabled:!r.enabled}:r))}/>
              <span className="ma-grow"><strong>{p.name||p.model}</strong><small>{p.name?p.model+' · ':''}{p.contextWindow?.toLocaleString()||'窗口未提供'}{p.contextWindow?' Token':''}</small></span></label>
            <small>{p.denied?'无权限':limited(p)||(p.verified?'文本已验证':mmx?'待验证':'未验证')}</small>
            {p.denied?<button disabled={busy||boundExpired} onClick={()=>{target(i);ask('denied');}}>查看原因</button>
              :mmx?<button disabled={busy} onClick={()=>{target(i);ask('capability');}}>查看能力</button>
              :<><button data-ma-trigger={'edit:'+p.model} disabled={busy||boundExpired} onClick={()=>openEdit(i)}>编辑</button><button disabled={busy||boundExpired} aria-label="测试"  title={'测试连接 · '+p.model} onClick={()=>{target(i);ask('test');}}><span aria-hidden="true">▷ </span>测试</button></>}
          </div>)}</div>
      </div>,<button className="ma-primary" disabled={busy||boundExpired||!chosen.length||problem==='expired'} onClick={assignment}>下一步</button>,
        '已选 '+chosen.length+' 个'];
      case 'editor':return [editing?.index===-1?'手动补录模型':'编辑模型','',
        editing&&pending&&<AccountModelEditor route={pending} value={editing.value} onChange={value=>edit({...editing,value})} subscription={pending.method==='chatgpt'} manual={true} catalog={pending.catalog?.find(i=>i.id===editing.value.model)}/>,
        <button className="ma-primary" onClick={finishEdit}>保存型号</button>];
      case 'assign':return ['选择主模型','',<div className="ma-stack">
        <div className="ma-item"><ServiceMark id={operator}/><div><strong>{pending?.label} · {chosen.length} 个型号</strong><small>{pending?.identity}</small></div></div>{roleFields(true)}
        <p className="ma-note">新型号可处理对话与附件、记忆与画像、应用信息、电脑感知和视觉资料。仅限已开放的来源。</p>
        {mmx&&<p className="ma-note">{mmxPurpose}</p>}</div>,
        <button className="ma-primary" disabled={busy} onClick={()=>account&&account.accountId!==pending?.accountId?ask('commitSwap'):void save()}>{initial?'保存并开始':'保存连接'}</button>];
    }
  }
  const [title,desc,main,footer,hint]=content();
  const top=page==='settings'||(page==='start'&&initial);
  return <div className={'ma-root'+(initial?' ma-welcome':'')} onClickCapture={e=>{
      if(confirm)return;
      const control=e.target instanceof Element?e.target.closest('button'):null;
      if(control){rememberFocus(control);focus.current=control;}
    }}
    onKeyDown={e=>{
      if(e.defaultPrevented || confirm || e.nativeEvent.isComposing || e.key!=='Escape')return;
      if(!top && !(busy&&page==='assign')){
        e.stopPropagation();e.preventDefault();back();
      }
    }}>
    {initial&&<svg aria-hidden="true" className="ma-waves" viewBox="0 0 1440 550" preserveAspectRatio="none" fill="none">{Array.from({length:21},(_,i)=>
      <path key={i} d={'M-120 '+(180+i*10)+' C290 '+(5+i*31)+' 490 '+(682-i*13)+' 960 '+(334+i*5)+' S1430 '+(72+i*17)+' 1580 '+(128+i*8)} stroke="currentColor" strokeWidth=".7" opacity={.65-i*.022}/>)}</svg>}
    <section className="ma-panel" aria-label={title} inert={!!confirm}>
      {page!=='settings'&&<div className="ma-heading"><div className="ma-line">{!top&&!saved&&<button className="ma-back" aria-label="返回" disabled={busy&&page==='assign'} onClick={back}>‹</button>}
        <h1 className="ma-grow" tabIndex={-1}>{title}</h1>{initial&&<span className="ma-brand"><FriendMark size={28}/>Friend</span>}</div>
        {desc&&<p>{desc}</p>}</div>}
      <div className="ma-body" ref={body}>{main}</div>
      {(message||snapshot.locked||busy)&&<div className="ma-alert" role="status">{snapshot.locked?'无法解锁账号，请检查系统密钥存储。':busy?'正在处理…':message}
        {problem==='busy'&&account&&<>
          <button onClick={()=>setWaiting(true)}>{waiting?'完成后请再次确认':'等待工作结束'}</button>
          <button onClick={()=>ask('stop')}>停止相关工作</button>
        </>}
        {problem==='expired'&&<button onClick={()=>boundExpired?replace(true):back()}>重新连接</button>}</div>}
      {(footer||hint)&&<div className="ma-footer">{hint&&<small className="ma-grow">{hint}</small>}{footer}</div>}
    </section>
    {confirm&&<dialog ref={modal} role="alertdialog" aria-modal="true" aria-label={actions[confirm][0]}
      className="ma-dialog ma-stack"
      onCancel={e=>{e.stopPropagation();e.preventDefault();ask(undefined);}}
      onKeyDown={e=>{
        e.stopPropagation();
        if(e.key==='Escape'&&!e.nativeEvent.isComposing){e.preventDefault();ask(undefined);}
        if(e.key==='Tab'){
          const choices=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
          const at=choices.indexOf(document.activeElement as HTMLButtonElement);
          e.preventDefault();
          choices[(at+(e.shiftKey?-1:1)+choices.length)%choices.length]?.focus();
        }
      }}>
      <strong>{actions[confirm][0]}</strong><p>{actions[confirm][1]}</p>
      <div className="ma-bar">
        <button type="button" onClick={()=>ask(undefined)}>{confirm==='denied'||confirm==='capability'?'返回':'取消'}</button>
        <button type="button" className="ma-primary" onClick={confirmed}>{actions[confirm][2]}</button>
      </div>
    </dialog>}
  </div>;
}
