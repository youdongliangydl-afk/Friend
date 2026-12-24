import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Secretary } from '../src/pi/secretary';
import { createSources, type Sample } from '../src/pi/secretary-sources';
import type { InboxRequest, InboxMessage, InboxWatch } from '../src/pi/secretary-types';

function setup(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const context = {
    owner: 'a',
    paused: false,
    now: Date.now(),
    link:undefined as 'update'|'correction'|'resolved'|undefined,
    fail: false,
    sendFail: false,
    readable: true,
    hang: undefined as Promise<void> | undefined,
  };
  const sample: Sample = { identity: 'first', messages: [] };
  const inputs: string[] = [],
    sends: string[][] = [];
  const create = () =>
    new Secretary(
      db,
      {
        available: (owner) => owner === context.owner,
        paused: () => context.paused,
        wechat: () => context.readable,
        changed: () => {},
        analyze: async (_owner, s) => {
          inputs.push(s);
          if (context.hang) await context.hang;
          if (context.fail) throw Error();
          return {
            ...(context.link && {relation:context.link,related:'1'}),
            summary: '核对采购单',
            action: '整理进度表',
            draft: '已收到，核对后反馈。',
            due: context.now + 120000,
            important: true,
          };
        },
        prepare: () => 'chat1',
      },
      {
        read: async () => sample,
        reply: async (w, account, id, text, key) => {
          sends.push([w.target, account, id, text, key]);
          if (context.sendFail) throw Error('unknown');
          return 'om_out';
        },
      },
      () => context.now,
    );
  let service = create();
  const ownerId = 'a';
  const run = (req: InboxRequest, permit = false) => service.change(req, async () => permit);
  const watch = (channel: InboxWatch['channel'] = 'feishu') =>
    run({
      ownerId,
      op: 'watch',
      channel,
      target: channel === 'feishu' ? 'oc_test1' : '测试独立窗口',
      label: '进度跟进',
      goal: '及时核实交付日期',
    });
  const append = (id: string, actor = 'ou_sender') => {
    const m: InboxMessage = { id, actor, sender: '测试同事', at: context.now, body: '订单核对 ' + id };
    sample.messages.push(m);
    return m;
  };
  const tick = async () => {
    context.now += 60001;
    await service.tick(ownerId);
    return service.view(ownerId);
  };
  return {
    db,
    context,
    sample,
    inputs,
    sends,
    watch,
    append,
    tick,
    run,
    ownerId,
    view: () => service.view(ownerId),
    service: () => service,
    restart: () => {
      service = create();
    },
  };
}
test('首次建立基线，增量按人合并，跨重启跟进，已完成后不重复提醒', async (t) => {
  const h = setup(t);
  h.append('om_old');
  await h.watch();
  assert.equal(h.inputs.length, 0);
  h.append('om_first');
  h.append('om_second');
  h.append('om_other', 'ou_b');
  const box = await h.tick();
  assert.equal(box.items.length, 2);
  assert.equal(h.inputs.length, 2);
  assert.doesNotMatch(h.inputs.join(''), /om_old/);
  assert.equal(JSON.parse(h.inputs[0]!).messages.length, 2);
  assert.doesNotMatch(JSON.stringify(box), /fingerprint|messageId|ou_sender|account|seen/);
  h.restart();
  await h.tick();
  await h.tick();
  assert.equal(h.inputs.length, 2);
  assert.equal(h.service().due('a').length, 2);
  const item = h.view().items[0]!;
  await h.run({ ownerId: 'a', op: 'done', id: item.id, version: item.version });
  assert.equal(h.service().due('a').length, 1);
  await assert.rejects(h.run({ ownerId: 'a', op: 'reopen', id: item.id, version: item.version }));
  assert.deepEqual(h.sends, []);
});
test('取消不发送，编辑后的文本绑定到精确目标，不重复发送；重启仍有效', async (t) => {
  const h = setup(t);
  await h.watch();
  h.append('om_A');
  const item = (await h.tick()).items[0]!;
  const request = {
    ownerId: 'a',
    op: 'send',
    id: item.id,
    text: '我已收到，稍后再确认。',
    version: item.version,
  } as const;
  const after = await h.run(request);
  assert.equal(after.items[0]?.delivery, 'none');
  assert.deepEqual(h.sends, []);
  const confirmed = { ...request, version: after.items[0]!.version };
  const sent = await h.run(confirmed, true);
  assert.equal(sent.items[0]?.delivery, 'sent');
  assert.deepEqual(h.sends, [['oc_test1', 'first', 'om_A', request.text, item.id]]);
  h.restart();
  await assert.rejects(h.run({ ...request, version: h.view().items[0]!.version }, true));
  assert.equal(h.sends.length, 1);
});
test('确认时发生编辑、新来信、换号或撤回时均拒绝派发', async (t) => {
  const h = setup(t);
  await h.watch();
  const a = h.append('om_a');
  const i = (await h.tick()).items[0]!;
  const send = () =>
    h.run({ ownerId: 'a', op: 'send', id: i.id, version: i.version, text: '已收到。' }, true);
  h.sample.identity = 'other';
  await assert.rejects(send());
  h.sample.identity = 'first';
  h.append('om_b');
  await assert.rejects(send());
  h.sample.messages.pop();
  a.body = 'edited';
  await assert.rejects(send());
  h.sample.messages = [];
  await assert.rejects(send());
  assert.equal(h.sends.length, 0);
});
test('发送回执不明或进程中断时不重放', async (t) => {
  const h = setup(t);
  await h.watch();
  h.append('om_a');
  const i = (await h.tick()).items[0]!;
  h.context.sendFail = true;
  const req = { ownerId: 'a', op: 'send', id: i.id, text: '收到', version: i.version } as const;
  await h.run(req, true);
  assert.equal(h.view().items[0]?.delivery, 'uncertain');
  h.restart();
  await assert.rejects(h.run({ ...req, version: h.view().items[0]!.version }, true));
  h.db.exec("UPDATE doro_secretary SET data=json_set(data,'$.items[0].delivery','sending')");
  h.restart();
  assert.equal(h.view().items[0]?.delivery, 'uncertain');
  assert.equal(h.sends.length, 1);
});
test('撤销关注、暂停、换助理与初始化使在途模型响应作废', async (t) => {
  const h = setup(t);
  await h.watch();
  const id = h.view().watches[0]!.id;
  h.append('om_first');
  let unfreeze!: () => void;
  h.context.hang = new Promise((resolve) => {
    unfreeze = resolve;
  });
  const old = h.tick();
  await new Promise((r) => setImmediate(r));
  await h.run({ op: 'pause', ownerId: 'a', id });
  unfreeze();
  await assert.rejects(old);
  assert.deepEqual(h.view().items, []);
  h.context.hang = undefined;
  await h.run({ op: 'resume', ownerId: 'a', id });
  await h.tick();
  assert.equal(h.view().items.length, 0);
  h.append('om_latest');
  await h.tick();
  assert.equal(h.view().items.length, 1);
  await h.run({ op: 'disconnect', ownerId: 'a', id });
  assert.equal(h.view().items.length, 0);
  await h.watch();
  h.service().reset('a');
  assert.equal(h.view().watches.length, 0);
  h.context.owner = 'b';
  await assert.rejects(h.run({ op: 'read', ownerId: 'a' }));
});
test('微信来源不允许自动发送，模型异常可恢复，独立普通会话需用户确认', async (t) => {
  const h = setup(t);
  await h.watch('wechat');
  h.context.fail = true;
  h.append('test1');
  await h.tick();
  assert.ok(h.view().watches[0]?.problem);
  h.context.fail = false;
  const item = (await h.tick()).items[0]!;
  const a = { id: item.id, ownerId: 'a', version: item.version };
  await assert.rejects(h.run({ ...a, op: 'send', text: '收到。' }, true));
  const canceled = (await h.run({ ...a, op: 'prepare' })).items[0]!;
  assert.equal(canceled.sessionId, undefined);
  const prepared = await h.run({ ...a, op: 'prepare', version: canceled.version }, true);
  assert.equal(prepared.items[0]!.sessionId, 'chat1');
  assert.equal(h.sends.length, 0);
});
test('飞书适配器只允许用户身份、按指定会话读取、排除本人和撤回，发送只使用指定原消息', async () => {
  const calls: string[][] = [];
  let available = true;
  const source = createSources(async (args) => {
    calls.push(args);
    if (args[0] === 'auth') return { appId: 'app', identities: { user: { available, openId: 'ou_self' } } };
    assert.ok(args.includes('user') && !args.includes('bot'));
    if (args[1] === '+messages-reply')
      return { ok: true, data: { chat_id: 'oc_test', message_id: 'om_receipt' } };
    const m = {
      msg_type: 'text',
      message_id: 'om_from',
      create_time: Date.now(),
      sender: { id: 'ou_other', name: '测试' },
      content: 'hello',
    };
    return {
      ok: true,
      data: {
        messages: [
          m,
          { ...m, deleted: true },
          { ...m, sender: { id: 'ou_self' } },
          { ...m, msg_type: 'image' },
        ],
      },
    };
  });
  const w: InboxWatch = {
    id: 'watch',
    target: 'oc_test',
    channel: 'feishu',
    goal: '整理',
    label: '测试',
    paused: false,
  };
  const signal = new AbortController().signal;
  const r = await source.read(w, signal);
  assert.equal(r.messages.length, 1);
  assert.ok(calls[1]?.includes('oc_test'));
  assert.equal(await source.reply(w, r.identity, 'om_from', '- test', 'receipt-1', signal), 'om_receipt');
  assert.ok(calls.at(-1)?.includes('--text=- test'));
  assert.ok(calls.at(-1)?.includes('om_from'));
  available = false;
  await assert.rejects(source.read(w, signal), /用户身份/);
});

