import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { DecisionCards } from '../src/pi/renderer/PersonalDecisionList';
import { parseReviewProgress, type ReviewProgress, type ReviewProgressReason } from '../src/pi/review-progress';
import { boardReducer, initialBoardState, parseDetail, type BoardDetail } from '../src/pi/renderer/personal-board-model';
import { BoardDetailView } from '../src/pi/renderer/personal-board-views';
import type { Session, Task } from '../src/pi/shared';

const sample = {
  state: 'blocked', reason: 'budget', finished: 12, total: 20, autoUsed: 1, autoLimit: 1,
  deadline: 1_800_000_000_000, requests: 7, transportRetries: 3, knownTokens: 2431,
  missingUsage: 2, elapsedMs: 65_250,
} as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'friend-review-progress-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const store = new LocalReviewStore(root);
  const owner: Session = {
    id:'owner', kind:'assistant', title:'个人助理', workspace:root, created:1, updated:10,
    model:'fixture', permission:'ask', pinned:false, archived:false, status:'idle',
  };
  const task: Task = {
    id:'task-1', matterId:'matter-1', delegationId:'delegation-1', topic:'资料核验', title:'报告核对',
    goal:'核对现有交付', sessionId:'work-1', workspace:root, status:'review', summary:'已有本轮文件',
    created:1, updated:10, takeover:false, pending:[], files:[], currentRunId:'run-1',
    runs:[{id:'run-1',at:8,status:'review',summary:'',sessionId:'work-1'}],
  };
  task.reviewProgress = { ...sample };
  task.reviewInterrupted = true;
  const work: Session = { ...owner,id:task.sessionId,kind:'task',taskId:task.id,managed:true,title:task.title };
  const decisions = new PersonalDecisionService(id => id === owner.id);
  const service = new PersonalBoardService(store,{
    enabled: () => true,
    snapshot: () => ({ assistantId:owner.id,sessions:[owner,work],tasks:[task],matters:[] }),
    messages() { throw Error('a review summary must not read a transcript'); },
  },decisions);
  const detail = () => service.handle({op:'detail',ownerId:owner.id,itemId:task.matterId});
  return { owner,work,task,decisions,service,detail,store };
}

function render(data: BoardDetail) {
  const noOp = () => {};
  return renderToStaticMarkup(createElement(BoardDetailView,{
    status:'ready',refreshing:false,data,dropped:0,message:'',onBack:noOp,onOpenThread:noOp,
    onOpenFile:noOp,onCloseSnapshot:noOp,onRetry:noOp,
  }));
}

test('B06 the owner-scoped task detail carries the recorded review counters without fetching messages', t => {
  const {detail} = fixture(t);
  const item = detail().executions[0];
  assert.deepEqual(item.reviewProgress,sample);
});

test('B06 detail displays model requests, transport retries and unknown usage separately', t => {
  const {detail} = fixture(t);
  const result = detail();
  Object.assign(result.executions[0],{reviewProgress:sample});
  const markup = render(parseDetail(result)!.detail);
  assert.match(markup,/data-review-progress="blocked"/);
  assert.match(markup,/data-review-requests="7"/);
  assert.match(markup,/data-review-transport-retries="3"/);
  assert.match(markup,/data-review-known-tokens="2431"/);
  assert.match(markup,/data-review-missing-usage="2"/);
  assert.match(markup,/用量未知/);
});

test('B06 missing ledgers and malformed counters never create a credible-looking budget', t => {
  const {task,detail} = fixture(t);
  delete task.reviewProgress;
  const legacy = detail();
  assert.equal('reviewProgress' in legacy.executions[0],false);
  assert.doesNotMatch(render(parseDetail(legacy)!.detail),/data-review-/);
  for (const invalid of [
    {state:'done'}, {finished:-1}, {finished:21}, {total:NaN}, {autoUsed:1.5}, {requests:Infinity},
    {transportRetries:-1}, {knownTokens:2 ** 54}, {missingUsage:undefined}, {elapsedMs:-2},
  ]) {
    const raw = {...sample,...invalid};
    assert.equal(parseReviewProgress(raw),undefined);
    const display = parseDetail({...legacy,executions:[{...legacy.executions[0],reviewProgress:raw}]})!.detail;
    assert.equal(display.executions[0].reviewProgress,undefined);
    assert.doesNotMatch(render(display),/data-review-/);
  }
});

