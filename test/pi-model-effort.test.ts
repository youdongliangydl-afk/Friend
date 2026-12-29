import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeContext } from '@earendil-works/pi-ai';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PiHost } from '../src/pi/host';
import { nativeModel, streamConfiguredModel, validateModelConfig } from '../src/pi/model-config';
import { aliasKey } from '../src/pi/renderer/profile-labels';
import { effortHue, effortPreview, levelLabel, matchingModels, prioritizedModels, recentGroup } from '../src/pi/renderer/model-picker-options';
import {
  configurableReasoningEfforts,
  protocolReasoningEfforts,
  sessionMode,
  thinkingChoices,
} from '../src/pi/session-thinking';
import type { ModelApi, Profile, Settings } from '../src/pi/shared';

const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const profile: Profile = {
  id: 'main', model: 'graded', baseUrl: 'http://127.0.0.1:1/v1', provider: 'example',
  active: true, locked: false, api: 'openai-completions', thinkingMode: 'reasoning-effort',
  reasoningEffort: 'medium', reasoningEffortLevels: levels,
};

test('the picker keeps the configured order, previews the literal tier and grades each level from cool to warm', () => {
  assert.deepEqual(thinkingChoices(profile), levels);
  const { value, title, hue } = effortPreview(profile, 'max');
  assert.deepEqual({ value, title, hue }, { value: 4, title: 'Max', hue: 85 });
  assert.equal(effortPreview(profile, 'max', 5).title, 'Ultra');
  assert.equal(effortPreview(profile, 'max', 5).hue, 54);
  assert.equal(effortPreview(profile, 'max', 6).title, 'Persistent');
  assert.equal(effortPreview(profile, 'max', 6).hue, 30);
  assert.equal(effortPreview(profile, 'discontinued').stale, true);
  assert.equal(effortPreview(profile).title, 'Medium');
  assert.equal(levelLabel(profile), 'Default');
  assert.equal(levelLabel({ ...profile, thinkingMode: 'enable-thinking', reasoningEffort: undefined }, 'disabled'), '关闭');
  assert.equal(profile.reasoningEffort, 'medium');
});

test('slider and advisor share distinct hues for every configured rank, without grading binary modes', () => {
  for (const size of [2, 3, 4, 6, 7, 9, 13, 32]) {
    const ranks = Array.from({ length: size }, (_, i) => 'custom-' + i);
    const settings = { ...profile, reasoningEffortLevels: ranks };
    const colors = ranks.map((value, i) => {
      const hue = effortPreview(settings, value).hue;
      assert.equal(hue, effortHue(i, ranks.length));
      assert.equal(hue, effortPreview(settings, ranks[0], i).hue);
      return hue!;
    });
    assert.equal(new Set(colors).size, size);
    assert.equal(colors[0], 264);
    assert.equal(colors.at(-1), 30);
    assert.ok(colors.every((hue, i) => !i || hue < colors[i - 1]));
  }
  assert.equal(effortPreview(profile, 'removed').hue, undefined);
  assert.equal(effortHue(0, 1), undefined);
  assert.equal(effortPreview({ ...profile, thinkingMode: 'enable-thinking' }, 'enabled').hue, undefined);
});

test('grouped search matches provider, alias and model together, preserves same-name services and hidden rules', () => {
  const other = { ...profile, id: 'secondary', active: false, baseUrl: 'http://127.0.0.1:2/v1' };
  const hidden = { ...other, id: 'hidden', model: 'hidden-model' };
  const aliases = { [aliasKey(other)]: '检查用' };
  const suppressed = new Set([aliasKey(hidden)]);
  const search = (query: string, current?: string) =>
    [...matchingModels([profile, other, hidden], aliases, suppressed, current, query).values()];
  assert.deepEqual(search('  EXAMPLE  graded  '), [[profile], [other]]);
  assert.deepEqual(search('example 检查'), [[other]]);
  assert.deepEqual(search('1:2'), [[other]]);
  assert.deepEqual(search('hidden'), []);
  assert.deepEqual(search('hidden', hidden.id), [[hidden]]);
  const more = { ...other, id: 'more' };
  const groups = matchingModels([profile, other, hidden, more], aliases, suppressed, undefined, '');
  const ordered = prioritizedModels(groups, other.id, undefined, [hidden.id, 'removed', profile.id]);
  assert.deepEqual(ordered.get(recentGroup), [other, profile]);
  assert.deepEqual([...ordered.values()], [[other, profile], [more]]);
});

