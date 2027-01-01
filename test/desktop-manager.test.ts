import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { fixture } from './evolution-fixture';
import type { DoroMac, DesktopRuntime } from '../src/pi/doro-mac';
import type { nativeWindow } from '../src/pi/doro-native';
import { freefallRevision } from '../src/pi/freefall';
import { companionModelRoute } from '../src/pi/companion-model';

const target = { bundleId:'com.apple.calculator', pid:85, window:'local-window', title:'算术' };
const initial = '用计算器算一下，210份材料，每份36元，一共多少钱？';

function isolated(t: TestContext) {
  const f = fixture(t);
  const { manager, owner, host } = f;
  const config = { model:'stub', modelProfileId:'stub', baseUrl:'http://127.0.0.1:7998/v1', apiKey:'synthetic-only' };
  const grants = { context:true, vision:true };
  Reflect.set(host.config, 'model', () => config);
  host.companionAllows = (_s, _profile, classes) =>
    (!classes.includes('context') || grants.context) && (!classes.includes('vision') || grants.vision);
  const calls: Parameters<DoroMac['personal']>[] = [];
  let reply: unknown = {};
  let reading: number | undefined;
  // No native helper, microphone, live screen or model request.
  const personal: DoroMac['personal'] = async (...args) => {
    calls.push(args);
    if (reading !== undefined) args[10]?.verified?.({...target, value:reading});
    return reply;
  };
  Reflect.set(manager.mac, 'personal', personal);
  const speak = (text:string, args:Record<string,unknown>, closing=false) => {
    const requestId = 'voice-' + randomUUID();
    manager.voiceInput({ownerId:owner.id,requestId,text:'【语音转写】'+text,reference:{},closing,intent:{kind:'task',route:'desktop',args}});
    f.consume(owner.id);
    return requestId;
  };
  function runtime(): DesktopRuntime {
    const value = calls.at(-1)?.[10];
    assert.ok(value);
    return value;
  }
  return { ...f, speak, runtime, calls, config, grants,
    reply(value:unknown) { reply = value; },
    display(value?:number) { reading = value; },
  };
}

test('a verified desktop turn binds the original amount, actual display, task and model, not model-supplied prose', async t => {
  const f = isolated(t);
  const owner = f.owner.id;
  const first = f.speak(initial,{operation:'calculate',app:'计算器',calculation:{left:210,right:36,operator:'×',unit:'元'}});
  await assert.rejects(f.call('task_create',{ title:'unrelated', goal:'run' }));
  f.display(7560);
  await f.call('mac_calculate',target);
  assert.equal(f.runtime().taskId,first);
  assert.equal(f.runtime().model?.id, companionModelRoute(f.config,'stub'));
  assert.equal(f.runtime().model?.images,true);
  assert.match(f.sent[0].command.context!,/mac_calculate/);
  assert.doesNotMatch(f.sent[0].command.context!,/synthetic-only|127\.0\.0\.1/);
  f.finish(owner,'这里故意写了一个不真实的金额 444。');
  const second = f.speak('那六组平摊呢？',{operation:'calculate',followup:true,calculation:{left:'total',operator:'÷',right:6,share:'组'}});
  const details = f.host.desktopContext?.(f.owner,second);
  assert.deepEqual(details?.classes,['apps','context']);
  assert.match(details!.text,/7560÷6/);
  assert.doesNotMatch(details!.text,/local-window|444|synthetic-only/);
  f.display(1260);
  await f.call('mac_calculate',target);
  assert.equal(f.calls.at(-1)![2], '【语音转写】那六组平摊呢？');
  assert.deepEqual(f.runtime().voicePlan?.calculation,{left:7560,operator:'÷',right:6,split:true,expected:1260});
  assert.deepEqual(f.runtime().expectedTarget,{...target, display:'7560'});
  assert.equal(f.runtime().taskId,first);
  assert.equal(details?.current?.(),true);
  f.finish();
  assert.equal(details?.current?.(),false);

  f.display();
  const note = f.speak('把这两个数记到「招待会」的预算备忘录里，再给同事拟一条消息，先别发。',{
    operation:'note',note:{action:'append',folder:'招待会',title:'预算备忘录'},draft:{op:'draft',channel:'lark'}});
  const detailsForNote = f.host.desktopContext!(f.owner,note)!.text;
  const data = JSON.parse(detailsForNote.slice(detailsForNote.indexOf('{')));
  const { how: _how, ...args } = data.note;
  assert.match(args.text,/7,560/);
  assert.match(args.text,/1,260/);
  await assert.rejects(f.call('mac_note',{...args, text:'wrong'}));
  await assert.rejects(f.call('task_create',{title:'代发',goal:'代发'}));
  assert.equal(args.action,'check');
  const path = {title:args.title,folder:args.folder};
  f.reply({ok:false,state:'choose',candidates:[{...path,account:'我的 Mac'},{...path,account:'iCloud'}]});
  await f.call('mac_note',{ ...args,bundleId:'com.apple.Notes' });
  assert.deepEqual(f.runtime().note,args);
  f.finish();
  f.speak('选我的 Mac 那份。',{operation:'note',followup:true,note:{action:'append',account:'我的 Mac'}});
  const append = {...args,bundleId:'com.apple.Notes',account:'我的 Mac',action:'append'};
  f.reply({ok:false,state:'unknown',verified:false});
  await f.call('mac_note',append);
  assert.equal(f.runtime().note?.action,'append');
  f.finish();
  f.speak('请再来一次。',{operation:'note',followup:true,note:{action:'check'}});
  await assert.rejects(f.call('mac_note',append));
  await f.call('mac_note',{...append,action:'check'});
  assert.equal(f.runtime().note?.action,'check');
});