test('B06 only public counters and known reason codes reach the detail over either boundary', t => {
  const {task,detail,service,owner} = fixture(t);
  const marker = 'NOT_FOR_RENDERER';
  const extra = { reason:marker, rawError:marker, version:marker, token:marker, prompt:marker, file:marker };
  Object.assign(task.reviewProgress!,extra);
  const raw = detail();
  assert.doesNotMatch(JSON.stringify(raw),new RegExp(marker));
  assert.equal(raw.executions[0].reviewProgress?.requests,7);
  assert.equal(raw.executions[0].reviewProgress?.reason,undefined);
  Object.assign(raw.executions[0].reviewProgress!,extra);
  const projected = parseDetail(raw)!.detail;
  assert.doesNotMatch(JSON.stringify(projected),new RegExp(marker));
  assert.doesNotMatch(render(projected),/NOT_FOR_RENDERER|run-1|work-1|delegation-1|task-1|matter-1|自动续核次数已用完/);
  const list = service.handle({op:'list',ownerId:owner.id});
  assert.doesNotMatch(JSON.stringify(list),/reviewProgress|NOT_FOR_RENDERER|knownTokens/);
  assert.deepEqual(service.handle({op:'decisionCount',ownerId:owner.id}),{count:0});
});

test('B06 never fabricates a trial cap, a deadline or a zero token total from missing usage', t => {
  const {task,detail} = fixture(t);
  task.reviewProgress = {...sample,finished:0,total:0,knownTokens:0,reason:'expired'};
  delete task.reviewProgress.deadline;
  delete task.reviewProgress.autoLimit;
  const html = render(parseDetail(detail())!.detail);
  assert.match(html,/已超过自动续核截止时间/);
  assert.match(html,/核验项数待确认/);
  assert.match(html,/data-review-known-tokens="0">未知/);
  assert.match(html,/data-review-missing-usage="2">2 次请求/);
  assert.match(html,/data-review-auto-used="1">已用 1 次/);
  assert.doesNotMatch(html,/data-review-auto-limit|data-review-deadline|0 \/ 0|30 分钟/);
  task.reviewProgress = {...sample,autoLimit:0,autoUsed:0,knownTokens:0,missingUsage:0};
  const confirmed = render(parseDetail(detail())!.detail);
  assert.match(confirmed,/data-review-known-tokens="0">0</);
  assert.match(confirmed,/data-review-auto-limit="0"/);
  assert.match(confirmed,/data-review-deadline="1800000000000"/);
  assert.match(confirmed,/data-review-elapsed-ms="65250">1 分 5 秒/);
});

test('B06 all six states and twelve reason codes stay read-only even when every item has been checked', t => {
  const {task,detail} = fixture(t);
  const states: [ReviewProgress['state'],string][] = [
    ['checking','正在核验'], ['waiting','等待续核'], ['blocked','自动续核已停止'],
    ['completed','核验结论已记录'], ['ended','未完成验收'], ['invalid','原核验已失效'],
  ];
  const expected: Record<ReviewProgressReason,string> = {
    transport:'连接中断', receipt:'收件情况', configuration:'恢复助理模型', budget:'次数已用完',
    expired:'截止时间', changed:'核验范围已变化', authority:'授权已失效', uncertain:'结果尚未核实',
    paused:'核验已暂停', stopped:'已停止本轮核验', restart:'重启后', manual:'按你的选择',
  };
  for (const [state,label] of states) {
    task.reviewProgress = {...sample,state,reason:undefined,finished:20};
    const html = render(parseDetail(detail())!.detail);
    const section = html.match(/<details class="pi-board-review"[\s\S]*?<\/details>/)?.[0];
    assert.ok(section);
    assert.match(section,new RegExp('data-review-progress="'+state+'"'));
    assert.ok(section.includes(label));
    assert.match(section,/已核对 20 \/ 20 项/);
    assert.doesNotMatch(section,/<button|<form|aria-live|role="alert"|验收通过|继续只读核验|提交决定/);
  }
  for (const [reason,text] of Object.entries(expected)) {
    task.reviewProgress = {...sample,reason:reason as ReviewProgressReason};
    assert.ok(render(parseDetail(detail())!.detail).includes(text),reason);
  }
});