test('extended effort values must be explicitly configured and never expand fixed or boolean protocols', () => {
  for (const api of ['openai-completions', 'openai-responses'] as const) {
    const defaults = protocolReasoningEfforts(api);
    assert.deepEqual(defaults, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(configurableReasoningEfforts(api, []), [...defaults, 'ultra', 'persistent']);
    const implicit = { ...profile, api, reasoningEffortLevels: undefined };
    assert.deepEqual(thinkingChoices(implicit), defaults);
    assert.throws(() => sessionMode(implicit, 'persistent'));
    assert.throws(() => sessionMode({ ...implicit, reasoningEffortLevels: ['medium'] }, 'max'));
  }
  for (const api of ['google-generative-ai', 'anthropic-messages'] as const) {
    assert.deepEqual(configurableReasoningEfforts(api, levels), protocolReasoningEfforts(api));
    for (const reasoningEffort of ['ultra', 'persistent']) {
      assert.throws(() => validateModelConfig({ ...profile, api, reasoningEffort, apiKey: 'fixture' }));
    }
  }
  for (const thinkingMode of ['disable-thinking', 'thinking-enabled'] as const) {
    const flag = { thinkingMode };
    assert.deepEqual(thinkingChoices(flag), ['enabled', 'disabled', 'provider']);
    assert.throws(() => sessionMode(flag, 'ultra'));
    assert.equal(sessionMode(flag, 'provider').thinkingMode, 'default');
  }
  assert.deepEqual(thinkingChoices({ thinkingMode: 'default' }), []);
});

test('Work and Personal render the same graded model selector and only eligible chats offer a reviewer', async () => {
  const styles = registerHooks({
    load(url, context, next) {
      if (url.endsWith('/model-picker.css')) return { format: 'module', source: '', shortCircuit: true };
      return next(url, context);
    },
  });
  const { ModelPicker } = await import('../src/pi/renderer/ModelPicker').finally(() => styles.deregister());
  const { AdvisorLevelMenu } = await import('../src/pi/renderer/AdvisorLevelMenu');
  const unexpected = () => assert.fail('a render must never commit a binding');
  for (const label of ['会话模型', '助理模型', '任务模型'] as const) {
    const html = renderToStaticMarkup(createElement(ModelPicker, {
      label, active: true, profiles: [profile], binding: { profileId: profile.id, choice: 'persistent' },
      disabled: false, adjust: unexpected, choose: unexpected, manage: unexpected,
      advisor: label === '会话模型' ? { id: profile.id, choice: 'max', choose: unexpected } : undefined,
    }));
    assert.match(html, /--effort-hue:30/);
    assert.match(html, /aria-valuetext="Persistent"/);
    assert.match(html, /aria-label="恢复默认"/);
    assert.equal(html.includes('pi-advisor-entry'), label === '会话模型');
    if (label === '会话模型') assert.match(html, /graded Max/);
  }
  const menu = renderToStaticMarkup(createElement(AdvisorLevelMenu, {
    profile, choice: 'max', name: 'graded', primary: 'other · Persistent', enabled: false, disabled: false,
    onBack: unexpected, onSelect: unexpected, onClose: unexpected,
  }));
  assert.match(menu, /主模型仍为 .*other · Persistent/);
  assert.match(menu, /aria-label="顾问思考强度"/);
  assert.match(menu, /aria-valuetext="Max"/);
  assert.equal(menu.match(/aria-pressed="true"/g)?.length, 1);
  assert.equal(menu.match(/aria-pressed=/g)?.length, levels.length);
  assert.match(menu, /data-tier="max"/);
  assert.match(menu, /启用顾问/);
});

async function wire(api: ModelApi, choice: string) {
  const config = sessionMode({ ...profile, api, apiKey: 'fixture' }, choice);
  const { model, thinkingLevel } = nativeModel(config);
  let request: Record<string, unknown> | undefined;
  const stream = await streamConfiguredModel(model, normalizeContext({
    messages: [{ role: 'user', content: 'test', timestamp: 0 }],
  }), {
    apiKey: 'fixture', maxRetries: 0, reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
    fetch: async (_url, init) => {
      request = JSON.parse(String(init?.body));
      // Intercept at the actual Pi adapter boundary without leaving the process.
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await stream.result();
  assert.ok(request);
  return request;
}

test('Pi sends the configured literal Max, Ultra and Persistent in the correct request fields', async () => {
  for (const level of ['max', 'ultra', 'persistent']) {
    const chat = await wire('openai-completions', level);
    assert.equal(chat.reasoning_effort, level);
    assert.equal(chat.reasoning, undefined);
    const responses = await wire('openai-responses', level);
    assert.deepEqual(responses.reasoning, { effort: level, summary: 'auto' });
    assert.equal(responses.reasoning_effort, undefined);
  }
});

test('real worker uses separate main and advisor choices, persists both, clears and rejects stale bindings', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-effort-')));
  const project = join(root, 'project');
  mkdirSync(project);
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, `import ${JSON.stringify(import.meta.resolve('tsx/esm'))}; await import(${JSON.stringify(
    new URL('../src/pi/worker.ts', import.meta.url).href,
  )});`);
  const requests: { advisor: boolean; effort: string; model: string }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const advisor = !body.tools?.length && body.messages[0]?.content?.includes('独立的只读顾问');
    requests.push({ advisor, effort: body.reasoning_effort, model: body.model });
    const content = advisor ? '{"status":"clear"}' : 'test reply';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ delta: { role: 'assistant', content }, finish_reason: null },
      { delta: {}, finish_reason: 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', model: body.model,
        choices: [{ index: 0, ...choice }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  const primary = { ...profile, baseUrl };
  const reviewer = { ...profile, baseUrl, id: 'other', model: 'other-model', active: false };
  const settings: Settings = {
    profiles: [primary, reviewer],
    desktop: { advisorEnabled: true, advisorMode: 'steps', advisorSteps: 1, advisorTimeoutSeconds: 10 },
    defaultMode: 'steer', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  const make = () => new PiHost(join(root, 'data'), worker, {
    get: () => settings,
    model: id => ({ ...settings.profiles.find(p => p.id === id)!, apiKey: 'fixture' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let host = make();
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id } = host.create({ workspace: project });
  const send = async (requestId: string) => {
    requests.length = 0;
    host.send({ type: 'send', id, requestId, text: 'local check' });
    for (let i = 0; i < 1000; i++) {
      const s = host.catalog.get(id);
      if (!['starting', 'running', 'waiting'].includes(s.status)) {
        assert.equal(s.status, 'idle', s.error);
        return requests.slice();
      }
      await delay(20);
    }
    throw Error('local worker timed out');
  };
  const main = (effort: string) => ({ advisor: false, model: primary.model, effort });
  const review = (effort: string, model = primary.model) => ({ advisor: true, model, effort });
  await host.setThinking(id, primary.id, 'persistent');
  await host.setAdvisor(id, primary.id, 'max');
  assert.deepEqual(await send('same'), [main('persistent'), review('max')]);
  await host.setThinking(id, primary.id, 'ultra');
  assert.deepEqual(await send('changed'), [main('ultra'), review('max')]);
  await host.setAdvisor(id, reviewer.id, 'persistent');
  await host.close();
  host = make();
  const restored = host.view(id).session;
  assert.equal(restored.advisorThinkingChoice, 'persistent');
  assert.equal(restored.advisorProfileId, reviewer.id);
  assert.equal(restored.thinkingChoice, 'ultra');
  assert.equal('advisorTarget' in restored, false);
  assert.deepEqual(await send('restart'), [main('ultra'), review('persistent', reviewer.model)]);
  await assert.rejects(host.setAdvisor(id, reviewer.id, 'unknown'));
  await assert.rejects(host.setAdvisor(id, '', 'high'));
  assert.equal(host.view(id).session.advisorThinkingChoice, 'persistent');
  await host.setAdvisor(id, reviewer.id);
  assert.deepEqual(await send('default'), [main('ultra'), review('medium', reviewer.model)]);
  await host.setAdvisor(id, reviewer.id, 'high');
  reviewer.reasoningEffortLevels = ['medium', 'low'];
  await host.invalidate();
  assert.deepEqual(await send('stale-level'), [main('ultra')]);
  reviewer.reasoningEffortLevels = levels;
  reviewer.model = 'replaced-model';
  await host.invalidate();
  assert.equal(host.view(id).session.advisorStale, true);
  assert.deepEqual(await send('replaced'), [main('ultra')]);
  await host.setAdvisor(id, reviewer.id, 'high');
  assert.deepEqual(await send('reselected'), [main('ultra'), review('high', reviewer.model)]);
  await host.setAdvisor(id, '');
  assert.equal(host.view(id).session.advisorThinkingChoice, undefined);
  assert.equal(host.view(id).session.advisorProfileId, undefined);
  assert.equal(primary.reasoningEffort, 'medium');
  assert.equal(reviewer.reasoningEffort, 'medium');
  assert.deepEqual(await send('off'), [main('ultra')]);
});

test('切换确认按目标服务显示数据差异，已授权、未就绪及独立 Work 采用各自边界', async () => {
  const { ModelSwitchConfirmation, modelDifference } = await import('../src/pi/renderer/ModelSwitchConfirmation');
  const target = { ...profile, id: 'second', baseUrl: 'https://other.invalid' };
  const boundary = {
    owner: 'personal', personal: {
      owner: 'personal', revision: 42, profiles: [
        { id: target.id, identity: 'destination', label: 'second', active: false },
      ], grants: { destination: ['apps' as const] },
    },
    hasContent: true, attachments: ['/test/file.txt'], fileNames: ['file.txt'],
  };
  const diff = modelDifference(boundary, target, profile, false)!;
  assert.deepEqual(diff.once, { identity: 'destination', revision: 42, attachments: ['/test/file.txt'] });
  const unexpected = () => assert.fail('rendering should not modify a binding or grant');
  const html = renderToStaticMarkup(createElement(ModelSwitchConfirmation, {
    change: diff, onCancel: unexpected, onConfirm: unexpected,
  }));
  assert.match(html, /仅本次允许/);
  assert.match(html, /保留原模型/);
  assert.match(html, /file.txt/);
  assert.doesNotMatch(html, /\/test\//);
  assert.notEqual(modelDifference({ ...boundary, attachments: [] }, target, profile, false)?.scope, diff.scope);
  assert.equal(modelDifference({ ...boundary, personal: { ...boundary.personal, grants: { destination: ['chat'] } } },
    target, profile, false), undefined);
  assert.throws(() => modelDifference({ ...boundary, personal: undefined }, target, profile, false), /权限状态/);
  const work = { ...boundary, owner: undefined, personal: undefined };
  assert.equal(modelDifference(work, profile, profile, true), undefined);
  const advisor = modelDifference(work, target, profile, true)!;
  assert.equal(advisor.advisor, true);
  assert.equal(advisor.once, undefined);
});
