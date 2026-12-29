import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView, Goal } from '../src/pi/companion-contract';
import { readPortableGoal } from '../src/pi/companion-data-archive';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { CompanionTimelineCard } from '../src/pi/renderer/CompanionShell';
import { GoalProposalCard } from '../src/pi/renderer/GoalProposalCard';
import { goalChange, goalDraft, mainGoalRequest, proposeGoal, validateGoal } from '../src/pi/renderer/goal-proposal';
import { companionChatEntries } from '../src/pi/renderer/useCompanion';

const owner = 'synthetic';
const now = +new Date(2026,11,29,10,30);
const friday = +new Date(2027,0,1,10);
const week = 7 * 86_400_000;
const draft = (title:string) => ({
  op:'goalCreate' as const, title, due:friday, followup:'periodic' as const, cadenceDays:7,
  deadline:friday + week * 6, targetCount:3,
});

function setup(t:TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = now;
  const goals = new CompanionGoals(db, () => at);
  const events = new CompanionEvents(db);
  const reopen = () => new CompanionGoals(db, () => at);
  const view = () => ({goals:goals.list(owner), alerts:events.list(owner), preparations:[], owner} as unknown as CompanionView);
  const update = (goal:Goal) => ({op:'goalUpdate' as const,id:goal.id,version:goal.version});
  return {goals, events, view, reopen, update, move:(time:number) => {at = time;}};
}

test('goal prompts preview missing fields, explicit dates and stage-free counts before any real write', t => {
  const {goals} = setup(t);
  const text = '每周五检查，完成三次复盘';
  const request = mainGoalRequest(owner,text,false)!;
  const preview = proposeGoal(text,now);
  assert.deepEqual(Object.keys(preview.issues), ['deadline']);
  assert.equal(preview.fields.title,'完成三次复盘');
  assert.equal(preview.fields.count,'3');
  const html = renderToStaticMarkup(createElement(GoalProposalCard,{
    pending:false, dismiss:()=>assert.fail(), confirm:()=>assert.fail(), initial:{...request,at:now},
  }));
  assert.match(html,/还需要你核对.*截止时间/);
  assert.doesNotMatch(html,/回顾间隔|确认建立|目标次数/);
  const proposal = proposeGoal('1 月 15 日前，帮我跟进三次主持练习，每周五上午十点问我。',now);
  assert.deepEqual(proposal.issues,{});
  assert.equal(proposal.fields.deadline,'2027-01-15T23:59');
  assert.equal(proposal.fields.due,'2027-01-01T10:00');
  const command = goalDraft(proposal.fields,request.id);
  assert.equal(goals.list(owner).length,0);
  const first = goals.act(owner,command,command.confirmationId);
  assert.equal(goals.act(owner,command,command.confirmationId).id,first.id);
  assert.equal(goals.list(owner).length,1);
  assert.equal(goals.claim(owner,first.id),undefined);
  assert.deepEqual(first.repetitions,{target:3,completed:0});
});

test('ordinary dialogue, negation, quotes, files and references cannot masquerade as a new goal or change', t => {
  const {goals} = setup(t);
  const target = goals.act(owner,draft('健身'));
  for (const text of ['星期五下午天气好吗？','翻译“每周五检查，完成三次复盘”','不要创建长期目标','@研发 每周五检查3次',
    '帮我检查每周五的附件3次','每周五上午十点跟进计划怎么写','帮我把每周五跟进的报告改成 PDF 文件','请发送每周五的跟进计划3次']) {
    assert.equal(mainGoalRequest(owner,text,false),undefined,text);
    assert.equal(mainGoalRequest(owner,text,false,target),undefined,text);
  }
  assert.ok(mainGoalRequest(owner,'建立一个长期目标，学习统计学',false));
  assert.ok(mainGoalRequest(owner,'改到每周四下午三点跟进',false,target)?.target);
  assert.equal(mainGoalRequest(owner,'改到每周四下午三点跟进',false),undefined);
  assert.equal(mainGoalRequest(owner,'改到每周四下午三点跟进',false,{...target,state:'cancelled'}),undefined);
});

