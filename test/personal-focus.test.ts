import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Task } from '../src/pi/shared';
import type { FreefallActivity } from '../src/pi/doro-mac-types';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { PersonalVerificationEvidence } from '../src/pi/personal-verification-contract';
import { freefallMessage, FreefallControls } from '../src/pi/renderer/FreefallControls';
import { verificationLinks } from '../src/pi/renderer/verification-evidence';
import { DeliveryReader, DeliveryBodies, VerificationReceipt } from '../src/pi/renderer/DeliveryReader';
import { MatterRail } from '../src/pi/renderer/MatterRail';
import { groupTasksByMatter, type ReceiptCard } from '../src/pi/renderer/assistant-desk';

const activity: FreefallActivity = {
  app:'工具', title:'标签页', bundle:'example.synthetic', phase:'confirm', token:'never-project-token',
  requestId:'ask',entryId:'target',action:'输入一行',input:'项目进度',voice:true,
};
const original: Message = { id:'target', at:1, role:'user', text:'请在这里输入项目进度。',
  personalTurn:{kind:'user',requestId:'ask'} };
test('P01 binds the concrete consumed entry, even if a later utterance has the same text',()=>{
  const other: Message = {...original,id:'other',personalTurn:{kind:'user',requestId:'later'}};
  assert.equal(freefallMessage(activity,[original,other]),original);
  assert.equal(freefallMessage(activity,[other]),undefined);
  assert.equal(freefallMessage(activity,[{...original,personalTurn:other.personalTurn}]),undefined);
  assert.equal(freefallMessage(activity,[{...original,personalTurn:undefined}])?.id,original.id);
  assert.equal(freefallMessage(activity,[{...original,taskOrigin:'scheduled'}]),undefined);
  assert.equal(freefallMessage(activity,[{...original,role:'assistant'}]),undefined);
  assert.equal(freefallMessage({...activity,entryId:undefined},[original,original]),undefined);
  assert.equal(freefallMessage({...activity,entryId:undefined,requestId:undefined},[original]),undefined);
});

test('P01 unresolved original has no enabled consent, P02 and P03 never use an old token as a grant',()=>{
  const panel=(patch:Partial<FreefallActivity>)=>render(h(FreefallControls,{ownerId:'me',activity:{...activity,...patch},messages:[]}));
  assert.match(panel({}),/无法核对发起操作的原句/);
  assert.doesNotMatch(panel({}),/仅允许本次|项目进度/);
  assert.doesNotMatch(panel({}),/never-project-token/);
  const active = panel({phase:'active'});
  // The compact surface keeps stop available without exposing window details.
  assert.match(active, /aria-expanded="false".*正在操作.*停止操作/s);
  assert.doesNotMatch(active, /标签页|never-project-token|仅允许本次/);
  assert.doesNotMatch(panel({phase:'stopping'}),/操作已停止|仅允许本次/);
  assert.match(panel({phase:'stopped',uncertain:true}),/结果尚未确定/);
  assert.doesNotMatch(panel({phase:'private',uncertain:true,muted:true}),/已处理，核对窗口|仅允许本次|并静音/);
  assert.doesNotMatch(panel({phase:'changed'}),/已处理，核对窗口|仅允许本次/);
});

const job=(id:string):Task=>({
  id,sessionId:'session-'+id,workspace:'/project',title:'内部工作',topic:'书展',status:'done',takeover:false,
  goal:'',summary:'',matterId:'library',delegationId:'batch',created:1,updated:2,pending:[],runs:[],
  files:[{path:'结果.txt',sessionId:'session-'+id,version:'file-'+id,runId:'run-'+id,at:2,snapshotAvailable:true}],
});
const item=(t:Task):PersonalDeliveryItem=>({
  taskId:t.id,matterId:'library',sessionId:t.sessionId,runId:'run-'+t.id,files:t.files,
  readSources:[],title:t.title,summary:'结果一致',body:{source:'work-final',messageId:'public',inputId:'input',
    version:'same-bytes',text:'正文相同',sessionId:t.sessionId,runId:'run-'+t.id,sha256:'0'.repeat(64),characters:4,lines:1},
});
const card=(task:Task):ReceiptCard=>({task,runId:'run-'+task.id,status:'done',files:task.files});
const a=job('a'),b=job('b');
const from=(task:Task):PersonalVerificationEvidence=>({kind:'body',taskId:task.id,runId:'run-'+task.id,version:'same-bytes',label:'依据'+task.id});
const report:PersonalDeliveryReport={id:'report',delegationId:'batch',at:5,items:[item(a),item(b)],
  verification:{state:'verified',conclusion:'已核对入口。',basis:[],limitations:['时间尚未确认。'],nextStep:'询问现场。',
    repairTaskIds:[],fingerprint:'key',evidence:[from(a),from(b),{...from(a),page:2},{...from(a),runId:'missing'},
      {...from(a),kind:'input'}, {...from(a),kind:'web'}]}};
