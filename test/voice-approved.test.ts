import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import type { WorkVoiceEvent, WorkVoiceStatus } from '../src/pi/work-voice-contract';
import { WorkVoiceService } from '../src/pi/work-voice-service';
import { voiceFixture } from './voice-model-fixture';
import { VoiceCaption } from '../src/pi/renderer/VoiceCaption';
import { captionParts, captionPhrases } from '../src/pi/renderer/voice-caption';
import { adjustmentReview, expiredConsent, voiceQueueText } from '../src/pi/renderer/voice-review';
import { voiceDocument } from '../src/pi/renderer/voice-navigation';
import type { ReceiptCard } from '../src/pi/renderer/assistant-desk';
import type { DeliveryView } from '../src/pi/delivery-view-contract';
import { voiceTableTotal, voiceTableHeader } from '../src/pi/renderer/voice-table';
import { WorkAdjustment } from '../src/pi/renderer/WorkAdjustment';
import { workReceiptTracker, type WorkCall } from '../src/pi/renderer/useWorkCall';
import type { SourceRow } from '../src/pi/delivery-source';

test('spoken counts stay together only on screen, and a natural clause is never discarded',()=>{
  const text='本期确认一千二百四十六件，接下来说明退货的情况。';
  const output=render(h(VoiceCaption,{text,speaking:true,transcribing:false}));
  assert.match(output,/pv-quantity">1,246 件/);
  assert.match(output,/pv-sentence">接下来说明退货的情况。/);
  assert.equal(captionPhrases(text).join(''),text);
  assert.match(render(h(VoiceCaption,{text,speaking:false,transcribing:true})),/一千二百四十六件/);
  for (const literal of ['第一百页','大约十人','一千二单','一亿零三万件','7.2元','001张','十二月份','两百三单'])
    assert.equal(captionParts(literal).map(p=>p.text).join(''),literal);
  assert.deepEqual(captionParts('二千零八十单'),[{text:'2,080 单',count:true}]);
  const update='保存了修订版，保留原文件和最后三页。';
  assert.deepEqual(captionPhrases(update),['保存了修订版，','保留原文件和最后三页。']);
});

test('only an explicit, unique total from this source sheet is pinned verbatim',()=>{
  const row=(label:string,value:string,sheet='甲')=>({sheet,row:4,cells:[label,value]}) as SourceRow;
  const lines=[row('早班','20'),row('晚班','30'),row('小计','50'),row('合计','10','乙')];
  assert.equal(voiceTableTotal(lines,'甲'),undefined);
  const original=row('合计','49');
  assert.equal(voiceTableTotal([...lines,original],'甲'),original);
  assert.equal(voiceTableTotal([...lines,original,row('总计','50')],'甲'),undefined);
  assert.equal(voiceTableTotal([...lines,row('合计','待确认')],'甲'),undefined);
  const head=row('组别','到场');
  assert.equal(voiceTableHeader([head,...lines],'甲'),head);
  assert.equal(voiceTableHeader(lines,'甲'),undefined);
});

test('the voice adjustment owns its editor, retains verbatim scope and blocks ambiguous or sensitive edits',()=>{
  const text='保留原有图例，只调整柱形图的色彩。';
  const model={review:{turnId:'r',text,highlights:['只调整柱形图的色彩']},posting:false} as WorkCall;
  const html=render(h(WorkAdjustment,{model,name:'图表'}));
  assert.match(html,/<mark>只调整柱形图的色彩<\/mark>/);
  assert.doesNotMatch(html,/原草稿和附件单独保留|未发送/);
  assert.match(html,/发送调整/);
  assert.equal(adjustmentReview(text).words.map(w=>w.text).join(''),text);
  for(const value of ['','验证码是 123456','x'.repeat(5001)])assert.equal(adjustmentReview(value).blocked,true,value);
  for(const value of ['只改这里。','把那个改一下','删除文件','能不能调大字号？','请不要调整布局。']){
    const rejected={...model,review:{turnId:'r',text:value,blocked:true}} as WorkCall;
    assert.match(render(h(WorkAdjustment,{model:rejected,name:'图表'})),/disabled="">发送调整/);
  }
  assert.equal(adjustmentReview(text,['不在原文']).words.some(w=>w.emphasis),false);
  assert.equal(adjustmentReview(text).blocked,false);
  assert.equal(expiredConsent('steer',{status:'idle'}),true);
  assert.equal(expiredConsent('steer',{status:'running'}),false);
  assert.equal(expiredConsent('conversation',{status:'idle'}),false);
});

function deviceProbe(){
  let feed!:(event:ContinuousAudioEvent)=>void;
  let started=0,stopped=0;
  const spoken:string[]=[];
  return {
    open(emit:typeof feed){
      feed=emit;
      return {async start(){started++},close(){stopped++},async finish(){},speak(text:string){spoken.push(text)},
        stopSpeaking(){},mute(){},async resume(){}};
    },
    get state(){return {started,stopped,spoken}},
    emit(event:ContinuousAudioEvent){feed(event)},
    say(text:string){feed({type:'final',id:randomUUID(),text})},
  };
}

test('long personal interim text shows the newest words, retains previous segments, and does not submit',async()=>{
  const device=deviceProbe();
  const keys={ownerId:randomUUID(),token:randomUUID()};
  const events:VoiceSignal[]=[];
  const sent:string[]=[];
  const model=voiceFixture();
  const service=new PersonalVoiceService({interpret:model.interpret,allowed:()=>true,startAllowed:()=>true,device:device.open,
    emit:event=>events.push(event),messages:()=>[],send:data=>sent.push(data.text)},100);
  await service.command({...keys,op:'start'});
  device.say('请整理计划第一部分');
  device.emit({type:'partial',text:'第二部分包含原始记录。'.repeat(45)+'这里是最后一句'});
  const tail=events.filter(e=>e.type==='state').at(-1);
  assert.equal(tail?.mode,'transcribing');
  assert.match(tail?.subtitle ?? '',/^请整理计划第一部分.*这里是最后一句$/u);
  assert.deepEqual(sent,[]);
  service.close();
  await wait(120);
  assert.deepEqual(sent,[]);
  assert.deepEqual(model.inputs,[]);
});

function lab(){
  const device=deviceProbe();
  const target={sessionId:randomUUID(),callId:randomUUID(),workspace:'/fixture'};
  const events:WorkVoiceEvent[]=[];
  const sent:string[]=[];
  const read:string[]=[];
  const binding={identity:'local',busy:true,run:'current',transcript:'current'};
  let status:WorkVoiceStatus='unknown';
  const model=voiceFixture();
  const service=new WorkVoiceService({interpret:model.interpret,current:()=>binding,available:()=>true,device:device.open,
    emit:event=>events.push(event),send:(_owner,id)=>sent.push(id),
    receipt:(_owner,id)=>{read.push(id);return {status,reply:'不得读出'}}},10);
  return {model,service,binding,events,device,sent,read,target,mark:(s:WorkVoiceStatus)=>{status=s}};
}

test('an expired one-shot never opens the device and no short answer starts its own capture',async()=>{
  const {service,binding,device,target}=lab();
  await service.command({...target,op:'select'});
  binding.busy=false;
  await assert.rejects(service.command({...target,op:'start',scope:'steer'}));
  assert.equal(device.state.started,0);
  assert.equal(service.active,false);
});

test('voice choice cues are read-only and never turn a button preview into a click or an edit',async()=>{
  const {model,service,events,device,sent,target}=lab();
  const checkId=randomUUID();
  await service.command({...target,op:'select',checkId});
  await service.command({...target,op:'start',scope:'conversation',checkId});
  model.push({kind:'locate',ambiguous:true},{kind:'locate',ambiguous:false,location:{view:'code'}},
    {kind:'locate',ambiguous:false,location:{view:'region'}},{kind:'locate',ambiguous:false,location:{view:'region'}});
  for(const phrase of ['把这里放大','看代码','看按钮','看区域']){device.say(phrase);await wait(25)}
  const locations=events.filter(e=>e.type==='locate');
  assert.equal(locations.length,4);
  assert.ok(locations.every(e=>e.checkId===checkId));
  assert.deepEqual(locations.map(e=>e.target.view),['choose','code','region','region']);
  await service.command({...target,op:'select'});
  model.push({kind:'locate',ambiguous:false,location:{view:'region'}},{kind:'blocked'},{kind:'review'});
  device.say('看按钮');await wait(25);
  device.say('请点击按钮');await wait(25);
  assert.equal(events.filter(e=>e.type==='review').length,0);
  device.say('把按钮放大');await wait(25);
  assert.equal(events.filter(e=>e.type==='review').length,1);
  assert.deepEqual(sent,[]);
  assert.equal(events.filter(e=>e.type==='locate').length,4);
  service.close();
});

test('a delayed receipt can be checked by the exact original handles without reopening capture, speaking or resending',async()=>{
  const {model,service,binding,events,device,sent,read,target,mark}=lab();
  model.push({kind:'review'});
  await service.command({...target,op:'select'});
  await service.command({...target,op:'start',scope:'steer'});
  device.say('请调整列表行距');
  await wait(30);
  const review=events.find(e=>e.type==='review');
  assert.ok(review);
  assert.equal(device.state.stopped,1);
  await service.command({...target,op:'submit',turnId:review.turnId,text:review.text});
  assert.equal(service.active,false);
  const receipt=events.find(e=>e.type==='receipt');
  assert.equal(receipt?.status,'unknown');
  const query={...target,op:'recheck' as const,requestId:sent[0],turnId:review.turnId};
  mark('queued');
  assert.equal(await service.command(query),'queued');
  mark('received');
  assert.equal(await service.command(query),'received');
  for(const key of ['turnId','requestId','sessionId','callId','workspace'])
    await assert.rejects(service.command({...query,[key]:randomUUID()}));
  binding.transcript='another';
  await assert.rejects(service.command(query));
  binding.transcript='current';
  await service.command({op:'select'});
  await assert.rejects(service.command(query));
  assert.deepEqual(device.state,{started:1,stopped:1,spoken:[]});
  assert.equal(sent.length,1);
  assert.deepEqual(read,[sent[0],sent[0],sent[0]]);
});

test('a pending PDF lookup names only the current, unique file and never acknowledges the page before verification',async()=>{
  const file={sessionId:'source',version:'one',snapshotAvailable:true,path:'brief.pdf',at:1};
  const card={task:{id:'job',sessionId:'source',status:'done'},status:'done',files:[file],runId:'run'} as ReceiptCard;
  const reports=new Map([['receipt',[card]]]);
  const titles:string[]=[];
  let finish!:(view:DeliveryView)=>void;
  const lookup=new Promise<DeliveryView>(resolve=>{finish=resolve});
  const pending=voiceDocument({kind:'page',page:4},reports,{fileRef:file},undefined,()=>lookup,t=>titles.push(t));
  assert.deepEqual(titles,['正在查找brief.pdf 的第 4 页']);
  finish({documents:[{path:file.path,role:'result',version:file.version,pageCount:3}]} as DeliveryView);
  assert.equal(await pending,'invalid');
  card.files.push({...file,version:'other',path:'other.pdf'});
  const unresolved=voiceDocument({kind:'page',page:2},reports,{},undefined,()=>lookup,t=>titles.push(t));
  assert.equal(titles.at(-1),'正在查找第 2 页');
  await unresolved;
});

test('queue editing only removes a presentation prefix for a real adjustment, keeping ordinary drafts and queries intact',()=>{
  const value='只保留第一段';
  const text='【语音转写】'+value;
  assert.equal(voiceQueueText({id:'work-voice-'+randomUUID(),text}),value);
  assert.equal(voiceQueueText({id:'work-voice-query-'+randomUUID(),text}),text);
  assert.equal(voiceQueueText({id:randomUUID(),text}),text);
});

test('delivery uncertainty is attributed only to the confirmed revision of the original queue item',()=>{
  const tracker=workReceiptTracker();
  const event={sessionId:'owner',callId:'call',turnId:'turn',type:'receipt' as const,requestId:'row'};
  tracker.submit(event.turnId,'调整第一版');
  tracker.accept({...event,status:'queued'});
  tracker.revise('row','只调整第二版');
  tracker.revise('different','不能替换');
  assert.equal(tracker.accept({...event,status:'unknown'})?.issue?.excerpt,'只调整第二版');
});
