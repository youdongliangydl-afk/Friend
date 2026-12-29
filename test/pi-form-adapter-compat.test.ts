import assert from 'node:assert/strict';
import test from 'node:test';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { nativeModel, streamConfiguredModel, type OpenAIConfig } from '../src/pi/model-config';

const context = normalizeContext({ messages: [{ role: 'user', content: 'offline', timestamp: 0 }] });
const connection = ({ api, baseUrl, id }: Pick<OpenAIConfig, 'api' | 'baseUrl'> & { id: string }): OpenAIConfig =>
  ({ api, baseUrl, model: id, apiKey: 'synthetic-only' });

// Exercise the published adapters' serialization. The fake transport never opens a socket.
async function capture(config: OpenAIConfig, effort?: string, options: {
  proxy?: Parameters<typeof streamConfiguredModel>[4]; deny?: boolean; reject?: boolean;
} = {}) {
  const { model, thinkingLevel } = nativeModel(effort === undefined ? config :
    { ...config, thinkingMode: 'reasoning-effort', reasoningEffort: effort });
  const original = structuredClone(model);
  const events: string[] = [];
  let controls: Record<string, unknown> = {};
  const stream = await streamConfiguredModel(model, context, {
    apiKey: config.apiKey,
    reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
    maxRetries: 0,
    fetch: async (_url, init) => {
      events.push('fetch');
      assert.equal(init?.redirect, 'manual');
      assert.equal('dispatcher' in (init ?? {}), typeof options.proxy === 'string',
        'only a proxy owned by this process may add an HTTP dispatcher');
      const { reasoning_effort, thinking, enable_thinking, generationConfig } = JSON.parse(String(init.body));
      controls = Object.fromEntries(Object.entries({
        reasoning_effort, thinking, enable_thinking, thinkingConfig: generationConfig?.thinkingConfig,
      }).filter(([, value]) => value !== undefined));
      if (options.reject) return new Response('{"error":{"message":"unsupported"}}', { status: 400 });
      const sse = config.api === 'google-generative-ai'
        ? 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n'
        : 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    },
  }, undefined, options.proxy, undefined, async () => {
    events.push('authorize');
    if (options.deny) throw Error('not authorized');
  });
  const result = await stream.result();
  assert.deepEqual(events, options.deny ? ['authorize'] : ['authorize', 'fetch']);
  assert.equal(result.stopReason, options.reject || options.deny ? 'error' : 'stop', result.errorMessage);
  assert.deepEqual(model, original, 'per-request settings must never change the registered model');
  return controls;
}

test('Google official aliases send the selected native level and keep provider defaults untouched', async () => {
  for (const id of ['gemini-pro-latest', 'gemini-helium', 'gemini-3-flash-preview'] as const) {
    const entry = GOOGLE_MODELS[id];
    assert.equal(entry.compat?.thinkingConfig, 'level');
    const config = connection(entry);
    assert.deepEqual(await capture(config), {});
    for (const effort of ['low', 'medium', 'high']) {
      assert.deepEqual(await capture(config, effort), {
        thinkingConfig: { includeThoughts: true, thinkingLevel: effort.toUpperCase() },
      }, id + ' ' + effort);
    }
  }
  const budget = connection(GOOGLE_MODELS['gemini-2.5-flash']);
  assert.deepEqual(await capture(budget, 'none'), { thinkingConfig: { thinkingBudget: 0 } });
  assert.deepEqual(await capture(budget, 'low'), { thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 } });
});

test('direct DeepSeek none disables thinking while explicit flags, default and literal efforts stay distinct', async () => {
  for (const [entry, levels] of [
    [DEEPSEEK_MODELS['deepseek-flash'], ['low', 'high', 'max']],
    [DEEPSEEK_MODELS['deepseek-v4-pro'], ['high', 'max']],
  ] as const) {
    assert.equal(entry.compat?.thinkingFormat, 'deepseek');
    const config = connection(entry);
    assert.deepEqual(await capture(config), {});
    assert.deepEqual(await capture(config, 'none'), { thinking: { type: 'disabled' } });
    for (const effort of levels) {
      assert.deepEqual(await capture(config, effort), { reasoning_effort: effort });
    }
    assert.deepEqual(await capture({ ...config, thinkingMode: 'thinking-enabled' }), { thinking: { type: 'enabled' } });
    assert.deepEqual(await capture({ ...config, thinkingMode: 'disable-thinking' }), { enable_thinking: false });
  }
});

test('custom routes, unknown IDs and explicit transport proxies keep their original wire controls', async () => {
  const google = connection(GOOGLE_MODELS['gemini-helium']);
  const deepseek = connection(DEEPSEEK_MODELS['deepseek-flash']);
  const oldBudget = { thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } };
  const literal = { reasoning_effort: 'none' };
  for (const change of [{ baseUrl: 'https://gateway.invalid/v1' }, { model: 'unknown' }]) {
    assert.deepEqual(await capture({ ...google, ...change }, 'high'), oldBudget);
    assert.deepEqual(await capture({ ...deepseek, ...change }, 'none'), literal);
    assert.deepEqual(await capture({ ...deepseek, ...change }, 'max'), { reasoning_effort: 'max' });
  }
  const proxy = 'http://proxy.invalid:8080';
  assert.deepEqual(await capture(google, 'high', { proxy }), oldBudget);
  assert.deepEqual(await capture(deepseek, 'none', { proxy }), literal);
});

test('denial prevents dispatch and provider errors never trigger an alternative effort', async () => {
  const google = connection(GOOGLE_MODELS['gemini-pro-latest']);
  const deepseek = connection(DEEPSEEK_MODELS['deepseek-flash']);
  assert.deepEqual(await capture(google, 'low', { deny: true }), {});
  assert.deepEqual(await capture(deepseek, 'none', { deny: true }), {});
  assert.deepEqual(await capture(google, 'low', { reject: true }), {
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' },
  });
  assert.deepEqual(await capture(deepseek, 'none', { reject: true }), { thinking: { type: 'disabled' } });
});

test('private Work through a host-managed proxy preserves encoding without installing a second dispatcher', async () => {
  const proxy = { handledByHost: true } as const;
  const google = connection(GOOGLE_MODELS['gemini-pro-latest']);
  const deepseek = connection(DEEPSEEK_MODELS['deepseek-flash']);
  assert.deepEqual(await capture(google, 'low', { proxy }), {
    thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
  });
  assert.deepEqual(await capture(deepseek, 'none', { proxy }), { reasoning_effort: 'none' });
  assert.deepEqual(await capture(deepseek, 'max', { proxy }), { reasoning_effort: 'max' });
});
