import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountInfo, AccountModel, AccountReply, AccountSnapshot, ModelAccountAction, ModelRoute } from './account-contract';
import { freshBalance, type Balance } from './subscription';
import { authorizeChatGPT, canUsePlan, refreshChatGPT, revokeChatGPT, type ChatGPTGrant } from './chatgpt-auth';
import { companyKey, sameAccountRoute } from './model-services';
import { requestDirectory } from './account-directory';
import { baseUrl, modelId, modelOptions, providerDisplayName, providerId, testConnection, type CredentialStorage } from './model-profiles';
import { modelApis, nativeBaseUrl, validateModelConfig, validateRequestHeaders, type OpenAIConfig } from './model-config';
import {mmxBinding,mmxCheck,mmxInspect,mmxLogin,mmxLogout,mmxStatus,MmxError} from './mmx-cli';
import {mmxModels,mmxNotice,type MmxRegion} from './mmx-contract';
import type { Profile } from './shared';

type Credential = {key:string; mmx?:{region:MmxRegion;subject?:string}; headers?: Record<string,string>; grant?:ChatGPTGrant};
type Entry = {info:AccountInfo; auth?:Credential};
type Store = { version:1; hostId:string; defaults:AccountSnapshot['defaults']; entries:Entry[]; archived?:AccountInfo[] };
type Draft = Entry & { challenge?:string; previous?:Entry; controller:AbortController; probes: Set<string>; discovered?:boolean; pending?:boolean; rejected?:boolean };
type Options = {
  dir:string; safeStorage:CredentialStorage; withAccess:<T>(run:()=>Promise<T>)=>Promise<T>;
  proxy:()=>string; changed:()=>void; open:(url:string)=>Promise<void>;
  directory?:typeof requestDirectory; probe?:typeof testConnection;
  login?:typeof authorizeChatGPT; renew?:typeof refreshChatGPT; revoke?:typeof revokeChatGPT;
  legacy:()=>Profile[]; renewed?:(accountId:string)=>void;
  expired?:(profileIds:string[])=>void;
};
export type AccountGuard = (ids:string[],stop:boolean)=>boolean;