const reports=new Map([[report.id,[card(a),card(b)]]]);
const entry={reportId:'report',taskId:'a',runId:'run-a',bodyVersion:'same-bytes'};
test('P04 identical bytes in unrelated receipts never suppress another task, page or missing source',()=>{
  const keep=verificationLinks(report,reports,[entry]);
  assert.equal(keep.length,5);
  assert.equal(keep[0].entry?.taskId,'b');
  assert.equal(keep[1].pin.page,2);
  assert.ok(keep.slice(1).every(x=>!x.entry));
  for(const other of [{...entry,reportId:'wrong'},{...entry,runId:'wrong'},{...entry,bodyVersion:'wrong'}]){
    assert.equal(verificationLinks(report,reports,[other]).length,6);
  }
  const missing=new Map([[report.id,[card(b)]]]);
  assert.equal(verificationLinks(report,missing,[entry]).length,6);
  const corrupt={...report,items:[{...item(a),body:{...item(a).body!,runId:'other'}},item(b)]};
  assert.equal(verificationLinks(corrupt,reports,[entry]).length,6);
});

test('P04 one disclosure for the report, while limitations and next steps remain visible',()=>{
  const message: Message={role:'assistant',id:report.id,text:'',at:1,personalDelivery:report};
  const markup=render(h(DeliveryReader,{reports,readOnly:false,children:[
    h(VerificationReceipt,{key:'receipt',report}),h(DeliveryBodies,{key:'body',message,cards:reports.get(report.id)!}),
  ]}));
  assert.equal(markup.match(/<details/g)?.length,1);
  assert.match(markup,/已核对入口。.*时间尚未确认。.*询问现场。.*核对依据与材料.*2 份/s);
  assert.doesNotMatch(markup,/查看核对材料|正文相同/);
});

function renderRail(rows:[string,ReceiptCard[]][], times:Map<string,number>){
  const nop=()=>assert.fail('render must not submit');
  return render(h(MatterRail,{tab:'matters',groups:groupTasksByMatter([a,b]),reportTimes:times,
    reports:new Map(rows),expanded:false,browseKey:'matter:library',decisions:[],
    onQuote:nop,onOpenReport:nop,onFile:nop,onExpand:nop,onClose:nop,setTab:nop}));
}
test('P05 same filename stays distinguishable without deliveryVersion and after chronological reorder',()=>{
  const rows:[string,ReceiptCard[]][]=[['one',[card(a)]],['two',[card(b)]]];
  const times=new Map([['one',1],['two',2]]);
  const first=renderRail(rows,times);
  assert.equal(first.match(/class="pa-edition"/g)?.length,2);
  assert.match(first,/data-report-id="two"[^>]+汇报 2.*data-report-id="one"[^>]+汇报 1/s);
  assert.equal(renderRail([...rows].reverse(),times),first);
  assert.match(renderRail(rows,new Map([['one',3],['two',2]])),/data-report-id="one"[^>]+汇报 2.*data-report-id="two"[^>]+汇报 1/s);
  const numbered=renderRail([['one',[{...card(a),deliveryVersion:1}]],['two',[{...card(b),deliveryVersion:2}]]],times);
  assert.match(numbered,/第 2 版.*第 1 版/s);
  const absent=renderRail([['one',[{...card(a),files:[{...a.files[0],snapshotAvailable:false}]}]]],times);
  assert.match(absent,/暂不可用，查看原汇报/);
  assert.doesNotMatch(absent,/<summary>处理结果/);
});
