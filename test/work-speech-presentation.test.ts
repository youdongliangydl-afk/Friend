import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, QueueItem, Session, Settings } from '../src/pi/shared';
import { endedWithCheck, ownsQueuedCall } from '../src/pi/renderer/voice-review';
import type { WorkCall } from '../src/pi/renderer/useWorkCall';
import { WorkVoicePicker } from '../src/pi/renderer/WorkVoicePicker';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format:'module',source:'',shortCircuit:true } : next(url,context);
  },
});
const { Composer } = await import('../src/pi/renderer/Composer').finally(()=>styles.deregister());
const globals = ['document','localStorage'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)] as const);
Object.defineProperty(globalThis,'document',{configurable:true,value:{hidden:true}});
Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null}});
after(()=>{
  for (const [key,descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis,key,descriptor);
    else Reflect.deleteProperty(globalThis,key);
  }
});

const session: Session = {
  id:'work',title:'调节页面布局',kind:'chat',workspace:'/project/界面',
  profileId:'profile',model:'local',status:'running',pinned:false,archived:false,created:1,updated:2,permission:'ask',
};
const settings: Settings = {
  profiles:[{id:'profile',model:session.model,active:true,locked:false,baseUrl:''}],
  defaultMode:'steer',permission:'ask',webConfigured:false,webProvider:'',
};
const noop=()=>{};
const id='work-voice-'+randomUUID();
const row:QueueItem={id,text:'【语音转写】保留原色，只改变字号',mode:'steer',status:'queued',attachments:[]};
const target={callId:'call',sessionId:session.id,workspace:session.workspace};
const call={...target,scope:'conversation' as const,since:123};
const signal={...target,type:'state' as const,mode:'listening' as const,label:'正在听'};
const receipt={...target,type:'receipt' as const,turnId:'turn',status:'queued' as const,requestId:id};

function model(patch: Partial<WorkCall>): WorkCall {
  return {session,call,signal,receipt,posting:false,unconfirmed:[],...patch} as WorkCall;
}

function compose(voice:WorkCall,queue:QueueItem[]=[],messages:Message[]=[],draft='这份草稿单独保留') {
  return render(h(Composer,{
    workCall:voice,
    view:{session:voice.session,queue,messages,pending:[],delta:'',tools:[]},
    compactWork:true,settings,draft,attachments:[],setDraft:noop,setAttachments:noop,
    act:async()=>({}),focusVersion:0,onQuoteChange:noop,onSettings:noop,onSend:async()=>{},
  }));
}

test('running voice picker opens two choices and explains consent at the start action',()=>{
  const pick=(busy:boolean,disabled:boolean)=>render(h(WorkVoicePicker,{busy,disabled,open:true,
    toggle:()=>assert.fail(),choose:()=>assert.fail()}));
  const open=pick(true,false);
  assert.match(open,/aria-expanded="true".*pi-voice-options.*持续通话.*口述一次调整/s);
  assert.doesNotMatch(open,/切换会话将挂断|确认后发送|<hr/);
  const prompt = (consent: 'conversation' | 'steer') =>
    compose(model({consent,call:undefined,signal:undefined,receipt:undefined}));
  assert.match(prompt('conversation'), /持续通话.*提问发给当前模型 · 切换会话将挂断.*取消.*开始通话/s);
  assert.match(prompt('steer'), /口述一次调整.*确认后发送.*取消.*开始口述/s);
  assert.doesNotMatch(open,/pi-workmode-popover|开始通话|开始口述|停止当前执行/);
  assert.doesNotMatch(pick(false,false),/pi-voice-options|口述一次调整/);
  assert.doesNotMatch(pick(true,true),/pi-voice-options/);
});

test('expired dictation leaves one dismissible notice and the editable draft, without starting capture',()=>{
  const ended=model({session:{...session,status:'idle'},call:undefined,receipt:undefined,signal:undefined,notice:{kind:'expired'}});
  const check:Message={role:'tool',id:'test',at:4,text:'ok',tool:'run_tests',outcome:'ok'};
  const html=compose(ended,[],[check]);
  assert.match(html,/wf-expired.*本轮检查已结束 · 未收音.*关闭语音提示.*<textarea.*这份草稿单独保留/s);
  assert.doesNotMatch(html,/开始口述|开始通话|wf-level|正在听|口述一次调整/);
  const noDraft=compose(ended,[],[],'');
  assert.match(noDraft,/本轮任务已结束/);
  assert.doesNotMatch(noDraft,/下面的草稿已保留/);
  assert.equal(endedWithCheck([{...check,running:true}]),false);
  assert.equal(endedWithCheck([check,{role:'user',id:'later',at:5,text:'再来一轮'}]),false);
});

test('one-shot review owns the original instruction and its scope without a duplicate call or primary button',()=>{
  const review={turnId:'r',text:'保留原色，只改变字号',highlights:['只改变字号']};
  const voice=model({call:{...call,scope:'steer'},review,signal:{...signal,mode:'waiting'},receipt:undefined});
  const html=compose(voice);
  assert.match(html,/语音调整.*界面 \/ 调节页面布局.*保留原色，<mark>只改变字号<\/mark>.*编辑.*放弃口述.*发送调整/s);
  assert.doesNotMatch(html,/未发送|草稿和附件单独保留|wf-call|wf-level|pi-send-button|pi-stop-button|挂断/);
  assert.match(compose({...voice,call}),/语音调整.*正在听.*静音.*挂断/s);
  assert.match(compose({...voice,review:{...review,text:'只改这里。',blocked:true}}),/明确调整范围.*disabled=""[^>]*>发送调整/s);
});

test('the queue and its matching active microphone appear once together and status follows real events',()=>{
  const live=model({});
  const html=compose(live,[row]);
  assert.match(html,/wf-queued.*已排队，等待工作会话确认.*保留原色，只改变字号.*编辑.*撤回.*data-queued="true".*正在听.*界面 \/ 调节页面布局.*静音.*挂断/s);
  assert.equal(html.match(/aria-label="当前会话语音"/g)?.length,1);
  assert.match(html, /<textarea[^>]*>这份草稿单独保留<\/textarea>/);
  const queue = html.slice(0, html.indexOf('<section class="pi-composer"'));
  assert.ok(queue.includes('wf-queued'));
  assert.doesNotMatch(queue,/工作会话已收到|即时纠偏|pi-queue-heading|<time>/);
  assert.doesNotMatch(compose({...live,signal:{...signal,mode:'muted',label:'已静音'}},[row]),/正在听|wf-level/);
  const accepted=compose({...live,receipt:{...receipt,status:'received'}},[row]);
  assert.match(accepted,/工作会话已收到/);
  assert.doesNotMatch(accepted,/已排队|wf-queued/);
});

test('a finished one-shot, different call, different receipt or uncertain row never gets a live listening footer',()=>{
  for(const voice of [
    model({call:undefined}),model({call:{...call,scope:'steer'}}),
    model({call:{...call,workspace:'/other'}}),model({receipt:{...receipt,requestId:'other'}}),
    model({receipt:{...receipt,callId:'another'}}),model({receipt:{...receipt,sessionId:'another'}}),
    model({receipt:undefined}),
  ]) assert.equal(ownsQueuedCall(voice,row),false);
  assert.equal(ownsQueuedCall(model({}),{...row,status:'uncertain'}),false);
  const detached=compose(model({call:undefined,signal:undefined}),[row]);
  assert.match(detached,/已排队，等待工作会话确认/);
  assert.doesNotMatch(detached,/正在听|wf-level|挂断|data-queued="true"/);
});