const inactive = (i:AccountInfo) => ['off','revoked','expired','locked'].includes(i.state);
const busy:AccountReply={state:'busy',message:'仍有任务使用此服务。请等待完成，或确认停止后再继续。'};
const stale = '本次连接已结束或已变更，请重新选择服务。';
function routeOf(input:ModelRoute,plan:boolean):ModelRoute {
  const provider=providerId(input.provider);
  const endpoint=baseUrl(input.baseUrl);
  if(!modelApis.includes(input.api)) throw Error('请选择 API 格式。');
  const url=new URL(endpoint);
  nativeBaseUrl({api:input.api,baseUrl:endpoint});
  if(plan && (endpoint!=='https://api.openai.com/v1' || input.api!=='openai-responses' || provider!=='openai'))
    throw Error('ChatGPT 套餐仅限 OpenAI 官方 Responses 接口。');
  if(provider==='friend-mmx'||provider==='friend-chatgpt' || url.hostname==='api.kimi.com' ||
     (['api.z.ai','open.bigmodel.cn'].includes(url.hostname) && /\/coding(?:\/|$)/i.test(decodeURIComponent(url.pathname))))
    throw Error('这个专用套餐不适用于通用连接，请选择标准 API。');
  return {provider:plan?'friend-chatgpt':provider, api:input.api,baseUrl:endpoint,
    label:providerDisplayName(input.label)||url.hostname,region:providerDisplayName(input.region)||'自定义'};
}
function planRegion(route:ModelRoute):MmxRegion{
  if(route.api==='anthropic-messages'){
    if(route.provider==='minimax-cn'&&route.baseUrl==='https://api.minimax.cn/anthropic'&&route.region==='国内站')return 'cn';
    if(route.provider==='minimax'&&route.baseUrl==='https://api.minimax.io/anthropic'&&route.region==='国际站')return 'global';
  }
  throw new MmxError('mismatch');
}
function profileConfig(info:AccountInfo,m:AccountModel,auth:Credential,dir?:string):OpenAIConfig {
  if(info.method==='mmx'){
    if(!auth.mmx||!dir||!mmxModels.some(id=>id===m.model)||planRegion(info)!==auth.mmx.region)throw new MmxError('mismatch');
    // Pi needs a non-empty runtime handle. It is not a provider credential.
    return {provider:'friend-mmx',api:'anthropic-messages',baseUrl:info.baseUrl,model:m.model,
      contextWindow:1_000_000,maxOutputTokens:4096,supportsImages:false,apiKey:'mmx:'+info.accountId,
      mmx:mmxBinding(dir,info.accountId,auth.mmx.region,auth.mmx.subject)};
  }
  const {api,provider,baseUrl}=info;
  const opts=modelOptions(m);
  delete opts.headers;
  return {...opts,api,provider,baseUrl,model:m.model,apiKey:auth.key,...(auth.headers&&{headers:auth.headers})};
}
function clean(d:Draft,raw:AccountModel):AccountModel {
  if(!d.auth) throw Error(stale);
  const model=modelId(raw.model);
  const item=d.info.catalog?.find(m=>m.id===model);
  if(item?.denied || d.info.profiles.some(p=>p.model===model&&p.denied&&!item)) throw Error('当前账号无权使用该型号。');
  if(d.info.method==='mmx'){
    if(!item||!d.auth.mmx||!d.info.plan||!mmxModels.some(v=>v===model))throw new MmxError('denied');
    if(d.info.plan.exhausted[model]&&!d.previous?.info.profiles.some(p=>p.model===model&&d.previous?.info.accountId===d.info.accountId))
      throw new MmxError('limited');
    return {model,source:'catalog',contextWindow:1_000_000,maxOutputTokens:4096,supportsImages:false};
  }
  if(d.info.method==='chatgpt'&&(!item||!d.auth.grant||!canUsePlan(d.auth.grant)))
    throw Error('请在当前套餐的可用目录中选择型号。');
  const opts=modelOptions(raw);
  delete opts.api; delete opts.headers;
  const name=raw.name&&item?.name===raw.name?item.name:providerDisplayName(raw.name);
  const m:AccountModel={...opts,model,...(name&&{name}),source:item?'catalog':'manual'};
  if ([m.name,m.model].some(x=>x?.includes(d.auth!.key))) throw Error('型号信息中不能包含密钥。');
  validateModelConfig(profileConfig(d.info,m,d.auth));
  return m;
}
function fingerprint(model: AccountModel){
  return JSON.stringify([model.model,modelOptions(model)]);
}

