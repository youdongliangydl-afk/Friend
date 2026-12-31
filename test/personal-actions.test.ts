import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { PersonalDecision } from '../src/pi/personal-board-contract';
import type { PersonalContinuityView } from '../src/pi/personal-continuity-contract';
import { PersonalFollowups } from '../src/pi/renderer/PersonalContinuity';
import { PersonalDecisionList } from '../src/pi/renderer/PersonalDecisionList';
import { ChoiceReminder, PersonalReplyPrompt } from '../src/pi/renderer/PersonalReplyPrompt';
import { pendingChoice, matchingQuestion, type PersonalReply } from '../src/pi/renderer/personal-reply';
import { SupplyHint } from '../src/pi/renderer/useMatterSupply';
import type { PersonalDecisionFeed } from '../src/pi/renderer/personal-decision-feed';

const fail = () => assert.fail('May not submit anything during render.');
const feed = (...decisions:PersonalDecision[]): PersonalDecisionFeed =>
  ({status:'ready', count:decisions.length, decisions, reload:fail});
const choice: PersonalDecision = {id:'ticket',token:'private-token',matterId:'reading',state:'pending',
  title:'选择日期',detail:'哪天参加？',chatReply:'answer',canCheck:false,
  choices:[{id:'a',label:'本周一'},{id:'b',label:'下周一'}]};

test('a clarification retains only a unique answer ticket and presents draft choices without a submit button', () => {
  const target = pendingChoice(feed(choice),'matter:reading')!;
  assert.equal(matchingQuestion(target,feed(choice)),choice);
  const threaded: PersonalReply = {owner:'person',project:'test',target,text:'哪天比较合适？',paths:[]};
  assert.deepEqual(pendingChoice(feed(choice),undefined,threaded),target);
  assert.equal(pendingChoice(feed({...choice,token:'rotated'}),undefined,threaded),undefined);
  assert.equal(pendingChoice(feed(choice),'matter:other'),undefined);
  assert.equal(pendingChoice(feed(choice,{...choice,id:'another'}),'matter:reading'),undefined);
  for (const update of [{kind:'missing' as const},{updated:true},{choices:[]},{state:'uncertain' as const}])
    assert.equal(pendingChoice(feed({...choice,...update}),'matter:reading'),undefined);
  const ui = render(h(ChoiceReminder,{question:choice,fill:fail,later:fail}));
  assert.match(ui,/pa-answer-options.*本周一.*下周一.*稍后决定/s);
  assert.doesNotMatch(ui,/确认发送后才生效|private-token|type="submit"/);
  const file = render(h(PersonalReplyPrompt,{reply:{...threaded,target:{kind:'file',reportId:'r',reference:'v'}},
    hasDraft:true,close:fail,fill:fail}));
  assert.equal(file,'');
});

test('picker-first view keeps a separate original-directory check and the existing uncertainty gate', () => {
  const item:PersonalDecision = {...choice,kind:'missing',chatReply:'files',paths:['资料/请柬.txt'],inputProject:'/private/读书会',
    allowReject:true, canRevealProject:true,choices:[{id:'ready',label:'已补齐，继续'}]};
  const draw = (decision:PersonalDecision) => render(h(PersonalDecisionList,{ownerId:'person',
    feed:feed(decision),selectedId:item.id,missing:{matter:'阅览会',pick:fail,close:fail}}));
  const card=draw(item);
  assert.match(card,/阅览会.*还缺 1 个文件.*停止等待.*请柬.txt.*读书会 \/ 资料\/请柬.txt.*草稿.*选择这份文件.*显示文件夹.*已放回，重新检查/s);
  assert.equal((card.match(/>请柬.txt</g) ?? []).length,1);
  assert.doesNotMatch(card,/已补齐，继续|private-token|private\//);
  assert.doesNotMatch(draw({...item,canRevealProject:false}),/显示文件夹|打开文件夹/);
  const uncertain=draw({...item,state:'uncertain',canCheck:true});
  assert.match(uncertain,/核对结果/);
  assert.doesNotMatch(uncertain,/选择这份文件|选择文件|重新检查|停止等待/);
});

test('a file offer identifies the one matter without including a ticket, private path, or automatic send', () => {
  const target = {id:'private-matter',title:'读书活动',hint:'第 2 项'};
  const ui=render(h(SupplyHint,{target,picked:true,ordinary:fail}));
  assert.match(ui,/发送后将为「读书活动 · 第 2 项」补件.*改作普通附件/s);
  assert.doesNotMatch(ui,/type="submit"|private-matter/);
  assert.match(render(h(SupplyHint,{target,ordinary:fail})),/发送后可为/);
});

test('a proposed follow-up only offers dismissal and review. The collapsed receipt keeps the scope private', () => {
  const plan:PersonalContinuityView = {
    id:'proposal',token:'private-token',matterId:'reading',title:'参加人数',project:'阅览会',
    at:2e12,expiresAt:2e12+10000,status:'proposed',comparisons:[],
    sources:[{label:'出席',basis:'合计人数',path:'私有资料.csv'}],
  };
  const draw = (status:PersonalContinuityView['status']) => render(h(PersonalFollowups,{
    ownerId:'person',plans:[{...plan,status}],selected:plan.id,show:fail,submit:fail,
  }));
  const preview = draw('proposed');
  assert.match(preview,/仅预览 · 未授权.*私有资料.csv.*暂不授权.*查看一次授权详情/s);
  assert.match(preview,/来源.*阅览会.*核对一次.*截止.*出席.*合计人数.*私有资料.csv.*只读所列文件.*不外发.*执行前可撤销/s);
  assert.doesNotMatch(preview,/data-operation="confirm"|private-token|读取基准|本期 |本条消息选择|不改原件/);
  const receipt = draw('dismissed');
  assert.match(receipt,/参加人数.*未授权.*查看范围/);
  assert.doesNotMatch(receipt,/私有资料|合计人数|阅览会|授权跟进一次|data-operation/);
  assert.match(draw('scheduled'),/撤销跟进/);
});
