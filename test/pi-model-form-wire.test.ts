import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { companionModelRoute } from '../src/pi/companion-model';
import { modelIdentityForConfig } from '../src/pi/companion-policy';
import { contextBinding } from '../src/pi/context-binding';
import { PiHost } from '../src/pi/host';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import type { CredentialStorage } from '../src/pi/model-profiles';
import { effortPreview } from '../src/pi/renderer/model-picker-options';
import { editReasoning, switchReasoning, type ReasoningSelection } from '../src/pi/renderer/reasoning-levels';
import { sessionMode, thinkingChoices } from '../src/pi/session-thinking';
import { createPiSettings } from '../src/pi/settings';
import { defaultContextWindow, defaultMaxOutputTokens, type ModelApi } from '../src/pi/shared';

const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const localName = 'LocalOnlyLabel';

async function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-form-wire-')));
  const file = join(root, 'pi-settings', 'model-settings.json');
  const ciphertexts = new Map<string, string>();
  const safeStorage: CredentialStorage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value) {
      const token = randomUUID();
      ciphertexts.set(token, value);
      return Buffer.from(token);
    },
    async decryptStringAsync(token) {
      const result = ciphertexts.get(token.toString());
      if (!result) throw Error('unknown test credential');
      return { result, shouldReEncrypt: false };
    },
  };
  const apiKey = randomUUID();
  const probe = randomUUID();
  const calls: {
    effort?: string; thinking?: object; flag?: boolean; authenticated: boolean; tagged: boolean; leakedName: boolean;
    maxTokens?: number; maxCompletionTokens?: number;
  }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push({
      effort: body.reasoning_effort, thinking: body.thinking, flag: body.enable_thinking,
      maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens,
      authenticated: req.headers.authorization === 'Bearer ' + apiKey,
      tagged: req.headers['x-probe'] === probe,
      leakedName: [raw, req.url, ...req.rawHeaders].some(field => field?.includes(localName)),
    });
    if (body.model === 'rejected') return res.writeHead(401).end(JSON.stringify({ error: apiKey + probe }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const form = {
    type: 'model' as const, op: 'connect' as const, provider: 'deepseek', providerName: localName,
    api: 'openai-completions' as const,
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1', model: 'deepseek-fixture', apiKey,
    contextWindow: 65536, maxOutputTokens: 4096, supportsImages: false, headers: { 'X-Probe': probe },
  };
  const open = () => createPiSettings(root, () => {}, { env: {}, safeStorage });
  let settings = open();
  t.after(async () => {
    await settings.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    form, calls, root, file, settings,
    async reopen() {
      await settings.close();
      settings = open();
      await settings.ready;
      return settings;
    },
  };
}

test('first connection persists max for Work and Personal, with independent levels and permission checks', async t => {
  const f = await setup(t);
  let selection: ReasoningSelection = switchReasoning('default');
  for (const level of levels) selection = editReasoning({ ...f.form, ...selection }, level, 'toggle');
  selection = editReasoning({ ...f.form, ...selection }, 'max', 'default');
  selection = editReasoning({ ...f.form, ...selection }, 'max', 'toggle');
  assert.notEqual(selection.reasoningEffort, 'max');
  const { thinkingMode, reasoningEffort, reasoningEffortLevels } =
    editReasoning({ ...f.form, ...selection }, 'max', 'default');
  assert.equal(reasoningEffort, 'max');
  assert.deepEqual(reasoningEffortLevels, levels);
  await f.settings.act({ ...f.form, thinkingMode, reasoningEffort, reasoningEffortLevels });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].effort, 'max');
  assert.ok(!readFileSync(f.file, 'utf8').includes(f.form.apiKey));
  const settings = await f.reopen();
  assert.equal(f.calls.length, 1, 'restoring a credential must not test the model again');
  const [profile] = settings.get().profiles;
  assert.ok(profile.active && !profile.locked && profile.status === 'passed');
  assert.equal(profile.providerName, localName);
  assert.equal(profile.supportsImages, false);
  assert.equal(profile.contextWindow, 65536);
  assert.equal(profile.maxOutputTokens, 4096);
  assert.deepEqual(thinkingChoices(profile), levels);
  assert.equal(effortPreview(profile).effective, 'max');
  assert.ok(!JSON.stringify(settings.get()).includes(f.form.apiKey));

  const worker = join(f.root, 'worker.mjs');
  writeFileSync(worker, `import ${JSON.stringify(import.meta.resolve('tsx/esm'))}; await import(${JSON.stringify(
    new URL('../src/pi/worker.ts', import.meta.url).href,
  )});`);
  const workspace = join(f.root, 'workspace');
  mkdirSync(workspace);
  const host = new PiHost(join(f.root, 'data'), worker, settings, () => {});
  try {
    let allowChat = false;
    host.companionAllows = (_s, id, classes) =>
      allowChat && id === profile.id && classes.every(value => value === 'chat');
    const work = host.create({ workspace });
    const personal = host.create({ kind: 'assistant' });
    const denied = () => host.send({ type: 'send', id: personal.id, text: 'unpermitted', personalChat: true });
    assert.throws(denied, /外部模型/);
    assert.equal(f.calls.length, 1, 'saving a model does not grant Personal access');
    const send = async (id: string, choice?: string) => {
      const before: number = f.calls.length;
      if (choice !== undefined) await host.setThinking(id, profile.id, choice);
      assert.equal(f.calls.length, before, 'changing a level must not probe the model');
      host.send({ type: 'send', id, requestId: randomUUID(), text: 'local turn ' + before,
        ...(id === personal.id && { personalChat: true }) });
      const until = Date.now() + 30_000;
      while (['starting', 'running', 'waiting'].includes(host.catalog.get(id).status) && Date.now() < until)
        await delay(20);
      const session = host.catalog.get(id);
      assert.equal(session.status, 'idle', session.error);
      assert.equal(f.calls.length, before + 1);
      assert.equal(f.calls[before].effort, choice || 'max');
      assert.equal(session.thinkingChoice, choice || undefined);
      assert.equal(settings.model().reasoningEffort, 'max', 'session changes must not modify the default');
    };
    await send(work.id);
    for (const choice of levels) await send(work.id, choice);
    await send(work.id, '');
    allowChat = true;
    await send(personal.id);
    await send(personal.id, 'low');
    assert.equal(host.catalog.get(work.id).thinkingChoice, undefined);
    await send(personal.id, 'max');
    allowChat = false;
    const previousRequests = f.calls.length;
    assert.throws(denied, /外部模型/);
    assert.equal(f.calls.length, previousRequests);
    assert.ok(f.calls.every(c => c.authenticated && c.tagged && !c.leakedName &&
      c.flag === undefined && c.thinking === undefined));
  } finally {
    await host.close();
  }
});

