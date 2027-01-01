import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Message} from '../src/pi/shared';
import {deskTimeline} from '../src/pi/work-desk';
import type {WorkDeskReply} from '../src/pi/work-desk-contract';

const request = 'voice-2f9d46d2-99e9-41b3-a00a-aa9c01125de1';
const row = {owner:'me',text:'现在这版测过吗？',request,at:3,summary:'核对这项测试？'};
const target = {project:'网站',worktree:'预览',subject:'报名页'};
const waiting: WorkDeskReply = {kind:'lookup',row:{...row,
  card:{state:'permit',target,file:'signup.html',token:'one-time'}}};
const answer: WorkDeskReply = {kind:'lookup',row:{...row,summary:'当前版本的这项测试已通过',
  card:{state:'result',target,check:{status:'current'}}}};

test('W14–16 only the matching final local answer is spoken; no consent fields in speech', () => {
  const prompt = deskTimeline('me',[],[waiting],true);
  assert.equal(prompt[0].personalTurn?.requestId,request);
  assert.equal(prompt[1].finalAnswer, undefined);
  assert.ok(!JSON.stringify(prompt).includes('one-time'));
  const ready = deskTimeline('me',[],[answer],true);
  assert.equal(ready[1].id,prompt[1].id);
  assert.equal(ready[1].finalAnswer,true);
  assert.equal(ready[1].text,answer.row.summary);
  assert.equal(ready[1].workDesk,undefined);
});

test('W14–32 local history keeps host order, replaces by request and never crosses owners', () => {
  const history:Message[]=[{role:'user',text:'前一条',at:1,id:'a'},{role:'assistant',text:'后一条',at:4,id:'b'}];
  const list=deskTimeline('me',history,[answer,answer,waiting]);
  assert.deepEqual(list.map(m=>m.role),['user','user','assistant','assistant']);
  assert.equal(list[2].workDesk,answer);
  assert.equal(list[1].personalTurn,undefined);
  assert.equal(list[3].id,'b');
  assert.equal(history.length,2);
  assert.equal(deskTimeline('someone-else',history,[answer]),history);
});

test('W17–31 only the quote summary goes to speech, not the source, revision or watch token', () => {
  const quote:WorkDeskReply = {kind:'quote',row:{...row,text:'核对报价',summary:'合计 2,880 元，预算还剩 120 元。',
    card:{state:'ready',version:'v',file:{name:'清单.xlsx',version:'xyz'},currency:'CNY',budgetCents:300000,totalCents:288000,
      remainingCents:12000,count:2}},watch:{stage:'ready',token:'next',budgetMinor:0}};
  const visible=deskTimeline('me',[],[quote]);
  const voice=deskTimeline('me',[],[quote],true);
  assert.equal(visible[1].workDesk,quote);
  assert.equal(voice[1].text,quote.row.summary);
  assert.equal(voice[1].finalAnswer,true);
  assert.ok(!JSON.stringify(voice).includes('清单.xlsx'));
  assert.ok(!JSON.stringify(voice).includes('next'));
});
