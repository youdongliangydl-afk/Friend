import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mmxInput, mmxResponse } from '../src/pi/mmx-messages';
import { mmxCatalog } from '../src/pi/mmx-cli';

const model = 'MiniMax-M4';
const candidates = [model, 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'];

function toolUse() {
  return {
    type: 'tool_use',
    id: 'toolu_lookup_1',
    name: 'lookup_city',
    input: { city: '北京' },
  };
}

function request() {
  const call = toolUse();
  return {
    model,
    max_tokens: 321,
    system: [{ type: 'text', text: '用中文回答。' }],
    tools: [{ name: call.name, input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '查询城市天气。' }] },
      { role: 'assistant', content: [call] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: call.id, content: '天气晴朗。' }],
      },
    ],
  };
}

function reply() {
  return {
    id: 'msg_test_1',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: '第一行\n第二行' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 17, output_tokens: 5 },
  };
}

async function readEvents(response: Response) {
  assert.ok(response.ok);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream(?:\s*;|$)/i);

  const frames = (await response.text()).replace(/\r\n?/g, '\n').split(/\n\n+/);
  return frames.flatMap(frame => {
    const data = frame.split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''))
      .join('\n');
    return data ? [JSON.parse(data)] : [];
  });
}

test('mmxInput 保留系统文本、对话顺序、工具参数和结果', () => {
  const body = request();
  const result = mmxInput(body, model);
  assert.equal(result.maxTokens, body.max_tokens);
  assert.ok(Array.isArray(result.tools));
  assert.ok(result.tools.every(tool => typeof tool === 'string'));
  assert.ok(result.tools.some(tool => tool.includes('lookup_city')));
  assert.ok(Array.isArray(result.messages));

  const history = JSON.stringify(result.messages);
  for (const text of ['用中文回答。', '查询城市天气。', 'lookup_city', '北京', '天气晴朗。']) {
    assert.ok(history.includes(text), `历史缺少 ${text}`);
  }
  assert.ok(history.indexOf('查询城市天气。') < history.indexOf('北京'));
  assert.ok(history.indexOf('北京') < history.indexOf('天气晴朗。'));
});

test('mmxInput 拒绝错型号、图片和未配对的工具历史', () => {
  const body = request();
  const [question, call, result] = body.messages;
  const image = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=',
    },
  };
  const wrongResult = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_other', content: '天气晴朗。' }],
  };

  for (const [label, invalid] of [
    ['错型号', { ...body, model: 'DeepSeek-Flash' }],
    ['图片', { ...body, messages: [{ role: 'user', content: [image] }] }],
    ['只有调用', { ...body, messages: [question, call] }],
    ['只有结果', { ...body, messages: [result] }],
    ['关联 ID 不符', { ...body, messages: [question, call, wrongResult] }],
  ] as const) {
    assert.throws(() => mmxInput(invalid, model), label);
  }
});

test('mmxResponse 输出完整文本 SSE，保留消息标识、停止原因和真实用量', async () => {
  const value = reply();
  const events = await readEvents(await mmxResponse(value, model));
  const start = events[0];
  const end = events.find(e => e.type === 'message_delta');

  assert.equal(start?.type, 'message_start');
  assert.equal(start.message.id, value.id);
  assert.equal(start.message.model, model);
  assert.equal(start.message.role, 'assistant');
  assert.equal(start.message.usage.input_tokens, 17);
  assert.equal(end?.usage?.output_tokens, 5);
  assert.equal(end?.delta?.stop_reason, 'end_turn');
  assert.equal(events[events.length - 1]?.type, 'message_stop');

  const text = events.map(e => {
    if (e.type === 'content_block_start') return e.content_block.text ?? '';
    if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') return e.delta.text;
    return '';
  }).join('');
  assert.equal(text, value.content[0].text);
});