test('renaming a provider stays local and does not retarget a saved key, permissions or context', async t => {
  const f = await setup(t);
  const { settings, form, calls } = f;
  await settings.act({
    ...form, providerName: undefined, thinkingMode: 'reasoning-effort',
    reasoningEffort: 'max', reasoningEffortLevels: ['none', 'high', 'max'],
  });
  const [original] = settings.get().profiles;
  const binding = settings.model();
  const credential = () => JSON.parse(readFileSync(f.file, 'utf8')).profiles[0].credential;
  const saved = credential();
  const edit = {
    type: 'model' as const, op: 'testAndSave' as const, profileId: original.id,
    baseUrl: original.baseUrl, model: original.model, providerName: '  中文 ' + localName + '  ',
  };
  for (const providerName of ['bad\nname', '\u2067bad', 'A'.repeat(65)]) {
    await assert.rejects(settings.act({ ...edit, providerName }), /供应商名称无效/);
  }
  for (const target of [{ provider: 'other' }, { baseUrl: form.baseUrl + '/new' }, { api: 'openai-responses' as const }])
    await assert.rejects(settings.act({ ...edit, ...target }), /输入 API Key/);
  assert.equal(calls.length, 1);
  await settings.act(edit);
  const reopened = await f.reopen();
  const [profile] = reopened.get().profiles;
  assert.equal(profile.providerName, edit.providerName.trim());
  assert.equal(profile.id, original.id);
  assert.equal(profile.active, true);
  assert.deepEqual(contextBinding(profile), contextBinding(original));
  const current = reopened.model();
  assert.ok(!('providerName' in current));
  assert.equal(modelIdentityForConfig(current), modelIdentityForConfig(binding));
  assert.equal(companionModelRoute(current, profile.id), companionModelRoute(binding, original.id));
  assert.deepEqual(thinkingChoices(current), ['none', 'high', 'max']);
  assert.ok(credential() === saved);
  assert.equal(calls.length, 2, 'a normal edit runs one connection test, reopening runs none');
  assert.ok(calls.every(c => c.authenticated && c.tagged && c.effort === 'max' && !c.leakedName));
  await reopened.act({ ...edit, providerName: undefined });
  assert.equal(reopened.get().profiles[0].providerName, profile.providerName);
  await reopened.act({ ...edit, providerName: '' });
  assert.equal(reopened.get().profiles[0].providerName, undefined);
});