test('B06 a revoked, hidden, taken-over or stale execution cannot expose its old progress', t => {
  const {task,work,owner,detail,service,store} = fixture(t);
  const original = parseDetail(detail())!.detail;
  assert.throws(() => service.handle({op:'detail',ownerId:'other',itemId:task.matterId}),/切换/);
  for (const flag of ['takeover','archived','isChild'] as const) {
    work[flag] = true;
    assert.throws(detail,/找不到/);
    work[flag] = false;
  }
  task.projectParticipation = {ownerId:owner.id,token:'revoked',directory:{dev:1,ino:2},withdrawn:true};
  assert.throws(detail,/找不到/);
  delete task.projectParticipation;
  store.exclude(owner.id,work.id,true);
  assert.throws(detail,/找不到/);
  let state = boardReducer(initialBoardState(),{type:'detail:open',itemId:task.matterId,requestId:1});
  state = boardReducer(state,{type:'detail:ok',requestId:1,data:original,dropped:0});
  state = boardReducer(state,{type:'detail:refresh',requestId:2});
  state = boardReducer(state,{type:'detail:fail',requestId:2,message:'已失效'});
  state = boardReducer(state,{type:'detail:ok',requestId:1,data:original,dropped:0});
  assert.equal(state.detail.data,undefined);
});

test('B06 the existing decision list owns one choice, ignores stale tokens and never submits on read', async t => {
  const {task,owner,decisions,service,detail} = fixture(t);
  let writes = 0;
  const registration = {
    ownerId:owner.id, matterId:task.matterId, key:'review-interruption:one', title:'交付核验中断',
    detail:'自动续核次数已用完。',
    choices:[
      {id:'inspect',label:'继续只读核验'},
      {id:'finish',label:'保留结果并结束',detail:'本轮记为未完成验收。'},
    ],
    current:() => true,
    resolve:() => { writes++; },
  };
  const initial = decisions.publish(registration)!;
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(decisions.publish(registration),initial);
    const raw = service.handle({op:'decisions',ownerId:owner.id}).decisions;
    assert.equal(raw.length,1);
    const html = renderToStaticMarkup(createElement(DecisionCards,{
      decisions:raw,submit:async () => { throw Error('display cannot submit'); },
    }));
    assert.match(html,/待我处理 1/);
    assert.match(html,/继续只读核验/);
    assert.match(html,/保留结果并结束/);
    assert.match(html,/未完成验收/);
    assert.equal((html.match(/class="pi-board-decision"/g) ?? []).length,1);
    assert.doesNotMatch(render(parseDetail(detail())!.detail),/提交决定|继续只读核验/);
  }
  const choice = {kind:'choice',choiceId:'finish'} as const;
  await assert.rejects(decisions.resolve(owner.id,initial.id,'expired-token',choice),/失效/);
  assert.equal(writes,0);
  await decisions.resolve(owner.id,initial.id,initial.token,choice);
  await assert.rejects(decisions.resolve(owner.id,initial.id,initial.token,choice),/失效/);
  assert.equal(writes,1);
  assert.deepEqual(service.handle({op:'decisionCount',ownerId:owner.id}),{count:0});
});
