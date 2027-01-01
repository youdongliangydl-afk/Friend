import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Message} from '../src/pi/shared';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {deskTimeline, WorkDesk} from '../src/pi/work-desk';
import {WorkLookup} from '../src/pi/work-lookup';
import {WorkQuote} from '../src/pi/work-quote';
import {QuoteWatch} from '../src/pi/quote-watch';
import {fixture} from './evolution-fixture';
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
  assert.equal(prompt[0].voiceInput,true);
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
  assert.equal(list[1].voiceInput,true);
  const keyboard:WorkDeskReply = {kind:'lookup', row:{...waiting.row,request:randomUUID()}};
  assert.equal(deskTimeline('me',[],[keyboard])[0].voiceInput,undefined);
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

test('037 the manager binds a single voice tool and cannot reinterpret it or fall back to an agent', async t => {
  const {manager, owner, host, base, sent} = fixture(t);
  const common = {db:host.catalog.db, current:(id:string) => id === owner.id, changed:() => {}};
  const lookup = new WorkLookup({...common,
    snapshot:() => ({assistantId:owner.id, sessions:[owner], tasks:[], workProjects:[]}),
    scope:() => ({projects:[], excluded:[]}), projectAllowed:() => false,
    visible:() => false, scanCurrent:() => false, messages:() => [],
  });
  const quotes = new WorkQuote({...common, directory:join(base,'quotes'), open:() => assert.fail('unexpected open')});
  const watch = new QuoteWatch({...common, deliveryVersion:() => undefined, delivery:async () => undefined,
    selectSource:() => assert.fail('unexpected source')});
  let hasReference = false;
  const desk = new WorkDesk(common.current, lookup, quotes, watch, () => hasReference);
  manager.setWorkDesk(desk);
  t.after(() => desk.close());
  const call = randomUUID();
  manager.currentVoiceCall = id => id === owner.id ? call : undefined;
  const send = (text:string, args:Record<string, unknown>, requestId = 'voice-' + randomUUID()) =>
    manager.voiceInput({ownerId:owner.id, text:'【语音转写】'+text, requestId, closing:false, reference:{},
      intent:{kind:'task', route:'workDesk', args}});
  const id = 'voice-' + randomUUID();
  const utterance = '方案的那一轮后来验得怎样了？';
  const quote = {op:'quote', source:'dictated', budget:'50元', rows:['纸张 30元']};
  send(utterance, {op:'lookup'}, id);
  send(utterance, {op:'lookup'}, id);
  assert.throws(() => send(utterance, quote, id));
  assert.equal(lookup.rows(owner.id).length, 1);
  assert.equal(lookup.rows(owner.id)[0].text, utterance);
  assert.equal(quotes.rows(owner.id).length, 0);
  assert.throws(() => send('现在这版测过吗？', {op:'lookup', token:'model'}));
  hasReference = true;
  assert.throws(() => send('按这个报价来。', quote));
  hasReference = false;
  send('预算五十，纸张花了三十，做张表。', quote);
  for (let i = 0; i < 200 && quotes.rows(owner.id)[0]?.card.state === 'working'; i++) await wait(5);
  const result = quotes.rows(owner.id)[0].card;
  assert.equal(result.state, 'ready');
  assert.equal(result.remainingCents, 2000);
  assert.equal(sent.length, 0);
});