test('relative dates, local Chinese times and incomplete requests have a reviewable fallback', () => {
  const parse = (text:string) => proposeGoal(text,now);
  assert.equal(parse('每天晚上8点提醒我读书').fields.title,'读书');
  assert.equal(parse('每天晚上八点半提醒我读书').fields.due,'2026-12-29T20:30');
  assert.equal(parse('交稿，明天上午十点只跟进一次').fields.mode,'once');
  assert.equal(parse('交稿，明天上午十点只跟进一次').fields.due,'2026-12-30T10:00');
  assert.equal(parse('读书，更新进展后跟进').fields.mode,'progress');
  assert.equal(parse('每隔3天上午9点提醒我练习').fields.cadence,'3');
  assert.ok(parse('2月30日前完成3次跑步，每周一9点').issues.deadline);
  assert.ok(parse('跑步，每周一和周二10点跟进').issues.mode);
  assert.ok(parse('跑步，每周一28点跟进').issues.due);
  assert.ok(parse('每周三检查，跑步100次').issues.count);
  assert.ok(parse('读书，每月初跟进').issues.mode);
  assert.ok(parse('读书，每周五上午十点或下午两点').issues.mode);
  const fields = parse('周四下午三点跟进，完成3次读书').fields;
  assert.equal(fields.due,'2026-12-31T15:00');
  assert.ok(validateGoal(fields,friday).due);
});

test('reschedule, skip, pause and end keep one owner and never send the previous cycle', t => {
  const {goals, update, move} = setup(t);
  let goal = goals.act(owner,draft('复盘'));
  const request = mainGoalRequest(owner,'每周五上午十点，元旦跳过',false,goal)!;
  const proposal = proposeGoal(request.text,now,goal);
  assert.deepEqual(proposal.issues,{});
  assert.equal(proposal.fields.due,'2027-01-08T10:00');
  const edit = goalChange(proposal.fields,goal);
  assert.equal(edit.due, friday + week);
  assert.equal(goals.get(owner,goal.id)?.due,friday);
  goal = goals.act(owner,{...update(goal), ...edit});
  assert.throws(() => goals.act('other',{...update(goal),action:'skipNext',due:goal.due}),/找不到/);
  assert.throws(() => goals.act(owner,{...update(goal),action:'skipNext',due:friday}),/安排已变化/);
  assert.throws(() => goals.act(owner,{...update(goal),action:'change',due:goal.deadline}),/早于截止/);
  assert.throws(() => goals.act(owner,{...update(goal),action:'change',due:now}),/将来的/);
  move(friday);
  assert.equal(goals.due(owner).length,0);
  const skip = {...update(goal),action:'skipNext' as const,due:goal.due};
  goal = goals.act(owner,skip);
  assert.equal(goal.due,friday + week * 2);
  assert.equal(goal.scheduleLog?.[0].count, 1);
  assert.equal(goal.state,'active');
  assert.throws(() => goals.act(owner,skip),/已更新/);
  goal = goals.act(owner,{...update(goal),action:'pause'});
  move(goal.due);
  assert.equal(goals.due(owner).length,0);
  assert.deepEqual(goals.recoveryReceipts(owner),[]);
  goal = goals.act(owner,{...update(goal),action:'resume'});
  const claim = goals.claim(owner,goal.id)!;
  assert.ok(claim);
  assert.throws(() => goals.act(owner,{...update(goal),action:'skipNext',due:goal.due}),/已开始/);
  goal = goals.act(owner,{...update(goal),action:'cancel'});
  assert.equal(goals.complete(owner,claim,'过时的结果'),undefined);
  assert.equal(goal.progress,'');
  assert.throws(() => goals.act(owner,{...update(goal),action:'resume'}),/已结束/);
});

