import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { verifyPersonalDelivery, type ObjectiveReview } from '../src/pi/personal-verification';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { BodyPage } from '../src/pi/renderer/DeliveryPane';
import { lineLabel, MaterialRow } from '../src/pi/renderer/PersonalMaterials';

const fail = () => assert.fail('A read-only render may not act.');
const text = '准备资料。\r\n第一间阅览室。\r\n沿走廊右转。\r\n闭馆时间待定。\r\n准备资料。';
const file = '一组已核实。';
const input = {path:'说明.txt', version:'source', entries:['read'], size:Buffer.byteLength(text),
  sha256:createHash('sha256').update(text).digest('hex')};
const report: PersonalDeliveryReport = {id:'report', at:12, delegationId:'unit', items:[{
  taskId:'job', runId:'run', sessionId:'worker', matterId:'matter', title:'内部标题', summary:'内部摘要',
  files:[{path:'结果.txt', version:'answer', sessionId:'worker', runId:'run', snapshotAvailable:true, at:11}],
  readSources:[], inputSources:[input],
}]};
const review: ObjectiveReview = {conclusion:'按已确认路线到达。', limitations:['闭馆时间尚未确认。'], basis:[
  {taskId:'job', version:'answer', quote:file},
  {taskId:'job', version:'source', quote:'第一间阅览室。\r\n沿走廊右转。', disposition:'adopted', subject:'路线'},
  {taskId:'job', version:'source', quote:'闭馆时间待定。', limitationIndex:1},
]};
const verify = (value: ObjectiveReview, decided?: true) => verifyPersonalDelivery(report, {
  ownerId:'owner', goal:'核对路线', tasks:[{taskId:'job',runId:'run', inputs:['说明.txt']}], review:value, decided,
  documents:[{taskId:'job',runId:'run',version:'source',text}, {taskId:'job',runId:'run',version:'answer',text:file}],
});

test('confirmed source dispositions and literal lines stay bound to the reviewed input', () => {
  const receipt = verify(review, true);
  assert.equal(receipt.state,'verified');
  assert.equal(receipt.decided,true);
  const pin = receipt.evidence[1];
  assert.equal(pin.disposition,'adopted');
  assert.deepEqual(pin.lines,[2,3]);
  assert.deepEqual(pin.limitations,[{text:review.limitations![0],lines:[4]}]);
  assert.equal(lineLabel([2,3,5,7,8]),'第 2–3、5、7–8 行');
  assert.doesNotMatch(JSON.stringify(receipt),/内部标题|阅览室|走廊|内部摘要/);
  const [answer,source,limit] = review.basis;
  assert.equal(verify(review).state,'incomplete');
  for (const basis of [
    [{...answer,disposition:'adopted' as const},source],
    [answer,source,{...source,disposition:'superseded' as const}],
    [answer,source,{...limit,limitationIndex:2}],
    [answer,{...source,quote:'不存在的内容'}],
  ]) assert.equal(verify({...review,basis},true).state,'incomplete');
  const ambiguous = verify({...review,basis:[answer, {...source,quote:'准备资料。',disposition:undefined}]});
  assert.equal(ambiguous.state,'verified');
  assert.equal(ambiguous.evidence[1].lines,undefined);
  assert.equal(ambiguous.decided,undefined);
});

test('a discarded draft keeps its original but offers no one-click copy alongside the adopted conclusion', () => {
  const pin = verify(review,true).evidence[1];
  const draw = (decided: boolean) => render(h(MaterialRow,{decided, preview:fail,
    body:{text:file,version:'answer'},sources:[{...pin,disposition:'superseded'}]}));
  assert.match(draw(true),/<b>草案 · 未采用<\/b>.*说明.txt · 第 2–3 行.*一组已核实。.*查看原文/s);
  assert.doesNotMatch(draw(true),/复制|第 1 项/);
  assert.doesNotMatch(draw(false),/未采用|已采纳/);
  assert.match(draw(false),/路线/);
});

test('body preview shows only complete short text sources with real line numbers in the same view', () => {
  const doc = {role:'source' as const,path:'目录/说明.txt',version:'s',complete:true,rows:[{row:3,cells:['原始引文']}]};
  const draw = (change: Partial<import('../src/pi/delivery-view-contract').DeliveryDocument>) =>
    render(h(BodyPage,{body:{version:'v',text:file},documents:[{...doc,...change}],select:fail,
      entry:{reportId:'a',runId:'run',taskId:'job'}}));
  assert.match(draw({}),/复制正文.*一组已核实。.*说明.txt.*<small>只读<\/small>.*>3<.*原始引文/s);
  for(const update of [{earlier:true},{complete:false},{role:'result' as const},{rows:[{row:1,cells:['原始引文','数量']}]}])
    assert.doesNotMatch(draw(update),/原始引文/);
});