test('mmxResponse 不为缺失的 usage 编造计数', async () => {
  const { usage: _usage, ...withoutUsage } = reply();
  const response=mmxResponse(withoutUsage,model);
  assert.ok(response.ok);

  const events = await readEvents(response);
  assert.ok(events.some(e => e.type === 'message_start'));
  for (const event of events) {
    for (const usage of [event.message?.usage, event.usage]) {
      assert.equal(usage?.input_tokens ?? null, null);
      assert.equal(usage?.output_tokens ?? null, null);
    }
  }
});

test('mmxResponse 的 input_json_delta 可按块索引重组为原始工具参数', async () => {
  const call = toolUse();
  const value = { ...reply(), content: [call], stop_reason: 'tool_use' };
  const events = await readEvents(await mmxResponse(value, model));
  const start = events.find(e => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
  assert.ok(start);
  assert.equal(start.content_block.id, call.id);
  assert.equal(start.content_block.name, call.name);

  const deltas = events.filter(e =>
    e.type === 'content_block_delta' && e.index === start.index && e.delta.type === 'input_json_delta',
  );
  assert.ok(deltas.length > 0);
  assert.ok(deltas.every(e => typeof e.delta.partial_json === 'string'));
  assert.deepEqual(JSON.parse(deltas.map(e => e.delta.partial_json).join('')), call.input);
  assert.ok(events.some(e => e.type === 'content_block_stop' && e.index === start.index));
  assert.equal(events.find(e => e.type === 'message_delta')?.delta?.stop_reason, 'tool_use');
});

test('mmxResponse 拒绝错型号、空内容和相互矛盾的工具停止原因', async () => {
  const value = reply();
  for (const [label, invalid] of [
    ['错型号', { ...value, model: 'DeepSeek-Flash' }],
    ['空内容', { ...value, content: [] }],
    ['工具停止但没有调用', { ...value, stop_reason: 'tool_use' }],
    ['有调用却正常结束', { ...value, content: [toolUse()], stop_reason: 'end_turn' }],
  ] as const) {
    const accepted = await Promise.resolve()
      .then(() => mmxResponse(invalid, model))
      .then(response => response.ok, () => false);
    assert.equal(accepted, false, label);
  }
});

test('mmxCatalog 在有效计划无型号时按官方顺序返回三个候选，无提示', () => {
  for (const region of ['cn', 'global'] as const) {
    const { plan, catalog } = mmxCatalog(region, { plan_active: true });
    assert.equal(plan.region, region);
    assert.deepEqual(plan.hints, []);
    assert.deepEqual(catalog.map(entry => entry.id), candidates);
    for (const entry of catalog) {
      assert.equal(entry.contextWindow, 1_000_000);
      assert.equal(entry.supportsImages,false);
      assert.equal(entry.denied, false);
    }
  }
});

test('mmxCatalog 仅按 model_name 精确匹配提示，排除 Highspeed，保留明确拒绝', () => {
  const { plan, catalog } = mmxCatalog('cn', {
    plan_active: true,
    model_remains: [
      { model_name: 'DeepSeek-Flash', has_access: true },
      { name: model, has_access: true },
      { model_name: 'minimax-m3.1-flash', has_access: true },
      { model_name: 'MiniMax-M4-Highspeed', has_access: true },
    ],
  });
  assert.deepEqual(plan.hints, ['DeepSeek-Flash']);
  assert.ok(catalog.every(entry => !/highspeed/i.test(entry.id)));

  const denied = mmxCatalog('cn', {
    plan_active: true,
    model_remains: [{ model_name: model, has_access: false }],
  });
  assert.equal(denied.catalog.find(entry => entry.id === model)?.denied, true);
});

test('mmxCatalog 拒绝停用计划、空查询和区域冲突', () => {
  assert.throws(() => mmxCatalog('cn', { active: false }));
  assert.throws(() => mmxCatalog('cn', {}));
  assert.throws(() => mmxCatalog('cn', { plan_active: true, region: 'global' }));
});
test('only explicit exhausted periods restrict a model, not zero counters, missing or unlimited flags',()=>{
  for(const region of ['cn','global'] as const){
    const row=(model_name:string,current_interval_status?:number,current_weekly_status?:number)=>({
      model_name,current_interval_status,current_weekly_status,current_interval_usage_count:0,current_weekly_usage_count:0,
    });
    for(const [i,w,expected] of [[2,3,'当前时段'],[1,2,'本周'],[2,2,'当前时段及本周']] as const){
      const {plan,catalog}=mmxCatalog(region,{model_remains:[row(model,i,w),row(candidates[1],3,3),row(candidates[2])]});
      assert.equal(plan.exhausted[model],expected+'额度已用尽');
      assert.deepEqual(plan.unavailable,[model]);assert.equal(catalog.some(x=>x.denied),false);
    }
    assert.deepEqual(mmxCatalog(region,{model_remains:[row(model,3,3)]}).plan.unavailable,[]);
  }
});

import {mmxSuggested, mmxInitialModel, mmxSource} from '../src/pi/mmx-contract';
test('official general pool, explicit denials, ambiguous groups, recovery and opt-in defaults in both regions',()=>{
 for(const region of ['cn','global'] as const){
  const bucket=(current_interval_status:number,current_weekly_status:number)=>({
    model_name:'general',current_interval_status,current_weekly_status,
    current_weekly_usage_count:0,current_interval_usage_count:0,
  });
  for(const [i,w,eligible] of [[1,1,candidates],[3,3,candidates],[2,1,[model,'DeepSeek-Flash']],[1,2,[]],[2,2,[]],[3,2,[]]] as const){
    const {plan,catalog}=mmxCatalog(region,{model_remains:[bucket(i,w)]});
    assert.deepEqual(plan.hints,[]);assert.deepEqual(catalog.map(m=>m.id),candidates);
    assert.deepEqual(candidates.filter(id=>mmxSuggested(plan,id)),eligible);
    assert.equal(mmxInitialModel(plan,candidates.map(model=>({model})),true),eligible[0]??'');
    assert.equal(mmxInitialModel(plan,candidates.map(model=>({model})),false),'');
    assert.equal(mmxSource(plan,model),'套餐目录');
    if(w===2)assert.equal(Object.keys(plan.exhausted).length,3);
  }
  const {plan}=mmxCatalog(region,{model_remains:[bucket(2,1),{model_name:model,has_access:false}]});
  assert.equal(mmxInitialModel(plan,candidates.map(model=>({model})),true),'DeepSeek-Flash');
  assert.equal(mmxInitialModel(plan,[],true),'');
  for(const model_remains of [[{model_name:'unknown'}],[{model_name:'general'}],[bucket(1,0)],[],[bucket(1,1),bucket(3,2)]]){
    const {plan}=mmxCatalog(region,{model_remains,plan_active:true});
    assert.ok(!candidates.some(m=>mmxSuggested(plan,m)));
  }
 }
});

import {contextCounters} from '../src/pi/context-counters';
test('MiniMax forwards cache lifetime and terminal totals to the original counter verifier',async()=>{
  const base={input_tokens:100,cache_read_input_tokens:900,cache_creation_input_tokens:0,output_tokens:80};
  const split={ephemeral_5m_input_tokens:30,ephemeral_1h_input_tokens:20};
  for(const [input,complete,cache,total] of [
    [base,true,true,1080],
    [{...base,total_tokens:9999},false,true,undefined],
    [{...base,cache_creation:split},false,false,undefined],
    [{...base,cache_creation:split,cache_creation_input_tokens:50,total_tokens:1130},true,true,1130],
    [{input_tokens:100,output_tokens:80},false,false,undefined],
  ] as const){
    const counters=contextCounters('anthropic-messages');
    for(const event of await readEvents(mmxResponse({...reply(),usage:input},model)))counters.observe(event);
    const writes='cache_creation_input_tokens' in input?input.cache_creation_input_tokens:0;
    const reads='cache_read_input_tokens' in input?input.cache_read_input_tokens:0;
    assert.deepEqual(counters.check({input:100,cacheRead:reads,cacheWrite:writes,output:80,total:180+reads+writes}),
      {complete,cacheReported:cache});
    assert.equal(counters.totals().total,total);
  }
});