test('revoking perception only blocks visual submission, not an unrelated authorized controls turn', async t => {
  const f = isolated(t);
  const owner = f.owner.id;
  const id = f.speak('在计算器点击数字7',{operation:'operate',app:'计算器',steps:[{kind:'click',input:'7'}]});
  await f.call('mac_inspect',{bundleId:target.bundleId});
  assert.deepEqual(f.manager.screenModel(owner),{label:'stub',destination:'local',vision:true,granted:true,readable:true});
  const control = f.calls[0][7], model = f.runtime().model!;
  assert.equal(control(),true);
  assert.equal(model.valid(),true);
  f.grants.vision = false;
  assert.equal(model.valid(),false);
  assert.equal(control(),true);
  f.manager.invalidatePerception(owner);
  f.grants.vision = true;
  assert.equal(model.valid(),false);
  assert.equal(control(),true);
  await f.call('mac_input',{action:'click'});
  f.manager.endVoiceDesktop(owner,new Set([id]));
  assert.equal(control(),false);
  await assert.rejects(f.call('mac_input',{action:'click'}));
  assert.equal(f.calls.length,2);
});

test('screen reads require the exact runtime model, live grants and a current Personal turn', async t => {
  const f = isolated(t);
  const owner = f.owner.id;
  f.speak('看看屏幕上这份报价含税吗？',{operation:'read',quote:true});
  f.reply({perceptionTicket:'ticket-1'});
  const result = await f.call('mac_inspect');
  assert.deepEqual(result,{macAction:'mac_inspect',result:{perceptionTicket:'ticket-1'}});
  const model = f.runtime().model!;
  assert.equal(model.valid(),true);
  f.config.baseUrl = 'https://models.example.invalid/v1';
  assert.equal(f.manager.screenModel(owner).destination,'remote');
  assert.equal(model.valid(),false);
  await assert.rejects(f.call('mac_screenshot',target));
  f.finish();
  f.speak('看看当前窗口的报价。',{operation:'read',quote:true});
  await f.call('mac_inspect');
  f.manager.invalidatePerception(owner);
  await assert.rejects(f.call('mac_screenshot',target));
  assert.equal(f.calls.length,2);
  f.finish();
  f.speak('看看屏幕上这份报价。',{operation:'read',quote:true},true);
  await assert.rejects(f.call('mac_inspect'));
  f.finish();
  f.user('消息里只留每组的数，客气一点。');
  assert.equal(f.host.draftOnly?.(f.owner),true);
  await assert.rejects(f.call('mac_note',{}));
  await assert.rejects(f.call('task_create',{title:'代发',goal:'代发'}));
  assert.equal(f.calls.length,2);
});