test('editing can clear model overrides without erasing values omitted by partial updates', async t => {
  const f = await setup(t);
  const { settings, form, calls } = f;
  const overrides = {
    contextWindow: 65536, maxOutputTokens: 8192, timeoutMs: 60000, outputTokenField: 'max_completion_tokens' as const,
  };
  await settings.act({
    ...form, ...overrides, thinkingMode: 'reasoning-effort', reasoningEffort: 'max', reasoningEffortLevels: ['low', 'max'],
  });
  const edit = {
    type: 'model' as const, op: 'testAndSave' as const, profileId: settings.model().modelProfileId,
    baseUrl: form.baseUrl, model: form.model,
  };
  const reset = {
    contextWindow: undefined, maxOutputTokens: undefined, timeoutMs: undefined, outputTokenField: undefined,
  };
  const limits = () => {
    const { contextWindow, maxOutputTokens, timeoutMs, outputTokenField } = settings.model();
    return { contextWindow, maxOutputTokens, timeoutMs, outputTokenField };
  };
  await settings.act({ ...edit, providerName: 'rename only' });
  assert.deepEqual(limits(), overrides);
  await settings.act({ ...edit, ...reset, op: 'testDraft' });
  assert.deepEqual(limits(), overrides, 'draft test must not change a saved profile');
  await assert.rejects(settings.act({ ...edit, ...reset, model: 'rejected' }), /HTTP 401/);
  assert.deepEqual(limits(), overrides, 'failed save must keep every existing override');
  await settings.act({ ...edit, timeoutMs: undefined });
  assert.deepEqual(limits(), { ...overrides, timeoutMs: undefined });
  await settings.act({ ...edit, ...reset });
  assert.deepEqual(limits(), reset);
  const restored = await f.reopen();
  const config = restored.model();
  for (const key of Object.keys(overrides)) {
    assert.ok(!Object.hasOwn(config, key), key);
    assert.ok(!Object.hasOwn(restored.get().profiles[0], key), key);
  }
  assert.equal(nativeModel(config).model.contextWindow, defaultContextWindow);
  assert.equal(nativeModel(config).model.maxTokens, defaultMaxOutputTokens);
  assert.deepEqual(thinkingChoices(config), ['low', 'max']);
  assert.deepEqual(calls.map(c => [c.maxTokens, c.maxCompletionTokens]), [
    [undefined, 8192], [undefined, 8192], // connect, rename
    [defaultMaxOutputTokens, undefined], [defaultMaxOutputTokens, undefined], // draft, rejected save
    [undefined, 8192], [defaultMaxOutputTokens, undefined], // timeout only, clear all
  ]);
  assert.ok(calls.every(c => c.authenticated && c.tagged && c.effort === 'max'));
});

