import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Task } from '../src/pi/shared';
import type { MatterGroup, ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { fileCitation, publishedTimes } from '../src/pi/renderer/personal-editions';
import { MatterRail } from '../src/pi/renderer/MatterRail';

const fail = () => assert.fail('Read-only navigation should not fire during render.');
const task = (name:string, id:string, fileNames:string[]) => ({
  id, matterId:id, topic:name, sessionId:id, title:'内部细节', workspace:'/project', summary:'', goal:'',
  delegationId:'batch', takeover:false, created:1, updated:2, status:'done', runs:[], pending:[],
  files:fileNames.map((path,index) => ({ path, version:'v' + index, at:index+1, sessionId:id, snapshotAvailable:true,
    runId:'run' + index })),
}) satisfies Task;
const build = (item:Task):MatterGroup => ({ key:'matter:'+item.id, id:item.id,title:item.topic,tasks:[item],updated:2 });
const card = (task:Task, index:number):ReceiptCard => ({task,files:[task.files[index]],status:'done',
  runId:task.files[index].runId});
const a = task('布置','one',['原件.txt','另存.txt']), b = task('用餐','two',['清单.csv']);
const reports = new Map([['older',[card(a,0)]],['middle',[card(b,0)]],['later',[card(a,1)]]]);
const reportTimes = new Map([['older',5],['middle',8],['later',12]]);
const rail = (tab:'files'|'history',times=reportTimes) => render(h(MatterRail,{tab,groups:[build(a),build(b)],
  reports,reportTimes:times,expanded:false,decisions:[],onQuote:fail,onFile:fail,onOpenReport:fail,
  onClose:fail,onExpand:fail,setTab:fail}));

test('file history groups interleaved deliveries by matter and tracks file versions independently', () => {
  const html = rail('files');
  assert.match(html,/布置.*另存.txt.*汇报 2（最新）.*原件.txt.*汇报 1（初次）.*用餐.*清单.csv/s);
  assert.equal((html.match(/<h3>布置/g) ?? []).length,1);
  const citation=fileCitation(a,a.files[1],'later',build(a),reports,reportTimes)!;
  assert.equal(citation.label,'布置 · 汇报 2（最新） · 本文件第 1 版');
  assert.equal(citation.original?.file.path,'原件.txt');
  assert.equal(citation.original?.reportId,'older');
  assert.equal(fileCitation(a,a.files[1],'middle',build(a),reports,reportTimes),undefined);
  assert.equal(fileCitation(a,a.files[1],'later',build(b),reports,reportTimes),undefined);
  const gone=new Map(reports);
  gone.set('older',[{...card(a,0),files:[{...a.files[0],snapshotAvailable:false}]}]);
  assert.equal(fileCitation(a,a.files[1],'later',build(a),gone,reportTimes)?.original,undefined);
});

test('a history timestamp is the actual published report or its own assistant reply, never task time', () => {
  const answer=(id:string,at:number):Message=>({role:'assistant',text:'已完成',id,at});
  const times=publishedTimes([
    {...answer('older',8),personalDelivery:{id:'older',at:5,items:[],delegationId:'batch'}},
    answer('middle',7),answer('later',NaN),answer('zero',0),answer('bad',Number.MAX_VALUE),
    answer('duplicate',4),answer('duplicate',8),{...answer('user',4),role:'user'},
  ]);
  assert.deepEqual([...times],[['older',5],['middle',7]]);
  const html=rail('history',times);
  assert.match(html,/data-report-id="middle".*data-report-id="older".*时间待核实.*data-report-id="later".*个人助理主对话.*定位原汇报/s);
  assert.doesNotMatch(html,/Invalid Date|内部细节/);
});
