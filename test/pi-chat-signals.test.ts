import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DoroMac } from '../src/pi/doro-mac';
import { ChatSignals } from '../src/pi/doro-chat-signals';
import { PiSchedule, type ScheduleRun } from '../src/pi/schedule';
import type { ChatSource } from '../src/pi/doro-mac-types';

function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const clock = {now: new Date(2026, 2, 11, 8).getTime()};
  const state = { access: true, busy: false, hold: undefined as Promise<void>|undefined,
    read: [] as ChatSource[][], badges: {} as Record<string,unknown> };
  const schedules = new PiSchedule(db, () => clock.now);
  const tasks = ['daily','stock'];
  for (const id of tasks) schedules.set(id,{kind:'daily', time:'22:00'});
  const runs: ScheduleRun[] = [];
  const summaries: unknown[][] = [];
  const mac = new DoroMac(db, {connected:()=>false} as never,
    {start:(...args:unknown[])=>summaries.push(args), cancelWatch() {}} as never,
    id=>id==='doro', () => clock.now,
    async (action, args) => {
      if (action === 'status') return {accessibility:state.access};
      assert.equal(action,'chatBadges');
      state.read.push(args.sources as ChatSource[]);
      if (state.hold) await state.hold;
      return {badges:state.badges};
    }, undefined, {schedules, candidates:id=>tasks.filter(x=>!id||id===x).map(taskId=>({
      scope:taskId,taskId,title:'清单',goal:'核对本地清单',schedule:'每日'})),
      busy:()=>state.busy, launch:r=>runs.push(r)});
  const ownerId = 'doro';
  const configure = (source:ChatSource,enabled=true)=>mac.settings({action:'watchChat',ownerId, chat:{source,enabled}});
  const read = ()=>mac.settings({action:'read',ownerId});
  const enable = ()=>mac.settings({action:'save',ownerId,patch:{control:'read'}});
  const tick = (ms=60_000)=>{clock.now+=ms;return mac.tick(ownerId);};
  return {db,clock,state,runs,summaries,mac,read,configure,tick,enable,schedules,ownerId};
}

test('飞书与微信独立授权。首次、断线、重启及休眠恢复只建立基线，简报无正文或联系人',async t=>{
  const {db,state,tick,summaries,configure,enable,read,clock,ownerId,mac}=fixture(t);
  await tick();
  assert.deepEqual(state.read,[]);
  await assert.rejects(configure('wechat'));
  await enable();
  state.access=false;
  await assert.rejects(configure('feishu'));
  state.access=true;
  state.badges={feishu:5,wechat:33,body:'不应出现'};
  await configure('feishu');
  assert.deepEqual(state.read,[['feishu']]);
  assert.equal((await read()).chatSignals?.feishu?.state,'sampled');
  await configure('wechat');
  assert.equal(summaries.length,0);
  state.badges={feishu:8,wechat:34,secret:'不应出现'};
  await tick();
  assert.equal(summaries.length,1);
  assert.deepEqual(summaries[0]?.[4],[{source:'feishu',observedAt:clock.now},{source:'wechat',observedAt:clock.now}]);
  assert.doesNotMatch(JSON.stringify(summaries),/不应出现/);
  await tick();
  state.badges={feishu:'...',wechat:0};
  await tick();
  assert.equal((await read()).chatSignals?.feishu?.state,'unavailable');
  state.badges={feishu:40,wechat:42};
  await tick(3600000);
  assert.equal(summaries.length,1);
  const fresh = new ChatSignals(db);
  assert.equal(fresh.view(ownerId,'feishu').state,'waiting');
  fresh.observe(ownerId,'feishu',84,clock.now,()=>assert.fail('重启补发'));
  await configure('feishu',false);
  await tick();
  assert.deepEqual(state.read.at(-1),['wechat']);
  mac.reset(ownerId);
  assert.deepEqual(mac.chatSignals(ownerId).wechat,{enabled:false,state:'off'});
});

test('联动绑定正确来源，只唤醒获批任务，繁忙时合并，防止重复和改动原日程',async t=>{
  const {state,configure,enable,mac,read,runs,schedules,tick,ownerId}=fixture(t);
  const before = schedules.describe('daily')!.nextRunAt;
  await enable();
  state.badges={feishu:2,wechat:2};
  await configure('feishu');
  await configure('wechat');
  const stamp=(await read()).triggers?.feishu?.choices[0]!.stamp;
  assert.ok(stamp);
  await assert.rejects(mac.settings({ownerId,action:'linkTask',link:{source:'wechat',taskId:'daily',stamp}}));
  await mac.settings({ownerId,action:'linkTask',link:{source:'feishu',taskId:'daily',stamp}});
  assert.deepEqual((await read()).triggers?.wechat?.choices.map(t=>t.taskId),['stock']);
  state.busy=true;
  state.badges={feishu:4,wechat:50}; await tick();
  state.badges.feishu=6; await tick();
  assert.equal(runs.length,0);
  state.busy=false; await tick();
  assert.equal(runs.length,1);
  assert.equal(runs[0]!.kind,'feishu');
  assert.equal(runs[0]!.taskId,'daily');
  schedules.finish(runs[0]!.id,'success');
  assert.equal(schedules.describe('daily')!.nextRunAt,before);
  state.badges.feishu=10; await tick();
  assert.equal(runs.length,1);
  await configure('feishu',false);
  await tick(3600000);
  assert.equal(runs.length,1);
  assert.equal((await read()).triggers?.feishu,undefined);
  await configure('feishu');
  await assert.rejects(mac.settings({ownerId,action:'linkTask',link:{source:'feishu',taskId:'daily',stamp}}));
});

test('关闭读取、暂停和在途撤销阻断旧观测，多次变化合并',async t=>{
  const {state,tick,configure,enable,mac,ownerId,summaries,read}=fixture(t);
  await enable();
  state.badges={wechat:1};
  await configure('wechat');
  state.badges.wechat=2;await tick();
  state.badges.wechat=3;await tick();
  assert.equal(summaries.length,1);
  let release!:()=>void;
  state.hold=new Promise(resolve=>{release=resolve;});
  state.badges.wechat=7;
  const p=tick();
  await mac.settings({ownerId,action:'halt'});
  release();
  await p;
  assert.equal((await read()).chatSignals?.wechat?.state,'waiting');
  await mac.settings({ownerId,action:'save',patch:{}});
  await tick(3600000);
  assert.equal(summaries.length,1);
  await mac.settings({ownerId,action:'save',patch:{control:'off'}});
  assert.equal((await read()).chatSignals?.wechat?.enabled,false);
});
