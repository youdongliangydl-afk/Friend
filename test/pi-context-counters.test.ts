import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { captureContext, takeContextStamp } from '../src/pi/context-capture';
import { contextCounters } from '../src/pi/context-counters';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import type { ModelApi } from '../src/pi/shared';

const context = normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 0 }] });
const complete = { complete: true, cacheReported: true };
const windowOnly = { complete: true, cacheReported: false };
const cacheOnly = { complete: false, cacheReported: true };
const unknown = { complete: false, cacheReported: false };

// Use the installed Pi adapter and raw SSE bytes. Only the HTTP response is simulated.
async function replay(api: ModelApi, events: Record<string, unknown>[], name = 'fixture') {
  const { model } = nativeModel({
    api, model: name, apiKey: 'synthetic', baseUrl: 'http://127.0.0.1:1/v1',
    contextWindow: 10000, maxOutputTokens: 500,
  });
  const capture = captureContext(model, context);
  const body = events.map(event => (event.type ? 'event: ' + event.type + '\n' : '') +
    'data: ' + JSON.stringify(event) + '\n\n').join('') +
    (api === 'openai-completions' ? 'data: [DONE]\n\n' : '');
  let requests = 0;
  const stream = await streamConfiguredModel(model, context, capture.options({
    apiKey: 'synthetic', maxRetries: 0, fetch: async () => {
      requests++;
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  }));
  const message = await stream.result();
  assert.equal(requests, 1);
  assert.ok(['stop', 'length'].includes(message.stopReason), message.errorMessage);
  capture.finish(message);
  const stamp = takeContextStamp(message);
  assert.ok(stamp);
  const { input, cacheRead, cacheWrite, output } = message.usage;
  const prompt = input + cacheRead + cacheWrite;
  if (stamp.parts) assert.equal(Object.values(stamp.parts).reduce((sum, value) => sum + value, 0), prompt + output);
  return {
    evidence: { complete: stamp.complete, cacheReported: stamp.cacheReported },
    counts: { prompt, output, cacheRead, cacheWrite },
  };
}

const stop = { index: 0, delta: { content: 'OK' }, finish_reason: 'stop' };
const chat = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
const deepseek = { ...chat, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 };
const expected = { prompt: 1000, output: 100, cacheRead: 900, cacheWrite: 0 };

test('Chat terminal choice usage and trailing usage drive the same window and cache across aliases', async () => {
  for (const events of [
    [{ choices: [{ ...stop, usage: { ...chat, cached_tokens: 900 } }] }],
    [{ choices: [stop], usage: { ...chat, prompt_tokens_details: { cached_tokens: 900 } } }],
    [{ choices: [stop] }, { choices: [], usage: deepseek }],
    [{ choices: [stop] }, { choices: [], usage: { ...deepseek, cached_tokens: 900,
      prompt_tokens_details: { cached_tokens: 900 }, cost: 314.159, completion_tokens_details: { reasoning_tokens: 50 } } }],
  ]) {
    assert.deepEqual(await replay('openai-completions', events), { evidence: complete, counts: expected });
  }
});

test('DeepSeek aliases, misses and totals must agree independently without inferring hits from prices or misses', async () => {
  for (const [usage, evidence] of [
    [{ ...deepseek, prompt_tokens_details: { cached_tokens: 800 } }, windowOnly],
    [{ ...deepseek, cached_tokens: 0 }, windowOnly],
    [{ ...deepseek, prompt_cache_miss_tokens: 200 }, windowOnly],
    [{ ...deepseek, prompt_cache_miss_tokens: '100' }, windowOnly],
    [{ ...chat, prompt_cache_miss_tokens: 1000 }, windowOnly],
    [{ ...chat, cost: { cacheRead: 90 }, total_cost: 10 }, windowOnly],
    [{ ...deepseek, total_tokens: 1001 }, cacheOnly],
    [{ ...deepseek, completion_tokens: null, total_tokens: null }, cacheOnly],
    [{ ...chat, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000 }, complete],
    [{ ...chat, prompt_cache_hit_tokens: 1001 }, unknown],
  ] as const) {
    const result = await replay('openai-completions', [{ choices: [stop], usage }], 'deepseek-fixture');
    assert.deepEqual(result.evidence, evidence, JSON.stringify(usage));
  }
});

test('coexisting top-level and choice counters only certify fields they agree on', async () => {
  for (const [usage, flags] of [
    [deepseek, complete], [{ ...chat, cached_tokens: 800 }, windowOnly],
    [{ ...deepseek, prompt_tokens: 1100 }, unknown], [{ ...deepseek, completion_tokens: 80 }, cacheOnly],
  ] as const) {
    const result = await replay('openai-completions', [{ choices: [{ ...stop, usage }], usage: deepseek }]);
    assert.deepEqual(result.evidence, flags);
  }
});

test('Responses measures final input including reads and writes once, and accepts confirmed output length stops', async () => {
  const usage = { input_tokens: 1000, output_tokens: 100, total_tokens: 1100,
    input_tokens_details: { cached_tokens: 900, cache_write_tokens: 70 },
    output_tokens_details: { reasoning_tokens: 25 } };
  const response = {
    id: 'r', status: 'completed', usage,
    output: [{ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
  };
  for (const event of [
    { type: 'response.completed', response },
    { type: 'response.incomplete', response: { ...response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
  ]) {
    assert.deepEqual(await replay('openai-responses', [event]), {
      evidence: complete, counts: { ...expected, cacheWrite: 70 },
    });
  }
  const contradiction = { ...response, usage: { ...usage, total_tokens: 1101 } };
  assert.deepEqual((await replay('openai-responses', [{ type: 'response.completed', response: contradiction }])).evidence, cacheOnly);
});

function messages(initial: object, final: object) {
  return [
    { type: 'message_start', message: { id: 'a', model: 'fixture', role: 'assistant', content: [], usage: initial } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: final },
    { type: 'message_stop' },
  ];
}

test('Anthropic and MiniMax Messages use distinct reads, creations and uncached input, and the final cumulative output', async () => {
  const initial = { input_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 60,
    cache_creation: { ephemeral_1h_input_tokens: 15, ephemeral_5m_input_tokens: 45 }, output_tokens: 1 };
  const final = { input_tokens: null, output_tokens: 100 };
  const result = await replay('anthropic-messages', messages(initial, final), 'MiniMax-fixture');
  assert.deepEqual(result, { evidence: complete, counts: { ...expected, cacheWrite: 60 } });
  for (const [start, end, flags] of [
    [{ input_tokens: 1000 }, final, unknown],
    [{ input_tokens: 1000, cache_read_input_tokens: 0 }, final, unknown],
    [{ input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, final, complete],
    [{ input_tokens: 1000 }, { ...initial, output_tokens: 100 }, complete],
    [initial, {}, cacheOnly],
    [{ ...initial, cache_creation_input_tokens: 55 }, final, unknown],
    [{ ...initial, cache_creation: { ephemeral_1h_input_tokens: 90 } }, final, unknown],
    [{ ...initial, cache_creation: { ephemeral_1h_input_tokens: 15 } }, final, complete],
  ] as const) {
    assert.deepEqual((await replay('anthropic-messages', messages(start, end))).evidence, flags);
  }
});

test('Google sums candidates and thoughts exactly once and rejects missing output or contradictory totals', async () => {
  const candidates = [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }];
  const metadata = { promptTokenCount: 1000, cachedContentTokenCount: 900, candidatesTokenCount: 70,
    thoughtsTokenCount: 30, totalTokenCount: 1100 };
  assert.deepEqual(await replay('google-generative-ai', [{ candidates, usageMetadata: metadata }]), {
    evidence: complete, counts: expected,
  });
  for (const [change, flags] of [
    [{ totalTokenCount: 1070 }, cacheOnly], [{ candidatesTokenCount: null }, cacheOnly],
    // Pi's output addition for a string becomes a non-numeric field. No normalized usage is usable.
    [{ thoughtsTokenCount: '30' }, unknown],
  ] as const) {
    const result = await replay('google-generative-ai', [{ candidates, usageMetadata: { ...metadata, ...change } }]);
    assert.deepEqual(result.evidence, flags);
  }
});

test('provisional or interrupted frames cannot certify an otherwise plausible normalized usage', () => {
  const normalized = { input: 100, output: 100, cacheRead: 900, cacheWrite: 0, total: 1100 };
  const anthropic = messages({ input_tokens: 100, cache_read_input_tokens: 900 }, { output_tokens: 100 });
  for (const [api, events] of [
    ['openai-completions', [{ usage: deepseek, choices: [{ finish_reason: null }] }, { choices: [stop] }]],
    ['openai-responses', [{ type: 'response.in_progress', response: {
      usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 100 },
    } }]],
    ['anthropic-messages', anthropic.slice(0, -1)],
    ['google-generative-ai', [{ usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 900, candidatesTokenCount: 100 } }]],
  ] as const) {
    const counters = contextCounters(api);
    events.forEach(counters.observe);
    assert.deepEqual(counters.check(normalized), unknown, api);
  }
});

test('repeated terminal Chat reports must agree per metric regardless of order and cannot replace a prior conflict', async () => {
  const same = { ...chat, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 };
  const other = { ...chat, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 };
  const choice = (usage?: object) => ({ choices: [{ ...stop, usage }] });
  const last = (usage: object) => ({ choices: [], usage });
  for (const [events, expectedFlags] of [
    [[choice(same), last(same)], complete],
    [[choice(same), last(other)], windowOnly],
    [[choice(other), last(same)], windowOnly],
    [[choice(), last(same), last(other)], windowOnly],
    [[choice(same), last({ ...same, prompt_cache_miss_tokens: 3 }), last(same)], windowOnly],
    [[{ ...choice(same), usage: other }, last(same)], windowOnly],
    [[choice({ ...same, total_tokens: 999 }), last(same)], cacheOnly],
    [[choice({ ...same, completion_tokens: 200, total_tokens: 1200 }), last(same)], cacheOnly],
    [[choice({ ...same, prompt_tokens: 1100, total_tokens: 1200 }), last(same)], unknown],
    [[{ choices: [{ ...stop, finish_reason: null, usage: other }] }, choice(same)], complete],
  ] as const) {
    assert.deepEqual((await replay('openai-completions', [...events])).evidence, expectedFlags, JSON.stringify(events));
  }
});

test('Messages cannot treat a missing input component as zero, including partial creation breakdowns', async () => {
  const initial = { input_tokens: 1000, cache_read_input_tokens: 6000, cache_creation_input_tokens: 3000,
    cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 }, output_tokens: 1 };
  const final = { output_tokens: 240 };
  const full = await replay('anthropic-messages', messages(initial, final));
  assert.deepEqual(full, { evidence: complete, counts: { prompt: 10000, cacheRead: 6000, cacheWrite: 3000, output: 240 } });
  for (const start of [
    { ...initial, cache_read_input_tokens: null },
    { ...initial, cache_creation_input_tokens: undefined },
    { ...initial, cache_creation_input_tokens: null, cache_creation: { ephemeral_1h_input_tokens: 1000 } },
    { ...initial, cache_creation_input_tokens: undefined, cache_creation: undefined },
    { input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 0 },
  ]) {
    const result = await replay('anthropic-messages', messages(start, final));
    assert.deepEqual(result.evidence, unknown);
  }
  const late = await replay('anthropic-messages', messages({ input_tokens: 400, output_tokens: 0 },
    { cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 300 }), 'MiniMax-fixture');
  assert.deepEqual(late, { evidence: complete, counts: { prompt: 1200, cacheRead: 800, cacheWrite: 0, output: 300 } });
});