test('微信只消费可见窗口最后一行之后的新内容，翻阅历史不形成新事项', async (t) => {
  const h = setup(t);
  const tail = h.append('last');
  await h.watch('wechat');
  h.sample.messages = [];
  h.append('history');
  await h.tick();
  assert.equal(h.inputs.length, 0);
  h.sample.messages = [tail];
  await h.tick();
  assert.equal(h.inputs.length, 0);
  h.append('later');
  const v = await h.tick();
  assert.equal(v.items.length, 1);
  assert.match(v.items[0]!.excerpt, /later/);
});
test('本地改稿不触发发送，过期版本不能覆盖，跨日提醒和恢复重启后仍有效', async (t) => {
  const h = setup(t);
  const v = await h.run({ ownerId: 'a', op: 'analyze', goal: '跟踪', label: 'test', body: '请准备交接资料' });
  const i = v.items[0]!,
    request = { ownerId: 'a', op: 'draft', id: i.id, version: i.version, text: '核对后回复' } as const;
  const edited = (await h.run(request)).items[0]!;
  await assert.rejects(h.run({ ...request, text: '过期文本' }));
  const until = h.context.now + 86400000;
  await h.run({ ownerId: 'a', op: 'snooze', id: i.id, version: edited.version, until });
  h.restart();
  h.context.now = until;
  const now = await h.tick();
  assert.equal(now.items[0]?.draft, '核对后回复');
  assert.ok(now.items[0]?.reminded);
  assert.equal(h.service().due('a').length, 1);
  assert.equal(h.sends.length, 0);
});

