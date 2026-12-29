import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { captureContext, takeContextStamp } from '../src/pi/context-capture';
import { contextCounters } from '../src/pi/context-counters';
import { contextUsage } from '../src/pi/context-usage';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import { ProviderAttempts, type UsageEvent } from '../src/pi/provider-usage';
import { ReviewUsage, installReviewUsage } from '../src/pi/review-usage';
import { sessionMetrics } from '../src/pi/session-metrics';

const target = { model: 'fixture', service: 'service', limit: 10000 };
const full = { prompt_tokens: 1000, completion_tokens: 80, total_tokens: 1080 };

async function chat(raw: object, total: number | undefined) {
  const { model } = nativeModel({
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', model: target.model,
    apiKey: 'fixture', contextWindow: target.limit, maxOutputTokens: 500,
  });
  const context = normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] });
  const capture = captureContext(model, context, undefined, target.service);
  const events: UsageEvent[] = [];
  const attempt = new ProviderAttempts({ requestId: 'q', operationId: 'o', revision: 1 }, 'agent', false, e => events.push(e));
  const data = [{ choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }, { choices: [], usage: raw }];
  const body = data.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n';
  const stream = await streamConfiguredModel(model, context, capture.options({
    apiKey: 'fixture', maxRetries: 0, fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  }), undefined, undefined, attempt);
  const message = await stream.result();
  assert.equal(message.stopReason, 'stop');
  const unchanged = structuredClone(message.usage);
  capture.finish(message);
  Object.assign(message, { forestContext: takeContextStamp(message) });
  assert.equal(events.length, 2);
  const end = events[1];
  assert.ok(end.phase === 'finish');
  assert.equal(end.tokens, total);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE sessions(id TEXT); INSERT INTO sessions VALUES('s');" +
      "CREATE TABLE pi_input_handoffs(sid,request_id,revision,operation_id,phase);" +
      "INSERT INTO pi_input_handoffs VALUES('s','q',1,'o','received')");
    installReviewUsage(db);
    const rows = new ReviewUsage(db);
    assert.ok(rows.bind('s', 'q', { owner:'s', delegationId:'q', role:'main' }));
    for (const event of events) assert.ok(rows.record('s', event));
    assert.equal(rows.record('s', end), false);
    const summary = rows.summarize('s', 'q');
    assert.equal(summary.knownTokens, total ?? 0);
    assert.equal(summary.missingUsage, total === undefined ? 1 : 0);
    assert.equal(summary.requests, 1);
  } finally { db.close(); }
  const row: SessionEntry = { type:'message', message, id:'a', parentId:null, timestamp:new Date(1).toISOString() };
  const persisted = JSON.parse(JSON.stringify(row));
  const metrics = sessionMetrics([row], [row]);
  assert.deepEqual(metrics, sessionMetrics([persisted], [persisted]));
  assert.equal(metrics.total, total);
  assert.deepEqual(message.usage, unchanged);
  return { row, metrics, ring: contextUsage([row], target) };
}

test('out-of-range hits cannot turn 1080 into 2080 or 80 into 480 anywhere in the captured pipeline',async()=>{
  for (const [input,hit] of [[1000,2000],[0,400]]) {
    const {metrics,ring}=await chat({...full,prompt_tokens:input,total_tokens:input+80,prompt_cache_hit_tokens:hit},input+80);
    assert.equal(metrics.cacheHitPercent,undefined);
    assert.equal(metrics.combinedInput,input);
    assert.equal(metrics.outputTotal,80);
    assert.equal(metrics.uncachedTotal,undefined);
    assert.equal(ring?.cache,undefined);
  }
});

test('missing, negative or inconsistent whole counts stay unknown, never charged as a known subtotal',async()=>{
  for (const prompt_tokens of [undefined,-100]) {
    const {metrics}=await chat({...full,prompt_tokens,prompt_cache_hit_tokens:400},undefined);
    assert.equal(metrics.missingTotals,1);
    assert.equal(metrics.cacheReadTotal,undefined);
  }
  const {metrics}=await chat({...full,prompt_cache_hit_tokens:400,total_tokens:901},undefined);
  assert.equal(metrics.cacheHitPercent,40);
  assert.equal(metrics.missingTotals,1);
});

test('missing cache and conflicting aliases do not dilute the ratio, explicit zero participates',async()=>{
  const ok=await chat({...full,prompt_cache_hit_tokens:400},1080);
  const missing=await chat(full,1080);
  const conflict=await chat({...full,prompt_cache_hit_tokens:400,prompt_tokens_details:{cached_tokens:950}},1080);
  const zero=await chat({...full,prompt_cache_hit_tokens:0},1080);
  assert.equal(missing.metrics.cacheHitPercent,undefined);
  assert.equal(zero.metrics.cacheHitPercent,0);
  assert.equal(conflict.metrics.cacheHitPercent,undefined);
  const rows=[ok.row,missing.row,conflict.row];
  const metrics=sessionMetrics(rows,rows);
  assert.deepEqual([metrics.total,metrics.inputTotal,metrics.cacheReadTotal,metrics.cacheHitPercent,metrics.missingCache],
    [3240,1000,400,40,2]);
  rows.push(zero.row);
  assert.equal(sessionMetrics(rows,rows).cacheHitPercent,20);
});

test('Messages creation tiers are not a synthetic total and a cumulative output decrease invalidates only the window and total',()=>{
  for (const write of [null,undefined,3000]) {
    for(const prior of [100,490]){
      const counters=contextCounters('anthropic-messages');
      counters.observe({type:'message_start',message:{usage:{input_tokens:1000,cache_read_input_tokens:6000,
        cache_creation_input_tokens:write,cache_creation:{ephemeral_5m_input_tokens:2000,ephemeral_1h_input_tokens:1000}}}});
      counters.observe({type:'message_delta',delta:{},usage:{output_tokens:prior}});
      for(let i=0;i<2;i++)counters.observe({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:240}});
      counters.observe({type:'message_stop'});
      const valid=prior<240&&write===3000;
      assert.equal(counters.totals().total,valid?10240:undefined);
      assert.deepEqual(counters.check({input:1000,cacheRead:6000,cacheWrite:write??0,output:240,total:7240+(write??0)}),
        {complete:valid,cacheReported:write===3000});
    }
  }
});
