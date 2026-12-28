import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Task } from '../src/pi/shared';
import { fileVersionLabel, type MatterGroup, type ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { reportFileEntry } from '../src/pi/renderer/delivery-reader';
import { rememberDeliveryPage } from '../src/pi/renderer/delivery-reading-position';
import { fileCitation, fileReferenceLabel } from '../src/pi/renderer/personal-editions';
import type { CallModel } from '../src/pi/renderer/PersonalVoice';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format:'module', source:'', shortCircuit:true };
    return next(url, context);
  },
});
const { VoiceBar } = await import('../src/pi/renderer/PersonalVoice').finally(() => styles.deregister());

function fixture() {
  const file = { path:'notes.pdf', version:'vA', at:3, sessionId:'work', snapshotAvailable:true, runId:'run' };
  const task:Task = { id:'job', sessionId:'work', status:'done', matterId:'m', topic:'业务记录', files:[file],
    title:'整理记录', created:1, updated:4, workspace:'/fixture', summary:'', goal:'', delegationId:'batch',
    takeover:false, runs:[], pending:[] };
  const group:MatterGroup = { key:'matter:m', id:'m', title:'业务记录', tasks:[task], updated:4 };
  const card:ReceiptCard = { task, files:[file], status:'done', runId:'run' };
  const reports = new Map([['receipt',[card]]]);
  const citation = fileCitation(task,file,'receipt',group,reports,new Map([['receipt',4]]));
  return {task,file,card,reports,citation};
}

test('a reviewed file citation keeps its version and the exact page in the voice prompt only',()=>{
  const {task,file,reports,citation} = fixture();
  assert.equal(citation?.label,'最新交付 · 第 1 版');
  rememberDeliveryPage('receipt',task.id,file,2,3);
  const reading = reportFileEntry(reports,task,file,'receipt');
  const version = fileVersionLabel(file,[file]);
  const meta = fileReferenceLabel(version,citation.label,reading,true);
  assert.equal(meta,'最新交付 · 第 1 版 · 刚看到第 2 页');
  assert.equal(fileReferenceLabel(version,citation.label,reading,false),citation.label);
  assert.equal(fileReferenceLabel(version,undefined,reading,true),meta);
  const detailed='资料 · 汇报 2（最新） · 本文件第 1 版';
  assert.equal(fileReferenceLabel(version,detailed,reading,true),detailed+' · 刚看到第 2 页');
  const prompt = renderToStaticMarkup(createElement(VoiceBar, {
    call:{notice:true,active:false,focus:false} as CallModel,
    prompt:{input:{current:null},draft:false,attachments:0,disabled:false,
      reference:{id:'file-reference',title:file.path,file:true,meta}},
  }));
  assert.match(prompt,/notes\.pdf.*最新交付 · 第 1 版 · 刚看到第 2 页/s);
  assert.equal(prompt.match(/刚看到第/g)?.length,1);
});

test('a missing page, changed binding, duplicate receipt or unavailable snapshot never borrows a page',()=>{
  const {task,file,card,reports,citation} = fixture();
  rememberDeliveryPage('receipt',task.id,file,2,3);
  const reading = reportFileEntry(reports,task,file,'receipt');
  assert.ok(reading?.file);
  const label = citation!.label;
  for (const other of [
    undefined,
    {...reading,reportId:'other'},
    {...reading,taskId:'other'},
    {...reading,file:{...file,path:'another.pdf'}},
    {...reading,file:{...file,version:'new'}},
    {...reading,file:undefined},
    reportFileEntry(new Map([['receipt',[card,card]]]),task,file,'receipt'),
    reportFileEntry(reports,task,{...file,snapshotAvailable:false},'receipt'),
    reportFileEntry(reports,task,{...file,sessionId:'changed'},'receipt'),
  ]) assert.equal(fileReferenceLabel('fallback',label,other,true),label);
});