test('高峰期多批来信故障恢复时不漏收、不重复，推迟跟进不移动交付截止时间', async t=>{
  const h=setup(t);
  await h.watch();
  for(let i=0;i<52;i++)h.append('om_'+i);
  const first=await h.tick();
  assert.match(first.watches[0].problem!,/28 条/);
  assert.equal(first.items.length,1);
  const item=first.items[0];
  assert.equal(item.deadline,item.due);
  assert.equal(item.reminderOrigin,'inferred_deadline');
  await h.run({op:'snooze',ownerId:'a',version:item.version,id:item.id,until:h.context.now+600000});
  h.restart();
  h.context.fail=true;
  await h.tick();
  h.context.fail=false;
  const second=await h.tick();
  assert.match(second.watches[0].problem!,/4 条/);
  const final=await h.tick();
  assert.equal(final.watches[0].problem,undefined);
  assert.equal(final.items.length,3);
  assert.equal(final.items.at(-1)!.deadline,item.due);
  assert.notEqual(final.items.at(-1)!.due,item.due);
  assert.equal(final.items.at(-1)!.reminderOrigin,'user');
  const seen=h.inputs.filter((_,i)=>i!==1).flatMap(row=>JSON.parse(row).messages.map((m:InboxMessage)=>m.body));
  assert.deepEqual(seen,h.sample.messages.map(m=>m.body));
  assert.equal((await h.tick()).items.length,3);
  assert.deepEqual(h.sends,[]);
});