async function readingFixture(t: TestContext) {
  const f = isolated(t);
  const api = { window:'document-1', amount:35, reads:0, calls:[] as string[] };
  const route = companionModelRoute(f.config,'stub');
  const ax: typeof nativeWindow = async (action, _args, signal) => {
    signal.throwIfAborted();
    api.calls.push(action);
    if (action === 'status') return {accessibility:true,screenCapture:true};
    const geometry = {window:api.window,pid:318,bundleId:'test.synthetic',app:'示例',frontmost:true,
      title:'仅本机核对标题', bounds:{width:650,height:360}};
    if (action === 'freefallTarget') return geometry;
    if (action === 'inspect') {
      api.reads++;
      return {...geometry,elements:[
        {role:'AXStaticText',value:'材料A '+api.amount+'元'},
        {role:'AXStaticText',value:'材料B 120元'},
        {role:'AXTextArea',value:'不可交接 77元'},
      ]};
    }
    throw Error('Unexpected native call ' + action);
  };
  // Restore the full Host adapter but keep all native operations in memory.
  Reflect.deleteProperty(f.manager.mac,'personal');
  Reflect.set(f.manager.mac,'ax',ax);
  const owner = f.owner.id;
  await f.manager.mac.settings({ownerId:owner,action:'save',patch:{screenPerception:true}});
  const read = async (text: string, followup = false) => {
    const id = f.speak(text,{operation:'read',quote:true,followup});
    const info = await f.call('mac_inspect');
    assert.ok('result' in info);
    const data = info.result as {perceptionTicket:string;elements:unknown[]};
    assert.ok(data.perceptionTicket);
    const dispatch = () => f.host.perceptionDispatch!(owner,id,route,[data.perceptionTicket]);
    return { data, dispatch };
  };
  return { ...f, api, read };
}

test('a follow-up revisits the original window and never relies on its earlier price',async t => {
  const f = await readingFixture(t);
  const original = await f.read('请看看当前窗口报价的详细内容。');
  assert.equal(await original.dispatch(),true);
  assert.equal(await original.dispatch(),false);
  f.finish();
  f.api.amount = 61;
  const next = await f.read('这次呢？',true);
  assert.equal(await next.dispatch(),true);
  assert.match(JSON.stringify(next.data.elements),/材料A 61元/);
  assert.equal(f.api.reads,2);
  assert.ok(!f.api.calls.includes('screenshot'));
  f.finish();
  f.api.window = 'document-2';
  await assert.rejects(f.read('现在呢？',true),/窗口|目标/);
  assert.equal(f.api.reads,2);
});

test('a local screen observation without a checked ticket never authorizes Work',async t=>{
  const f = await readingFixture(t);
  const original = await f.read('看看当前窗口报价。');
  f.finish();
  assert.equal(await original.dispatch(),false);
  f.speak('把报价整理成明细，做好告诉我。',{operation:'quoteWork'});
  await assert.rejects(f.call('task_create',{title:'整理',goal:'发给后台'}));
  assert.equal(f.records.size,0);
});

test('quote handoff has original rows only, separate model scope, no desktop tools and no dependency on the active call',async t => {
  const f = await readingFixture(t);
  const owner = f.owner.id;
  const read = await f.read('请看看当前窗口报价的详细内容。');
  assert.equal(await read.dispatch(),true);
  f.finish();
  const id = f.speak('把报价整理成明细，做好告诉我。',{operation:'quoteWork'});
  await f.call('task_create',{title:'不可信标题',goal:'附带窗口凭证和其他对话'});
  const [task] = f.records.values();
  assert.ok(task?.quoteWork && task.noTerminal);
  const work = f.host.catalog.get(task.sessionId);
  const cmd = f.sent.find(s => s.sid === work.id)!.command;
  const rows = f.host.desktopContext?.(work,cmd.id);
  assert.ok(rows && rows.current?.());
  assert.match(rows.text,/材料A 35元/);
  assert.match(rows.text,/材料B 120元/);
  assert.doesNotMatch(rows.text,/77元|ticket-only|窗口凭证|不可信标题/);
  assert.doesNotMatch(JSON.stringify(cmd),/材料A|窗口凭证|不可信标题|ticket-only/);
  assert.deepEqual(rows.classes,['apps','context']);
  assert.throws(()=>f.host.desktopContext?.(work,randomUUID()));
  assert.equal(f.host.extension.tools?.(work).some(tool=>tool.name.startsWith('mac_')),false);
  for (const name of ['mac_note','mac_calculate'])
    assert.equal(f.host.extension.tools?.(f.owner).some(tool=>tool.name===name),true);
  f.manager.endVoiceDesktop(owner,new Set([id]));
  assert.equal(rows.current?.(),true);
  f.manager.invalidatePerception(owner);
  assert.equal(rows.current?.(),false);
  assert.throws(()=>f.host.desktopContext?.(work,cmd.id));
});