// The entire account record (including headers and destination) is one encrypted
// transaction. Old model-settings.json and archived session records stay intact.
export function createModelAccounts(o:Options) {
  const file=join(o.dir,'model-accounts.json');
  let data:Store={version:1,hostId:'urn:uuid:'+randomUUID(),entries:[],defaults:{}};
  let locked=false,loading=false,closed=false;
  let writes=Promise.resolve();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const drafts=new Map<string,Draft>();
  const renewing=new Set<string>();
  const retiring=new Set<string>();
  // A denial is tied to the exact credential instance, not a company or model name.
  // Keep it effective even during a slow or unavailable OS encryption transaction.
  const denied = new WeakSet<Credential>();
  const expiryMarker = (id:string) => join(o.dir, 'expired-' + createHash('sha256').update(id).digest('hex'));
  let signingIn=false;
  const binding=(entry:Entry)=>{
    const data=entry.auth?.mmx;
    if(!data||data.region!==planRegion(entry.info))throw new MmxError('mismatch');
    return mmxBinding(o.dir,entry.info.accountId,data.region,data.subject);
  };
  const current=(company:string)=>data.entries.find(e=>e.info.company===company);
  const available=async()=>await o.safeStorage.isAsyncEncryptionAvailable() &&
      (process.platform!=='linux'||o.safeStorage.getSelectedStorageBackend?.()!=='basic_text');
  async function restore(){
    try {
      const bytes=readFileSync(file);
      loading=true;
      const parsed:Store=await o.withAccess(async()=>{
        if(!await available()) throw Error();
        const {result}=await o.safeStorage.decryptStringAsync(bytes);
        return JSON.parse(result);
      });
      if(parsed.version!==1||!Array.isArray(parsed.entries)||!parsed.defaults||
        new Set(parsed.entries.map(e=>e.info.company)).size!==parsed.entries.length) throw Error();
      for(const {info,auth} of parsed.entries){
        if (auth && existsSync(expiryMarker(info.accountId))) info.state='expired';
        const route=routeOf({...info,provider:info.method==='chatgpt'?'openai':info.provider},info.method==='chatgpt');
        if(!sameAccountRoute(info,{...route,accountId:info.accountId,company:info.company})||
           !Array.isArray(info.profiles)||(!inactive(info)&&!auth)||
           (auth && (info.method==='chatgpt')!==Boolean(auth.grant))) throw Error();
      }
      for(const entry of parsed.entries){
        const {info,auth}=entry;
        if(!auth)continue;
        if((info.method==='mmx')!==!!auth.mmx)throw Error();
        if(info.method==='mmx'&&!inactive(info)){
          try{
            const b=binding(entry);
            await mmxCheck(b);await mmxStatus(b);
          }catch(error){
            info.state=error instanceof MmxError&&['expired','mismatch'].includes(error.state)?'expired':'offline';
          }
        }
      }
      if(!closed){data=parsed; schedule();}
    } catch(e) {
      if(loading || (e as NodeJS.ErrnoException)?.code!=='ENOENT') locked=true;
    } finally { loading=false; }
  }
  const ready=restore();
  function commit(change:(s:Store)=>Store,check:()=>void=()=>{},flushUsage=false){
    const transaction=writes.then(async()=>{
      await ready;
      if(locked||(closed&&!flushUsage)) throw Error('无法解锁账号，请检查系统密钥存储。');
      check();
      const next=change(data);
      const tmp=file+'.'+randomUUID();
      try {
        const blob=await o.withAccess(async()=>{
          if(!await available()) throw Error();
          return o.safeStorage.encryptStringAsync(JSON.stringify(next));
        });
        mkdirSync(o.dir,{recursive:true,mode:0o700});
        writeFileSync(tmp,blob,{mode:0o600,flag:'wx',flush:true});
        check();
        if(closed&&!flushUsage) throw Error();
        renameSync(tmp,file);
      } catch(error) {
        rmSync(tmp,{force:true});
        if(error instanceof Busy || (error as Error).message===stale) throw error;
        throw Error('系统密钥存储或本机文件不可用，请重试。');
      }
      data=next; schedule(); o.changed();
    });
    writes=transaction.catch(()=>{});
    return transaction;
  }
  class Busy extends Error {}
  function state(e:Entry):AccountInfo['state']{
    if(e.auth && (denied.has(e.auth) || (e.auth.grant && !canUsePlan(e.auth.grant)))) return 'expired';
    return e.info.state;
  }
  async function expireManaged(d:Draft, sent:Credential) {
    d.rejected=true;
    d.probes.clear();
    const {accountId,company}=d.info;
    // A new sign-in has its own id even if the user supplied the same label.
    if (accountId!==d.previous?.info.accountId) return;
    const matches=()=>{
      const e=current(company);
      return !closed && !retiring.has(accountId) && e?.info.accountId===accountId && e.auth===sent;
    };
    if (!matches()) throw Error(stale);
    const path=expiryMarker(accountId);
    denied.add(sent);
    // Opaque, empty tombstone until the encrypted snapshot catches up. A
    // crash or key-store failure must never make the old key usable at boot.
    try {writeFileSync(path,'',{mode:0o600,flag:'wx',flush:true});} catch { /* persist below */ }
    schedule();
    o.changed();
    o.expired?.(d.previous.info.profiles.map(p=>p.id));
    const guard=()=>{if(!matches())throw Error(stale);};
    await commit(s=>({...s,entries:s.entries.map(e=>e.info.accountId===accountId
      ? {...e,info:{...e.info,state:'expired'}} : e)}),guard);
    try {rmSync(path,{force:true});} catch { /* It only describes the same expired id. */ }
  }
  function schedule(){
    clearTimeout(timer);
    if(closed)return;
    const next=data.entries.filter(e=>e.auth?.grant&&!denied.has(e.auth)&&!inactive(e.info)&&
      !renewing.has(e.info.accountId)&&!retiring.has(e.info.accountId))
      .sort((a,b)=>a.auth!.grant!.expiresAt-b.auth!.grant!.expiresAt)[0];
    if(!next)return;
    const grant=next.auth!.grant!;
    const remaining=grant.expiresAt-Date.now();
    const delay=remaining-(grant.refreshToken?Math.min(60_000,Math.max(0,remaining/2)):0);
    timer=setTimeout(()=>void renew(next),Math.max(1000,Math.min(2_147_483_647,delay)));
    timer.unref();
  }
  async function renew(entry:Entry){
    const grant=entry.auth?.grant;
    const {accountId,company}=entry.info;
    if(!grant||closed||retiring.has(accountId)||renewing.has(accountId))return;
    if(!grant.refreshToken&&grant.expiresAt>Date.now()){schedule();return;}
    const valid=()=>{
      const target=current(company);
      if(target?.info.accountId!==accountId||target.auth?.grant!==grant||denied.has(target.auth)||inactive(target.info)||retiring.has(accountId))throw Error(stale);
    };
    renewing.add(accountId);
    try {
      valid();
      let auth:Credential|undefined;
      try {
        if(!grant.refreshToken)throw Error();
        const fresh=await(o.renew??refreshChatGPT)(grant);
        if(!canUsePlan(fresh)||fresh.subject!==grant.subject||fresh.clientId!==grant.clientId)throw Error();
        auth={key:fresh.accessToken,grant:fresh};
      } catch { /* Keep the original registration for explicit reauthorization. */ }
      if(closed)return;
      await commit(s=>({...s,entries:s.entries.map(e=>e.info.accountId!==accountId?e:auth
        ? {...e,auth}
        : {...e,info:{...e.info,state:'expired'}})}),valid);
      o.renewed?.(accountId);
    } catch { /* A newer registration or a disconnect has priority. */ }
    finally {renewing.delete(accountId);schedule();}
  }
  function snapshot():AccountSnapshot {
    return {...(data.archived?.length&&{archived:data.archived}),services:data.entries.map(e=>({...e.info,state:state(e)})),defaults:{...data.defaults},
      ...(loading&&{loading}),...(locked&&{locked})};
  }
  function profiles(legacy:Profile[]):Profile[]{
    const rows=legacy.map(p=>{
      if(locked||loading)return {...p,active:false,locked:true};
      const bound=current(companyKey(p.provider,p.baseUrl));
      if(bound) return {...p,active:false,locked:true};
      return data.defaults.work===undefined?p:{...p,active:p.id===data.defaults.work};
    });
    for(const e of data.entries){
      const info=e.info;
      for(const p of info.profiles) {
        rows.push({...modelOptions(p),id:p.id,accountId:info.accountId,model:p.model,modelLabel:p.name,
          api:info.api,provider:info.method==='mmx'?'friend-mmx':info.provider,providerName:info.label,baseUrl:info.baseUrl,
          active:p.id===data.defaults.work,locked:!!info.plan?.exhausted?.[p.model]||!e.auth||inactive({...info,state:state(e)})||!!p.denied,
          status:p.verified?'passed':'untested'});
      }
    }
    return rows;
  }
  function resolve(id:string){
    for(const e of data.entries) {
      const m=e.info.profiles.find(p=>p.id===id);
      if(!m)continue;
      const limit=e.info.plan?.exhausted?.[m.model];
      if(limit)throw Error('MiniMax · '+limit+'。请等待恢复后刷新目录，或主动选择其他型号。');
      if(retiring.has(e.info.accountId)||!e.auth||inactive({...e.info,state:state(e)})||m.denied) throw Error('账号或型号不可用，请在模型服务中检查授权。');
      return {...profileConfig(e.info,m,e.auth,o.dir),modelProfileId:m.id};
    }
  }
  function cancel(id:string) {
    const d=drafts.get(id); drafts.delete(id); d?.controller.abort();
    if(d?.auth?.mmx&&d.info.accountId!==current(d.info.company)?.info.accountId)void mmxLogout(binding(d));
  }
  function draft(id:string) {
    const d=drafts.get(id);
    const e=d&&current(d.info.company);
    if(!d||d.controller.signal.aborted||e?.info.accountId!==d.previous?.info.accountId||
       (e&&retiring.has(e.info.accountId)))throw Error(stale);
    if(e&&d.previous!==e){
      // Usage evidence and refreshed credentials can advance without replacing the account.
      if(e.info.profiles!==d.previous?.info.profiles &&
         JSON.stringify(e.info.profiles.map(fingerprint))!==JSON.stringify(d.previous?.info.profiles.map(fingerprint)))throw Error(stale);
      d.previous=e;
      if(d.info.accountId===e.info.accountId){
        if(inactive(e.info))throw Error(stale);
        d.auth=e.auth;
      }
    }
    if(e && e.info.accountId===d.info.accountId && state(e)==='expired')
      throw Error('授权已失效，请重新连接。');
    return d;
  }
  function stage(id:string,info:AccountInfo,previous?:Entry,auth?:Credential) {
    if(!id||id.length>100||drafts.has(id)) throw Error(stale);
    for(const [key,d] of drafts)if(d.info.company===info.company)cancel(key);
    const d:Draft={info:structuredClone(info),previous,controller:new AbortController(),probes:new Set(),auth};
    drafts.set(id,d);
    return d;
  }
  function checkBusy(company:string,guard:AccountGuard,stop=false){
    const ids=current(company)?.info.profiles.map(p=>p.id)??[];
    for(const p of o.legacy())if(companyKey(p.provider,p.baseUrl)===company)ids.push(p.id);
    if(ids.length&&guard(ids,stop)) throw new Busy();
  }
  // In-memory only. Changing credentials invalidates even an outstanding read.
  const balances = new WeakMap<Credential,Balance>();
  const requests = new WeakMap<Credential,Promise<Balance>>();
  async function balanceFor(id:string):Promise<AccountReply> {
    const e=data.entries.find(x=>x.info.accountId===id);
    const auth=e?.auth;
    if(!e||!auth||locked||loading||closed||retiring.has(id)||denied.has(auth)||inactive({...e.info,state:state(e)}))return {};
    const cached=freshBalance(balances.get(auth));
    if(auth.grant)return {balance:cached};
    if(!auth.mmx)return {};
    if(cached && Date.now()-cached.sampledAt<12_000)return {balance:cached};
    let request=requests.get(auth);
    if(!request){
      request=mmxInspect(binding(e),AbortSignal.timeout(12000)).then(r=>r.balance).finally(()=>requests.delete(auth));
      requests.set(auth,request);
    }
    const balance=await request;
    const latest=current(e.info.company);
    if(closed||!latest||latest.auth!==auth||latest.info.accountId!==id||retiring.has(id)||denied.has(auth)||inactive({...latest.info,state:state(latest)}))return {};
    balances.set(auth,balance);
    return {balance};
  }
  async function execute(a:ModelAccountAction,guard:AccountGuard):Promise<AccountReply>{
    if(a.op==='balance')return balanceFor(a.accountId);
    if(a.op==='mmx-check'){
      await mmxCheck(mmxBinding(o.dir,'00000000-0000-0000-0000-000000000000','cn'));
      return {mmx:'ready'};
    }
    if(a.op==='mmx-progress')return {challenge:drafts.get(a.attempt)?.challenge};
    if(a.op==='cancel'){cancel(a.attempt);return {state:'cancelled'};}
    await ready;
    if(locked||closed) throw Error('无法解锁账号，请检查系统密钥存储。');
    if(a.op==='default'){
      const {mode,profileId}=a;
      await commit(s=>{
        if(!['personal','work'].includes(mode)|| (profileId!==null&&!profiles(o.legacy()).some(p=>p.id===profileId&&!p.locked))) throw Error(stale);
        return {...s,defaults:{...s.defaults,[mode]:profileId}};
      });
      return {message:'主模型已更新'};
    }
    if('accountId' in a){
      const e=data.entries.find(e=>e.info.accountId===a.accountId);
      if(!e)throw Error(stale);
      const {info,auth}=e;
      if(a.op==='manage'){
        if(!auth||inactive({...info,state:state(e)})) throw Error('请先重新登录。');
        stage(a.attempt,info,e,auth);
        return {account:info,catalog:info.catalog};
      }
      if(a.confirmed!==true) throw Error('请先确认此操作。');
      if(a.op==='stop'){ checkBusy(info.company,guard,true);return {message:'已请求停止相关工作。'}; }
      if(!['disconnect','revoke'].includes(a.op))throw Error(stale);
      const check=()=>{
        const existing=current(info.company);
        if(existing?.info.accountId!==a.accountId||!existing.auth)throw Error(stale);
        checkBusy(info.company,guard);
      };
      if(retiring.has(a.accountId))throw Error(stale);
      check();
      retiring.add(a.accountId);
      try {
        await commit(s=>({...s,entries:s.entries.map(x=>x.info.accountId===a.accountId
          ?{info:{...x.info,state:a.op==='revoke'?'revoked':'off'}}:x)}),check);
      } finally { retiring.delete(a.accountId);schedule(); }
      for(const [key,d]of drafts)if(d.previous?.info.accountId===a.accountId)cancel(key);
      if(auth?.mmx&&!(await mmxLogout(binding(e))))
        return {message:'已在 Friend 断开。官方工具未确认退出，请在 MiniMax 账号中核对授权。'};
      if(a.op==='revoke'&&auth?.grant) {
        try {await(o.revoke??revokeChatGPT)(auth.grant);}
        catch {return {message:'本机已断开。服务端撤销未确认，请到服务商的账号页面核对。'};}
      }
      return {message:'已断开连接'};
    }
    if(a.op==='begin'){
      const plan=a.method==='chatgpt';
      const route=routeOf(a.route,plan);
      const company=companyKey(route.provider,route.baseUrl);
      const previous=current(company);
      if(previous?.info.accountId!==a.replace)throw Error('请先在对应服务中确认更换账号。');
      checkBusy(company,guard);
      const info:AccountInfo={...route,company,accountId:randomUUID(),method:a.method,state:'active',identity:'',profiles:[]};
      if(company==='minimax'&&signingIn)throw new Busy();
      const d=stage(a.attempt,info,previous);
      if(a.method==='mmx'){
        if(a.headers||a.apiKey||company!=='minimax')throw new MmxError('mismatch');
        const region=planRegion(route);
        const b=mmxBinding(o.dir,info.accountId,region);
        signingIn=true;
        try{
          await mmxLogin(b,d.controller.signal,value=>{if(!d.controller.signal.aborted)d.challenge=value;});
          const {subject,catalog,plan}=await mmxInspect(b,d.controller.signal);
          draft(a.attempt);
          d.auth={key:'',mmx:{region,subject}};
          d.discovered=true;
          d.info={...info,label:'MiniMax',identity:'官方工具 · 套餐',plan,catalog};
          return {account:d.info,catalog};
        }catch(e){
          if(drafts.get(a.attempt)===d)cancel(a.attempt);
          await mmxLogout(b);
          throw e instanceof MmxError?e:new MmxError('offline');
        }finally{signingIn=false;d.challenge=undefined;}
      }
      if(plan) {
        if(a.headers||a.apiKey)throw Error('套餐授权与平台密钥不能混用。');
        const prior=a.reauthorize?previous?.auth?.grant:undefined;
        const grant=await(o.login??authorizeChatGPT)({hostId:data.hostId,open:o.open,signal:d.controller.signal,previous:prior});
        draft(a.attempt);
        if(!canUsePlan(grant)){cancel(a.attempt);return {state:'identity',message:'已确认身份，还缺套餐授权。'};}
        if(prior&&prior.subject!==grant.subject)throw Error('账号不匹配，请改用更换账号。');
        d.auth={key:grant.accessToken,grant};
        d.info.identity=grant.email?.replace(/^(.).*@/,'$1•••@')||'ChatGPT 套餐';
      } else {
        const key=a.apiKey?.trim();
        if(a.method!=='key'||!key||key.length>8192||!/^[!-~]+$/.test(key))throw Error('请填写有效的 API Key。');
        if(a.headers){
          try{validateRequestHeaders(a.headers);}catch{throw Error('请核对自定义请求头。');}
          if(Object.keys(a.headers).some(h=>/^(authorization|proxy-authorization|cookie|x-api-key|x-goog-api-key)$/i.test(h)))throw Error('请在 API Key 栏填写访问密钥。');
        }
        if([route.label,route.region,route.baseUrl].some(x=>x.includes(key)))throw Error('请只在密钥栏填写密钥。');
        d.auth={key,headers:a.headers};
        d.info.identity='API Key · ••••'+(key.length>10?key.slice(-4):'');
      }
      return {account:d.info};
    }
    const d=draft(a.attempt),auth=d.auth;
    if(!auth||d.pending)throw Error('正在连接，请稍候。');
    d.pending=true;
    try{
      if(a.op==='catalog'){
        if(auth.mmx){
          try{
            const {plan,catalog}=await mmxInspect(binding(d),d.controller.signal);
            if(draft(a.attempt).auth!==auth)throw Error(stale);
            d.discovered=true;d.info.catalog=catalog;d.info.plan=plan;
            if(d.previous?.info.accountId===d.info.accountId){
              const id=d.info.accountId;
              await commit(s=>({...s,entries:s.entries.map(e=>e.info.accountId!==id?e:{...e,info:{
                ...e.info,plan,catalog,state:'active',profiles:e.info.profiles.map(p=>({...p,
                  denied:!!catalog.find(c=>c.id===p.model)?.denied})),
              }})}),()=>{if(draft(a.attempt).auth!==auth)throw Error(stale);});
            }
            return {catalog,account:d.info};
          }catch(e){
            if(e instanceof MmxError&&['expired','mismatch'].includes(e.state))await expireManaged(d,auth);
            throw e;
          }
        }
        const result=await(o.directory??requestDirectory)(d.info,auth.key,auth.headers,d.controller.signal,o.proxy(),fetch,d.info.method==='chatgpt');
        if(draft(a.attempt).auth!==auth)throw Error(stale);
        d.discovered=!!result.catalog?.some(m=>!m.denied)&&!result.state;
        if(result.state==='expired') await expireManaged(d,auth);
        else if(d.discovered)d.rejected=false;
        if(result.catalog?.length){
          d.info.catalog=result.catalog;
          for(const p of d.info.profiles){
            const entry=result.catalog.find(i=>i.id===p.model);
            if(entry)p.denied=!!entry.denied;
          }
        }
        return result;
      }
      if(a.op==='probe'){
        if(auth.mmx)throw Error('套餐仅在你主动发起文本对话时验证。');
        if(a.confirmed!==true)throw Error('请确认测试连接的用量。');
        const m=clean(d,a.model);
        const failure=await(o.probe??testConnection)(profileConfig(d.info,m,auth),d.controller.signal,o.proxy());
        if(draft(a.attempt).auth!==auth)throw Error(stale);
        if(!failure){d.rejected=false;d.probes.add(fingerprint(m));return {state:'verified',message:'文本连接成功'};}
        d.probes.delete(fingerprint(m));
        const code=typeof failure==='object'?failure.httpStatus:0;
        if(code===401)await expireManaged(d,auth);
        return {state:code===401?'expired':code===429?'limited':code===403?'denied':'offline',
          message:code===403?'服务拒绝了测试请求，请核对型号权限、账号和地区。':code===401?'授权无效，请重新连接。':code===429?'请求受限，请稍后重试。':'测试未通过，请核对网络、地址和型号。'};
      }
      if(a.op!=='save'||!Array.isArray(a.models)||!a.models.length||a.models.length>1000)throw Error('请至少选择一个可用模型。');
      if(d.rejected)throw Error('授权已失效，请重新连接。');
      if(auth.mmx){
        try{await mmxStatus(binding(d),d.controller.signal);}catch(error){
          if(error instanceof MmxError&&['expired','mismatch'].includes(error.state))await expireManaged(d,auth);
          throw error;
        }
      }
      const selected=a.models.map(m=>clean(d,m));
      if(new Set(selected.map(m=>m.model)).size!==selected.length)throw Error('型号不能重复。');
      const editing=d.previous?.info.accountId===d.info.accountId;
      const records=selected.map(m=>{
        const old=editing?d.previous?.info.profiles.find(p=>p.model===m.model):undefined;
        return {...m,id:old?.id??randomUUID(),verified:d.probes.has(fingerprint(m))||!!(old?.verified&&fingerprint(old)===fingerprint(m))};
      });
      if(!editing&&!records.some(p=>p.verified||(d.discovered&&p.source==='catalog')))throw Error('没有可核对的目录，请先确认测试至少一个型号。');
      const info:AccountInfo={...d.info,profiles:records,state:'active'};
      const check=()=>{
        const currentDraft=draft(a.attempt);
        if(editing&&currentDraft.auth!==auth)throw Error('授权已续期，请重新确认保存。');
        checkBusy(info.company,guard);
      };
      await commit(s=>{
        const entries=[...s.entries.filter(e=>e.info.company!==info.company),{info,auth}];
        const defaults={...s.defaults};
        for(const mode of ['personal','work'] as const){
          const pick=a[mode];
          if(pick===undefined)continue;
          if(pick===null){defaults[mode]=null;continue;}
          const target=records.find(p=>p.model===pick);
          if(target&&info.plan?.exhausted?.[target.model]&&defaults[mode]!==target.id)
            throw Error('该型号的套餐额度暂时不可用，请选择其他型号。');
          const chosen=target?.id ??
            profiles(o.legacy()).find(p=>'id:'+p.id===pick&&!p.locked&&companyKey(p.provider,p.baseUrl)!==info.company)?.id;
          if(!chosen)throw Error('所选主模型已变更，请重新选择。');
          defaults[mode]=chosen;
        }
        const archived=d.previous&&!editing?[...(s.archived??[]),d.previous.info]:s.archived;
        return {...s,entries,defaults,archived};
      },check);
      cancel(a.attempt);
      if(!editing&&d.previous?.auth?.mmx)await mmxLogout(binding(d.previous));
      return {account:info,message:'连接已保存'};
    }finally{d.pending=false;}
  }
  // An M Plan 200 is emitted only after a complete, validated message.
  // Other providers require separately recorded usage to prove text use.
  // HTTP 403 alone says nothing about whether an individual model is denied.
  function report(id:string,status?:number,tokens?:number,balance?:Balance){
    const e=data.entries.find(x=>x.info.profiles.some(p=>p.id===id));
    if(!e||!e.auth||inactive(e.info)||closed)return;
    if(e.auth.grant && balance && !denied.has(e.auth) && !retiring.has(e.info.accountId) &&
        balance.sampledAt >= (balances.get(e.auth)?.sampledAt ?? 0)) balances.set(e.auth,balance);
    const ok=status!==undefined&&status>=200&&status<300&&(!!tokens||!!e.auth.mmx);
    const state=ok?'active':status===401?'expired':status===429?'limited':status===undefined?'offline':undefined;
    if(e.auth.mmx&&e.info.plan&&status===429){
      const model=e.info.profiles.find(p=>p.id===id)!.model;
      void commit(s=>({...s,entries:s.entries.map(x=>{
        const p=x.info.plan;
        if(x.info.accountId!==e.info.accountId||x.auth!==e.auth||!p||inactive(x.info))return x;
        return {...x,info:{...x.info,plan:{...p,unavailable:[...new Set([...p.unavailable,model])],
          exhausted:{...p.exhausted,[model]:'额度不足或暂时受限'}}}};
      })}),undefined,true).catch(()=>{});
      return;
    }
    if(!state||(state===e.info.state&&(!ok||e.info.profiles.find(p=>p.id===id)?.verified)))return;
    void commit(s=>({...s,entries:s.entries.map(x=>x.info.accountId!==e.info.accountId?x:{...x,info:{...x.info,state,
      profiles:x.info.profiles.map(p=>p.id===id&&ok?{...p,verified:true}:p)}})}),()=>{
      const latest=current(e.info.company);
      if(!latest||latest.info.accountId!==e.info.accountId||inactive(latest.info)||latest.auth!==e.auth||!latest.auth||denied.has(latest.auth)||
         !latest.info.profiles.some(p=>p.id===id)||retiring.has(e.info.accountId))throw Error(stale);
    },true).catch(()=>{});
  }
  return {ready,snapshot,profiles,resolve,report,
    async act(a:ModelAccountAction,guard:AccountGuard=()=>false):Promise<AccountReply>{
      try{return await execute(a,guard);}catch(error){
        if(error instanceof Busy)return busy;
        if(error instanceof MmxError)return {mmx:error.state,message:mmxNotice[error.state],
          state:error.state==='expired'?'expired':error.state==='limited'?'limited':'offline'};
        throw error;
      }
    },
    async dispose(){closed=true;clearTimeout(timer);for(const id of drafts.keys())cancel(id);await writes;}
  };
}