test('only explicit personal increments count, survive backup and stop at the confirmed target', t => {
  const {goals, move, update} = setup(t);
  let goal = goals.act(owner,draft('练习'));
  goal = goals.act(owner,{...update(goal),action:'increment'});
  assert.equal(goals.due(owner).length,0);
  for (let i = 0; i < 2; i++) {
    move(goal.due);
    const claim = goals.claim(owner,goal.id)!;
    goal = goals.complete(owner,claim,'{"title":"练习资料","body":"用户完成了全部练习"}')!;
  }
  assert.equal(goal.results.length,2);
  assert.equal(goal.repetitions?.completed,1);
  goal = goals.act(owner,{...update(goal),action:'increment',progress:'今天完成第二次复盘'});
  assert.equal(goal.repetitions?.completed,2);
  assert.equal(goal.progressLog?.at(-1)?.text,'今天完成第二次复盘');
  assert.throws(() => goals.act(owner,{...update(goal),action:'change',targetCount:1}), /目标次数/);
  const copy = readPortableGoal(goal,text=>text);
  assert.throws(() => readPortableGoal({...copy,repetitions:{target:2,completed:4}},text=>text));
  assert.ok(goals.restore('backup',copy));
  const restored = goals.get('backup',goal.id)!;
  assert.equal(restored.state,'paused');
  assert.equal(restored.due,goal.due);
  assert.deepEqual(restored.repetitions,goal.repetitions);
  goal = goals.act(owner,{...update(goal),action:'increment'});
  assert.equal(goal.state,'completed');
  assert.equal(goal.progressLog?.length,3);
  assert.equal(goal.results.length,2);
  assert.equal(goals.due(owner).length,0);
});

test('one recovery card covers missed and expired goals with real receipts and no replay on restart', t => {
  const {goals, events, move, reopen, view} = setup(t);
  const keep = goals.act(owner,draft('继续练习'));
  const stale = goals.act(owner,{...draft('到期练习'),deadline:friday + 1});
  const progress = goals.act(owner,{...draft('按进展'),followup:'progress',due:undefined});
  move(friday + week + 1);
  const receipts = goals.recoveryReceipts(owner);
  assert.equal(receipts.length,2);
  assert.ok(!receipts.some(r=>r.target === progress.id));
  assert.equal(receipts[0].goalRecap?.batch,receipts[1].goalRecap?.batch);
  for (const receipt of receipts) events.add(owner,receipt);
  for (const receipt of reopen().recoveryReceipts(owner)) assert.equal(events.add(owner,receipt),false);
  for (const event of goals.tick(owner)) events.add(owner,{...event,category:'goal'});
  assert.equal(goals.get(owner,stale.id)?.state,'paused');
  assert.equal(goals.claim(owner,stale.id),undefined);
  const claim = goals.claim(owner,keep.id)!;
  assert.match(claim.task,/"scheduledPeriods":2/);
  goals.complete(owner,claim,'单份练习资料');
  const reopened = reopen();
  assert.deepEqual(reopened.recoveryReceipts(owner),[]);
  assert.deepEqual(reopened.due(owner),[]);
  assert.equal(reopened.get(owner,keep.id)?.results.length,1);
  const entries = companionChatEntries(view());
  assert.equal(entries.length,1);
  const card = entries[0];
  assert.equal(card.kind,'alert');
  assert.equal(card.recap?.rows.length,2);
  assert.equal(card.recap?.unread.length,1);
  const html = renderToStaticMarkup(createElement(CompanionTimelineCard,{
    entry:card, run:async()=>assert.fail(), onView:()=>assert.fail(), onGoal:()=>assert.fail(),
  }));
  assert.match(html,/离线期间的跟进回顾/);
  assert.match(html,/已超过截止时间/);
  assert.match(html,/2 次到期回顾合并为一次/);
  assert.match(html,/回到目标继续/);
  assert.doesNotMatch(html,/单份练习资料/);
});
