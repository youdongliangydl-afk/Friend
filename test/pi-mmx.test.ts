import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {createModelAccounts} from '../src/pi/model-accounts';
import {services} from '../src/pi/model-services';
import {nativeModel,streamConfiguredModel} from '../src/pi/model-config';
import {captureContext,takeContextStamp} from '../src/pi/context-capture';
import {ProviderUsage,type UsageEvent} from '../src/pi/provider-usage';
import {normalizeContext} from '@earendil-works/pi-ai/utils/transcript';

function harness(t:TestContext){
  const home=mkdtempSync(join(tmpdir(),'mmx-isolated-'));
  const bin=join(home,'.local/bin');
  const old=process.env.HOME,isolated=process.env.FRIEND_ISOLATED_TEST;
  process.env.FRIEND_ISOLATED_TEST='1';
  t.after(()=>{if(isolated===undefined)delete process.env.FRIEND_ISOLATED_TEST;else process.env.FRIEND_ISOLATED_TEST=isolated;});
  t.after(()=>{if(old===undefined)delete process.env.HOME;else process.env.HOME=old;rmSync(home,{recursive:true,force:true});});
  process.env.HOME=home;
  assert.equal(homedir(),home);
  mkdirSync(bin,{recursive:true});
  const tool=join(bin,'mmx');
  copyFileSync('test/fixtures/pi-mmx.cjs',tool);
  chmodSync(tool,0o700);
  const setup=(opts:object)=>writeFileSync(join(bin,'scenario.json'),JSON.stringify(opts));
  setup({});
  const calls=()=>existsSync(join(bin,'calls.jsonl'))?readFileSync(join(bin,'calls.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s) as {operation:string;region:string;tty:boolean}):[];
  const vault=new Map<string,string>();
  const dir=join(home,'settings');
  const create=()=>createModelAccounts({dir,proxy:()=>'',changed:()=>{},legacy:()=>[],withAccess:async fn=>fn(),
    open:async()=>assert.fail(),directory:async()=>assert.fail(),probe:async()=>assert.fail(),
    safeStorage:{
      isAsyncEncryptionAvailable:async()=>true,
      encryptStringAsync:async text=>{const key=randomBytes(16);vault.set(key.toString('hex'),text);return key;},
      decryptStringAsync:async key=>({result:vault.get(key.toString('hex'))!,shouldReEncrypt:false}),
    }});
  const account=create();
  t.after(()=>account.dispose());
  const route=(international=false)=>({...services.find(s=>s.id==='minimax')!.routes[Number(international)],label:'MiniMax'});
  const begin=(attempt='a',replace?:string,international=false)=>account.act({type:'account',op:'begin',attempt,route:route(international),method:'mmx',replace});
  const save=(attempt='a')=>account.act({type:'account',op:'save',attempt,models:[{model:'MiniMax-M4'},{model:'DeepSeek-Flash'}],personal:'DeepSeek-Flash',work:'MiniMax-M4'});
  return {dir,bin,setup,calls,account,begin,save,create,route};
}

test('isolated CLI, two modes, new credentials roll back, actual Pi telemetry and disconnection',async t=>{
  const {account,setup,calls,begin,save,create}=harness(t);
  assert.equal((await account.act({type:'account',op:'mmx-check'})).mmx,'ready');
  assert.deepEqual(calls(),[]);
  const login=await begin();
  assert.equal(login.account?.method,'mmx',login.message);
  assert.deepEqual(login.account.plan?.hints,['MiniMax-M4']);
  assert.equal(login.catalog?.length,3);
  assert.equal(calls()[0].tty,true);
  assert.equal(account.snapshot().services.length,0);
  const a=(await save()).account!;
  assert.equal(a.company,'minimax');assert.equal(a.profiles[0].verified,false);
  assert.deepEqual(account.snapshot().defaults,{work:a.profiles[0].id,personal:a.profiles[1].id});
  assert.equal(calls().some(a=>a.operation==='text chat'),false);
  setup({cancel:true});
  assert.equal((await begin('b',a.accountId,true)).mmx,'cancelled');
  assert.equal(account.snapshot().services[0].accountId,a.accountId);
  setup({});
  const config=account.resolve(a.profiles[0].id)!;
  const {model}=nativeModel(config);
  const context=normalizeContext({messages:[{role:'user',content:'local',timestamp:0}]});
  const capture=captureContext(model,context,undefined,'s');
  const events:UsageEvent[]=[];
  const usage=new ProviderUsage(e=>events.push(e));
  usage.bind({id:'x',inputRevision:1,inputOperation:'op',mmxInteractive:true});
  const opts=capture.options({apiKey:config.apiKey,maxRetries:0,fetch:async()=>assert.fail('HTTP fallback')});
  await assert.rejects(streamConfiguredModel(model,context,opts,undefined,undefined,usage.stream('advisor'),undefined,config.mmx),/主动/);
  await assert.rejects(streamConfiguredModel(model,context,opts,undefined,undefined,usage.stream('compression'),undefined,config.mmx),/主动/);
  await assert.rejects(streamConfiguredModel(model,context,opts),/主动/);
  const stream=await streamConfiguredModel(model,context,opts,undefined,undefined,usage.stream(),undefined,config.mmx);
  const result=await stream.result();
  assert.equal(result.stopReason,'stop',result.errorMessage);
  assert.ok(result.content.some(x=>x.type==='text'&&x.text.length));
  capture.finish(result);
  assert.equal(takeContextStamp(result)?.receipt?.total,108);
  const e=events.at(-1);
  assert.equal(e?.phase,'finish');assert.equal(e.tokens,108);
  assert.equal(calls().filter(a=>a.operation==='text chat').length,1);
  account.report(a.profiles[0].id,e.httpStatus,e.tokens);
  await account.dispose();
  const next=create();t.after(()=>next.dispose());await next.ready;
  const restored=next.snapshot().services[0];
  assert.equal(restored.state,'active');assert.equal(restored.profiles[0].verified,true);assert.equal(restored.profiles[1].verified,false);
  assert.ok(!JSON.stringify(next.snapshot()).includes('fixture'));
  await next.act({type:'account',op:'disconnect',accountId:a.accountId,confirmed:true});
  assert.throws(()=>next.resolve(a.profiles[0].id));
  assert.equal(calls().at(-1)?.operation,'auth logout');
});

test('CLI failures, wrong region, unsupported plan and unresolved quota cannot activate',async t=>{
  const {account,setup,begin,calls}=harness(t);
  for(const [i,[opts,state]] of ([
    [{version:'1.0.1'},'legacy'],[{method:'api-key'},'expired'],[{status:{region:'global'}},'mismatch'],
    [{quota:{active:false}},'inactive'],[{quota:{}},'unknown'],[{quotaError:5},'timeout'],[{quotaError:4},'limited'],
  ] as const).entries()){
    setup(opts);
    assert.equal((await begin('test'+i)).mmx,state);
    assert.equal(account.snapshot().services.length,0);
  }
  assert.equal(calls().some(a=>a.operation==='text chat'),false);
});

test('general quota restrictions survive restart and refresh without discarding either mode binding',async t=>{
  for(const region of ['cn','global']){
    const {account,setup,begin,save,create,calls}=harness(t);
    const quota=(n:number)=>setup({status:{account:null},quota:{model_remains:[{model_name:'general',current_interval_status:1,current_weekly_status:n}]}});
    quota(1);const r=await begin('a',undefined,region==='global');assert.ok(r.account?.plan?.general);
    const a=(await save()).account!;
    quota(2);
    await account.act({type:'account',op:'manage',attempt:'manage',accountId:a.accountId});
    await account.act({type:'account',op:'catalog',attempt:'manage'});
    for(const p of a.profiles)assert.throws(()=>account.resolve(p.id),/本周/);
    const before=account.snapshot().defaults;
    await account.dispose();
    const restored=create();await restored.ready;t.after(()=>restored.dispose());
    for(const p of a.profiles)assert.throws(()=>restored.resolve(p.id),/本周/);
    quota(3);
    await restored.act({type:'account',op:'manage',attempt:'again',accountId:a.accountId});
    await restored.act({type:'account',op:'catalog',attempt:'again'});
    assert.deepEqual(restored.snapshot().defaults,before);
    for(const p of a.profiles)assert.equal(restored.resolve(p.id)?.model,p.model);
    assert.equal(calls().some(c=>c.operation==='text chat'),false);
    await restored.dispose();
  }
});
