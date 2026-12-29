import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deliveryInputs, loadDeliveryView } from '../src/pi/delivery-view';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { verificationDocuments, verifyPersonalDelivery, type ObjectiveReview } from '../src/pi/personal-verification';
import { pdfProjection } from '../src/pi/pdf-projection';
import { conclusionEnd, sourceParagraph } from '../src/pi/verified-location';
import { DeliveryReader, VerificationReceipt } from '../src/pi/renderer/DeliveryReader';
import type { ReceiptCard } from '../src/pi/renderer/assistant-desk';
import type { Message } from '../src/pi/shared';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const at = 42;
const ref = { reportId: 'summary', taskId: 'planning', runId: 'final' };
const sessionId = 'work';
const matterId = 'meeting';
function read(path: string, content: string, pdf = false): Message {
  const hash = sha(pdf ? 'file bytes' : content);
  return { id:path, entryId:path, role:'tool', tool:'read', outcome:'ok', at, file:path, hash,
    text:JSON.stringify({ path, content, offset:0, sha256: hash, size:Buffer.byteLength(content),
      ...(pdf && {documentText:{kind:'pdf',sha256:sha(content)}}) }) };
}
function sample() {
  const file = {sessionId, runId:ref.runId, version:'result', path:'note.md', snapshotAvailable:true, at};
  const after = '已检查最新资料。';
  const messages: Message[] = [
    read('时间.pdf', '--- 第 1 页 ---\n介绍\n\n--- 第 2 页 ---\n下午两点开始。', true),
    read('地点.txt', '上一段。\r\n\r\n南门大厅。\r\n地铁站旁。'),
    {role:'tool',tool:'write', id:file.version, entryId:file.version, at, text:'', file:file.path,
      applied:true, after, afterHash:sha(after)},
  ];
  const inputSources = deliveryInputs(messages,[file]);
  const item = {...ref, title:'内部名称', summary:'内部摘要', files:[file], sessionId, matterId, inputSources, readSources:[]};
  const report: PersonalDeliveryReport = { id:ref.reportId, delegationId:'all', at, items:[item] };
  const card = { task:{id:ref.taskId, sessionId, matterId, files:item.files}, status:'done', runId:ref.runId,
    files:item.files } as ReceiptCard;
  const review: ObjectiveReview = {conclusion:'活动下午两点开始。地点在南门大厅。',basis:[
    {taskId:ref.taskId, version:file.version, quote:after},
    {taskId:ref.taskId, version:inputSources[0].version, page:2, quote:'下午两点开始'},
    {taskId:ref.taskId, version:inputSources[1].version, quote:'南门大厅'},
  ]};
  const verify = () => verifyPersonalDelivery(report, {review, goal:'核对地点和时间', ownerId:'owner',
    tasks:[{...ref, inputs:inputSources.map(v=>v.path)}], documents:verificationDocuments(item,messages)});
  report.verification = verify();
  const render = (readOnly = false) => renderToStaticMarkup(h(DeliveryReader, {
    readOnly, reports:new Map([[report.id,[card]]]), onSupplement:()=>assert.fail('render does not change a draft'),
    children:h(VerificationReceipt,{report}),
  }));
  return {messages,item,report,card,review,render,verify};
}

test('verified PDF pages and text paragraphs follow exactly the sentences they support', async t => {
  const {messages,item,report,review,render,verify} = sample();
  assert.equal(report.verification?.state,'verified');
  const html = render();
  assert.match(html,/活动下午两点开始。<button[^>]*>时间.pdf · 第 2 页.*地点在南门大厅。<button[^>]*>地点.txt · 第 2 段/s);
  assert.doesNotMatch(html,/地铁站旁|内部摘要|内部名称/);
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const view = await loadDeliveryView(db,ref,()=>({item,messages,stamp:'same',canRework:false}));
  const pdf = view.documents.find(doc=>doc.path==='时间.pdf')!;
  assert.equal(pdf.pageCount,2);
  assert.equal(pdf.complete,false);
  assert.equal(pdf.rows.find(row=>row.page===2)?.cells[0],'下午两点开始。');
  review.basis[1].page = 1;
  assert.equal(verify().state,'incomplete');
});

test('ambiguous excerpts, inferred page gaps and stale grants cannot introduce misleading citations', () => {
  assert.equal(conclusionEnd('上午九点，下午九点。','九点'), undefined);
  assert.equal(conclusionEnd('总计 145 分钟。','45'), undefined);
  assert.equal(sourceParagraph('第一段\r\n\r\n第二段',[3]),2);
  assert.equal(pdfProjection('--- 第 1 页 ---\n甲\n\n--- 第 3 页 ---\n乙'),undefined);
  const {card,render} = sample();
  card.task.takeover = true;
  card.task.projectParticipation = {withdrawn:true} as NonNullable<typeof card.task.projectParticipation>;
  assert.doesNotMatch(render(), /class="pa-pin"/);
});

test('a required missing item keeps existing outputs visible without granting, sending or resuming', () => {
  const {review,report,render,verify,card} = sample();
  review.issues = [{kind:'missing', detail:'还需要场地联系人姓名。'}];
  report.verification = verify();
  assert.match(render(), /已保留.*1 份成果文件.*还缺什么.*场地联系人姓名.*现在补充/s);
  assert.doesNotMatch(render(),/已发送|已获授权|class="pa-pin"/);
  assert.doesNotMatch(render(true),/现在补充/);
  card.task.currentRunId = 'later';
  assert.doesNotMatch(render(),/现在补充/);
});
