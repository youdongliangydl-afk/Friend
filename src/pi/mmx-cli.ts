import {spawn} from 'node:child_process';
import {accessSync,closeSync,constants,lstatSync,mkdirSync,openSync,unlinkSync,writeSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {mmxModels,mmxNotice,type MmxPlan,type MmxRegion,type MmxStatus} from './mmx-contract';
import type {CatalogItem} from './model-catalog';

export type MmxBinding={dir:string;region:MmxRegion;subject?:string};
export class MmxError extends Error {
  constructor(readonly state:MmxStatus){super(mmxNotice[state]);}
}
type Dict=Record<string,unknown>;
const obj=(value:unknown):Dict=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Dict:{};
export function mmxBinding(root:string,id:string,region:MmxRegion,subject?:string):MmxBinding {
  if(!/^[a-f0-9-]{36}$/.test(id)||!['cn','global'].includes(region))throw new MmxError('mismatch');
  return {dir:join(root,'mmx',id),region,subject};
}
function binary(){
  const local=join(homedir(),'.local/bin/mmx');
  const candidates=process.env.FRIEND_ISOLATED_TEST==='1'?[local]:['/opt/homebrew/bin/mmx','/usr/local/bin/mmx',local];
  for(const path of candidates){
    try{accessSync(path,constants.X_OK);return path;}catch{ /* check next installation */ }
  }
  throw new MmxError('missing');
}
function options(file:string,dir:string){
  // Never inherit a shell's API key, proxy, Node options or another tool's auth directory.
  mkdirSync(dir,{recursive:true,mode:0o700});
  for(const name of [dir,dirname(dir)])if(lstatSync(name).isSymbolicLink())throw new MmxError('mismatch');
  return {cwd:dir,env:{HOME:dir,MMX_CONFIG_DIR:dir,TMPDIR:dir,
    PATH:[dirname(file),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].join(':'),LANG:'en_US.UTF-8',NO_COLOR:'1'}};
}
// The CLI reads /dev/stdin synchronously. A nonblocking Node pipe can return
// EAGAIN for long turns. Unlink the empty descriptor before writing any text.
function inputFile(dir:string,body:unknown[]){
  const path=join(dir,'.input-'+randomUUID());
  const fd=openSync(path,'wx+',0o600);
  try{
    unlinkSync(path);
    const data=Buffer.from(JSON.stringify(body));
    for(let pos=0;pos<data.length;){
      const n=writeSync(fd,data,pos,data.length-pos,pos);
      if(!n)throw new MmxError('offline');
      pos+=n;
    }
    return fd;
  }catch(e){closeSync(fd);throw e;}
}
async function run(b:MmxBinding,args:string[],signal?:AbortSignal,body?:unknown[]):Promise<Dict>{
  if(signal?.aborted)throw new MmxError('cancelled');
  const file=binary(),opts=options(file,b.dir);
  const version=args[0]==='--version';
  const input=body?inputFile(b.dir,body):undefined;
  try{
    return await new Promise<Dict>((resolve,reject)=>{
      const child=spawn(file,version?args:[...args,'--region='+b.region,'--output','json','--non-interactive','--no-color'],
        {...opts,stdio:[input??'ignore','pipe','pipe'],shell:false});
      let issue:MmxStatus|undefined,output='',error='';
      const stop=(state:MmxStatus)=>{issue=state;child.kill('SIGKILL');};
      const cancel=()=>stop('cancelled');
      signal?.addEventListener('abort',cancel,{once:true});
      const timeout=setTimeout(()=>stop('timeout'),body?90000:15000);
      child.stdout!.setEncoding('utf8').on('data',(s:string)=>{
        if(output.length+s.length>8*1024*1024)stop('offline');else output+=s;
      });
      child.stderr!.setEncoding('utf8').on('data',(s:string)=>{if(error.length<8192)error+=s;});
      child.once('error',()=>{issue='missing';});
      child.once('close',code=>{
        clearTimeout(timeout);signal?.removeEventListener('abort',cancel);
        if(issue)return reject(new MmxError(issue));
        if(version){
          if(code!==0||!/^(?:mmx )?1\.0\.(?:1[6-9]|[2-9]\d|\d{3,})\s*$/.test(output))
            return reject(new MmxError('legacy'));
          return resolve({});
        }
        let result:Dict={};
        try{result=obj(JSON.parse(output||error));}catch{ /* CLI failure is never copied into diagnostics */ }
        if(code!==0||result.error){
          const n=obj(result.error).code??code;
          const hint=String(obj(result.error).message??'');
          const reason=/not available on your current|not permitted|not supported/i.test(hint)?'denied':
            /time[ -]?out|timed out/i.test(hint)?'timeout':n===3?'expired':n===5?'timeout':n===4?'limited':n===2?'legacy':'offline';
          return reject(new MmxError(reason));
        }
        resolve(result);
      });
    });
  }catch(e){throw e instanceof MmxError?e:new MmxError('offline');}
  finally{if(input!==undefined)closeSync(input);}
}
export async function mmxCheck(b:MmxBinding,signal?:AbortSignal){await run(b,['--version'],signal);}
export async function mmxLogin(b:MmxBinding,signal:AbortSignal,show:(code:string)=>void){
  await mmxCheck(b,signal);
  const {spawnPty}=await import('./pty-loader.cjs');
  if(signal.aborted)throw new MmxError('cancelled');
  const file=binary();
  // 1.0.16 requires both stdin and stdout to be terminals even with --recommend.
  await new Promise<void>((resolve,reject)=>{
    const pty=spawnPty(file,['auth','login','--recommend','--region='+b.region,'--no-color'],
      {...options(file,b.dir),name:'xterm',cols:160,rows:24});
    let tail='',issue:MmxStatus|undefined;
    const stop=(s:MmxStatus)=>{issue=s;pty.kill('SIGKILL');};
    const timer=setTimeout(()=>stop('timeout'),300000);
    const cancel=()=>stop('cancelled');
    signal.addEventListener('abort',cancel,{once:true});
    pty.onData(chunk=>{
      tail=(tail+chunk).slice(-2048);
      const value=tail.match(/(?:^|[\r\n])Code:\s*([A-Za-z0-9-]{4,32})[ \r\n]/)?.[1];
      if(value&&!issue){show(value);tail='';}
      if(/authorization denied|access_denied|cancelled/i.test(tail))issue='cancelled';
      else if(/expired|timed out/i.test(tail))issue='timeout';
    });
    pty.onExit(({exitCode,signal:signaled})=>{
      clearTimeout(timer);signal.removeEventListener('abort',cancel);
      tail='';show('');
      if(issue||exitCode||signaled)reject(new MmxError(issue??(exitCode===3?'cancelled':exitCode===5?'timeout':'offline')));else resolve();
    });
  });
}
export async function mmxStatus(b:MmxBinding,signal?:AbortSignal){
  const status=await run(b,['auth','status'],signal);
  if(status.authenticated===false||(status.method==='api-key'||status.method==='api_key'))throw new MmxError('expired');
  if(status.method!=='oauth'||typeof status.source!=='string'||!status.source)throw new MmxError('unknown');
  const expiry=status.token_expires??status.expires_at;
  if(typeof expiry==='number'&&(expiry<1e11?expiry*1000:expiry)<=Date.now())throw new MmxError('expired');
  if(status.region!==undefined&&status.region!==b.region)throw new MmxError('mismatch');
  const id=typeof status.account==='string'?createHash('sha256').update(status.account).digest('hex'):undefined;
  if(b.subject&&b.subject!==id)throw new MmxError('mismatch');
  return id;
}
export function mmxCatalog(region:MmxRegion,q:Dict):{plan:MmxPlan;catalog:CatalogItem[]}{
  if(q.region!==undefined&&q.region!==region)throw new MmxError('mismatch');
  const listed=Array.isArray(q.model_remains)?q.model_remains.map(obj):[];
  if(q.active===false||q.plan_active===false||['inactive','expired','cancelled'].includes(String(q.plan_status)))
    throw new MmxError('inactive');
  if((q.base_resp&&obj(q.base_resp).status_code!==0)||(!listed.length&&q.plan_active!==true&&q.plan_status!=='active'))
    throw new MmxError('unknown');
  const pool=listed.filter(item=>item.model_name==='general');
  const valid=(v:unknown)=>v===1||v===2||v===3;
  const general=pool.length===1&&valid(pool[0].current_interval_status)&&valid(pool[0].current_weekly_status);
  const weekly=pool.some(item=>item.current_weekly_status===2);
  const interval=pool.some(item=>item.current_interval_status===2);
  const hints:string[]=[],unavailable:string[]=[];
  const exhausted:Record<string,string>={};
  const catalog=mmxModels.map(id=>{
    const rows=listed.filter(r=>r.model_name===id);
    if(rows.length)hints.push(id);
    const denied=rows.some(r=>r.has_access===false||r.available===false);
    // The usage count has meant both remaining and spent. Only the explicit
    // period flags determine exhaustion (2 exhausted, 3 unlimited).
    const periods=[];
    // Both regions use a shared pool. Among these three models only
    // M3.1 Flash also draws on the five-hour quota. Never infer a tier.
    if(interval&&id==='MiniMax-M3.1-Flash')periods.push('5 小时');
    else if(rows.some(r=>r.current_interval_status===2))periods.push('当前时段');
    if(weekly||rows.some(r=>r.current_weekly_status===2))periods.push('本周');
    if(periods.length)exhausted[id]=periods.join('及')+'额度已用尽';
    if(denied||periods.length)unavailable.push(id);
    return {id,contextWindow:1_000_000,supportsImages:false,denied};
  });
  return {plan:{region,hints,unavailable,exhausted,general},catalog};
}
import { miniMaxBalance } from './subscription';
export async function mmxInspect(b:MmxBinding,signal?:AbortSignal){
  await mmxCheck(b,signal);
  const subject=await mmxStatus(b,signal);
  const q=await run(b,['quota','show'],signal);
  return {...mmxCatalog(b.region,q),subject,balance:miniMaxBalance(q.model_remains)};
}
export async function mmxLogout(b:MmxBinding){
  try{await run(b,['auth','logout','--yes']);return true;}catch{return false;}
}
export async function mmxRequest(b:MmxBinding,model:string,input:{messages:unknown[];tools:string[];maxTokens:number},signal?:AbortSignal){
  if(!mmxModels.some(m=>m===model))throw new MmxError('denied');
  await mmxCheck(b,signal);
  await mmxStatus(b,signal);
  return run(b,['text','chat','--model',model,'--messages-file','-','--max-tokens',String(input.maxTokens),
    ...input.tools.flatMap(tool=>['--tool',tool])],signal,input.messages);
}