test('a quote cannot be delegated with fabricated rows or handed over to a different model',async t=>{
  const f=isolated(t);
  f.user('把报价整理成明细，做好告诉我。');
  await assert.rejects(f.call('task_create',{title:'整理',goal:'假行 55元'}),/条目/);
  assert.equal(f.records.size,0);
  f.finish();
  f.user('把下面的报价整理成明细\n物资 32元');
  await assert.rejects(f.call('task_create',{title:'整理',goal:'整理',profileId:'other'}),/模型/);
  assert.equal(f.records.size,0);
});

test('a sensitive scene name depends on the live setting, never implying permission for a protected action', async t=>{
  const f=isolated(t);
  const ownerId = f.owner.id;
  const mac = f.manager.mac;
  // Exercise the real admission/permission boundary, not the transcript.
  Reflect.deleteProperty(mac,'personal');
  const app = {name:'资料应用',bundleId:'org.example.files',pid:126,running:true};
  const target = {...app,window:'one',title:'登录页'};
  let inspected = 0;
  let posted = 0;
  let protectedReads = 0;
  const ax: typeof nativeWindow = async (action,args) => {
    if (action === 'status') return {accessibility:true,inputPosting:true,inputMonitoring:true,
      freefall:{native:true,ready:true,revision:freefallRevision}};
    if (action === 'apps') return {apps:[app]};
    if (action === 'focus') return app;
    if (action === 'freefallTarget') {
      if (!args.allowSensitive) {
        protectedReads++;
        return {freefallPrivacy:'protected'};
      }
      return target;
    }
    if (action === 'inspect') {
      assert.equal(args.allowSensitive,true);
      inspected++;
      return {...target,foregroundIdentity:true,elements:[{id:'help',label:'帮助',canPress:true,x:10,y:15}]};
    }
    if (action === 'foregroundInput') posted++;
    throw Error('unexpected native call '+action);
  };
  Reflect.set(mac,'ax',ax);
  const allow = (allowSensitive:boolean) => mac.settings({ownerId,action:'save',patch:{allowSensitive,control:'interact',foreground:true}});
  const text = '在资料应用的登录页点击帮助。';
  const help = {operation:'operate',app:app.name,steps:[{kind:'click',input:'帮助'}]};
  const inspect = () => f.call('mac_inspect',{bundleId:app.bundleId});
  await allow(false);
  f.speak(text,help);
  await assert.rejects(inspect(),/受保护/);
  assert.equal(protectedReads,1);
  assert.equal(inspected,0);
  f.finish();
  await allow(true);
  f.speak(text,help);
  const pending = inspect();
  void pending.catch(()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  const review = mac.freefall.view(ownerId);
  assert.equal(review?.phase,'confirm');
  await mac.settings({ownerId,action:'freefallAllow',token:review?.token});
  await pending;
  assert.equal(inspected,1);
  await allow(false);
  await assert.rejects(f.call('mac_input',{action:'click',pid:app.pid,window:target.window,x:10,y:15}));
  f.finish();
  await allow(true);
  assert.throws(()=>f.speak('在登录页填写密码。',{operation:'operate',app:'登录页',steps:[{kind:'type',input:'密码'}]}));
  assert.throws(()=>f.speak('在登录页发送验证码。',{operation:'operate',app:'登录页',steps:[{kind:'type',input:'验证码'}]}));
  assert.equal(inspected,1);
  assert.equal(posted,0);
});