test('同名用户分开判断，改期保留旧草稿与独立提醒，外部解决消息不能自行关闭事项',async t=>{
 const h=setup(t);
 await h.watch();h.append('om_start','ou_one');h.append('om_more','ou_one');
 const first=(await h.tick()).items[0];
 assert.equal(first.evidence?.length,2);
 const until=h.context.now+86400000;
 const edited=(await h.run({ownerId:'a',id:first.id,version:first.version,op:'draft',text:'个人修改的回复'})).items[0];
 const {items:[scheduled]}=await h.run({ownerId:'a',op:'snooze',id:first.id,version:edited.version,until});
 h.context.link='correction';
 h.append('om_diff','ou_two');
 const second=await h.tick();
 assert.equal(second.items.length,2);
 assert.equal(JSON.parse(h.inputs.at(-1)!).prior,undefined);
 h.restart();
 h.append('om_shift','ou_one');
 const updated=await h.tick();
 const i=updated.items[0];
 assert.equal(updated.items.length,2);
 assert.equal(i.id,first.id);
 assert.equal(i.due,until);
 assert.notEqual(i.deadline,first.deadline);
 assert.equal(i.history?.[0].draft,'个人修改的回复');
 assert.equal(i.history?.[0].deadline,first.deadline);
 assert.equal(i.reminderOrigin,'user');
 assert.equal(i.version,scheduled.version+1);
 const prompt=JSON.parse(h.inputs.at(-1)!);
 assert.equal(prompt.prior.length,1);
 assert.match(prompt.prior[0].excerpt,/om_start/);
 assert.doesNotMatch(h.inputs.at(-1)!,/ou_one|om_diff|个人修改/);
 assert.doesNotMatch(JSON.stringify(i),/actorKey|fingerprint/);
 await assert.rejects(h.run({ownerId:'a',op:'send',version:scheduled.version,id:first.id,text:'旧草稿'},true),/变化/);
 h.context.link='resolved';
 h.append('om_latest','ou_one');
 const last=(await h.tick()).items[0];
 assert.equal(last.history?.length,2);
 assert.equal(last.state,'open');
 assert.equal(last.delivery,'none');
 assert.deepEqual(h.sends,[]);
});
for (const channel of ['wechat','feishuWindow'] as const) {
 test(channel+' 独立窗口连续来信和复现的短尾词，不读整段历史或投递消息', async t=>{
  const h=setup(t);
  h.append('start');h.append('same');
  await h.watch(channel);
  h.append('important');h.append('same');
  const first=(await h.tick()).items[0];
  assert.match(first.excerpt,/important/);
  assert.equal(first.channel,channel);
  h.context.link='update';
  h.append('second');
  const newest=(await h.tick()).items;
  assert.equal(newest.length,1);
  assert.equal(newest[0].history?.length,1);
  await assert.rejects(h.run({op:'send',version:newest[0].version,id:first.id,text:'更新',ownerId:'a'},true));
  assert.deepEqual(h.sends,[]);
  const before=h.inputs.length;
  h.context.readable=false;h.append('third');
  await h.tick();assert.equal(h.inputs.length,before);
  assert.doesNotMatch(JSON.stringify(h.view().watches),/boundary|tail|seen|account/);
 });
}
test('独立窗口只走精确标题的本机读取，不访问飞书身份，不回传外部标识',async()=>{
 const events:unknown[]=[];
 const source=createSources(async()=>{throw Error('不能请求 CLI')},async(action,args)=>{
  events.push([action,args]);return {texts:['请核对交付时间','日期已经调整']};
 });
 for(const channel of ['wechat','feishuWindow'] as const){
  const sample=await source.read({channel,id:'id',target:'测试窗口',label:'来源',paused:false,goal:'核对任务'},new AbortController().signal);
  assert.equal(sample.messages.length,2);
  assert.match(sample.messages[0].sender,/方向待核对/);
 }
 assert.deepEqual(events,[['wechatRead',{title:'测试窗口'}],['feishuRead',{title:'测试窗口'}]]);
});