test('failed first connection and edits cannot install a model or overwrite a previously tested default', async t => {
  const { settings, form, calls, file } = await setup(t);
  const rejected = (error: Error) => error.message.includes('HTTP 401') &&
    !error.message.includes(form.apiKey) && !error.message.includes(form.headers['X-Probe']);
  await assert.rejects(settings.act({ ...form, model: 'rejected' }), rejected);
  assert.ok(!existsSync(file));
  assert.deepEqual(settings.get().profiles, []);
  const effort = { thinkingMode: 'reasoning-effort' as const, reasoningEffort: 'max', reasoningEffortLevels: ['none', 'max'] };
  await settings.act({ ...form, ...effort });
  const profileId = settings.model().modelProfileId!;
  const baseline = readFileSync(file, 'utf8');
  const edit = { ...form, ...effort, op: 'testAndSave' as const, profileId, apiKey: '' };
  await assert.rejects(settings.act({ ...edit, baseUrl: form.baseUrl + '/changed' }), /输入 API Key/);
  await assert.rejects(settings.act({ ...edit, reasoningEffortLevels: ['none'] }), /默认推理档位/);
  await assert.rejects(settings.act({ ...edit, api: 'google-generative-ai', apiKey: form.apiKey }), /Google Generative AI/);
  await assert.rejects(settings.act({ ...edit, api: 'anthropic-messages', apiKey: form.apiKey, reasoningEffort: 'minimal' }), /Anthropic/);
  assert.equal(calls.length, 2, 'unsupported choices and a changed destination must fail before dispatch');
  await assert.rejects(settings.act({ ...edit, model: 'rejected', reasoningEffort: 'none' }), rejected);
  assert.equal(calls.at(-1)?.effort, 'none');
  assert.ok(readFileSync(file, 'utf8') === baseline);
  assert.equal(settings.model().reasoningEffort, 'max');
  assert.equal(settings.model().modelProfileId, profileId);
});

test('legacy thinking switches survive restart and edits clear obsolete controls instead of combining them', async t => {
  const f = await setup(t);
  await f.settings.act({ ...f.form, disableThinking: true });
  const settings = await f.reopen();
  const legacy = settings.model();
  assert.deepEqual(thinkingChoices(legacy), ['enabled', 'disabled', 'provider']);
  assert.equal(sessionMode(legacy, 'enabled').thinkingMode, 'thinking-enabled');
  const edit = { ...f.form, op: 'testAndSave' as const, profileId: legacy.modelProfileId, apiKey: '' };
  await settings.act({ ...edit, thinkingMode: 'enable-thinking' });
  assert.equal(sessionMode(settings.model(), 'disabled').thinkingMode, 'disable-thinking');
  const custom = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  await settings.act({ ...edit, thinkingMode: 'reasoning-effort', reasoningEffort: 'max', reasoningEffortLevels: custom });
  assert.deepEqual(thinkingChoices(settings.model()), custom);
  assert.equal(settings.model().disableThinking, undefined);
  await settings.act({ ...edit, thinkingMode: 'default' });
  assert.deepEqual(thinkingChoices(settings.model()), []);
  assert.equal(settings.model().reasoningEffortLevels, undefined);
  assert.deepEqual(f.calls.map(c => [c.thinking, c.flag, c.effort]), [
    [{ type: 'disabled' }, undefined, undefined], [undefined, true, undefined],
    [undefined, undefined, 'max'], [undefined, undefined, undefined],
  ]);
});

test('explicit none is distinct from the provider default in every native adapter', async () => {
  const expected: Record<ModelApi, object> = {
    'openai-completions': { reasoning_effort: 'none' },
    'openai-responses': { reasoning: { effort: 'none' } },
    'anthropic-messages': { thinking: { type: 'disabled' } },
    'google-generative-ai': { thinkingConfig: { thinkingBudget: 0 } },
  };
  for (const api of Object.keys(expected) as ModelApi[]) {
    for (const reasoningEffort of [undefined, 'none']) {
      const { model, thinkingLevel } = nativeModel({
        api, model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture',
        thinkingMode: reasoningEffort ? 'reasoning-effort' : 'default', reasoningEffort,
      });
      assert.equal(thinkingLevel, 'off');
      let controls: object | undefined;
      const stream = await streamConfiguredModel(model, normalizeContext({
        messages: [{ role: 'user', content: 'test', timestamp: 0 }],
      }), {
        apiKey: 'fixture', maxRetries: 0,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          const { reasoning, reasoning_effort, thinking, enable_thinking, output_config } = body;
          controls = Object.fromEntries(Object.entries({
            reasoning, reasoning_effort, thinking, enable_thinking, output_config,
            thinkingConfig: body.generationConfig?.thinkingConfig,
          }).filter(([, value]) => value !== undefined));
          return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      await stream.result();
      assert.deepEqual(controls, reasoningEffort ? expected[api] : {}, api);
    }
  }
});
