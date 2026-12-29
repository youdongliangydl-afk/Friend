import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  editReasoning, reasoningOptions, revalidateReasoning, switchReasoning, type ReasoningForm,
} from '../src/pi/renderer/reasoning-levels';
import { protocolReasoningEfforts, sessionMode, thinkingChoices } from '../src/pi/session-thinking';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { ReasoningLevels } = await import('../src/pi/renderer/ReasoningLevels').finally(() => styles.deregister());
const draft: ReasoningForm = {
  api: 'openai-completions', baseUrl: 'https://example.invalid/v1', model: 'custom',
  ...switchReasoning('default'),
};
const render = (value: ReasoningForm) => renderToStaticMarkup(createElement(ReasoningLevels, {
  value, disabled: false, onChange: () => assert.fail('Rendering must not change the draft'),
}));

test('only a matching offline endpoint, model and API can narrow protocol choices', () => {
  const match = { ...draft, model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/' };
  const matched = reasoningOptions(match);
  assert.equal(matched.unknown, false);
  assert.deepEqual(matched.options, ['none', 'low', 'high', 'max']);
  assert.equal(matched.allowCustom, false);
  assert.deepEqual(reasoningOptions({ ...match, model: 'deepseek-v4-pro' }).options, ['none', 'high', 'max']);
  assert.throws(() => editReasoning(match, 'medium', 'default'), /不支持/);
  for (const form of [
    { ...match, baseUrl: draft.baseUrl }, { ...match, model: 'alias' },
    { ...match, api: 'openai-responses' as const },
  ]) {
    const unknown = reasoningOptions(form);
    assert.equal(unknown.unknown, true);
    assert.equal(unknown.allowCustom, true);
    assert.deepEqual(unknown.options, [...protocolReasoningEfforts(form.api), 'ultra', 'persistent']);
    assert.deepEqual(unknown.selected, []);
    assert.match(render(form), /服务商默认/);
  }
});

test('no reasoning support is distinct from unknown capabilities, provider defaults and explicit none', () => {
  const fixed: ReasoningForm = {
    ...draft, model: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses',
  };
  assert.deepEqual(reasoningOptions(fixed).options, []);
  assert.equal(reasoningOptions(fixed).unsupported, true);
  assert.match(render(fixed), /<button(?=[^>]*name="reasoningEffort")(?=[^>]*disabled="")[^>]*>.*此模型不支持推理/);
  assert.throws(() => editReasoning(fixed, 'none', 'toggle'), /不支持/);
  assert.equal(reasoningOptions(draft).unsupported, false);
  const none = { ...draft, ...editReasoning(draft, 'none', 'toggle') };
  assert.equal(none.thinkingMode, 'reasoning-effort');
  assert.deepEqual(thinkingChoices(none), ['none']);
  assert.equal(none.reasoningEffort, 'none');
  assert.deepEqual(editReasoning(none, 'none', 'toggle'), switchReasoning('default'));
});

test('binary models expose only available switches and legacy flags retain their request family', () => {
  const binary = { ...draft, model: 'kimi-k2.6', baseUrl: 'https://api.moonshot.cn/v1' };
  const options = reasoningOptions(binary);
  assert.equal(options.flags, true);
  assert.deepEqual(options.options, []);
  assert.equal(options.flagType, 'deepseek');
  assert.match(render(binary), /开启推理.*关闭推理/);
  assert.doesNotMatch(render(binary), /自定义档位|设为默认|布尔字段|对象字段/);
  assert.doesNotMatch(render({ ...binary, model: 'kimi-k2.7-code' }), /关闭推理/);
  for (const mode of ['thinking-enabled', 'thinking-disabled', 'enable-thinking', 'disable-thinking'] as const) {
    const old = { ...draft, ...switchReasoning(mode) };
    assert.equal(reasoningOptions(old).flagType, mode.startsWith('thinking-') ? 'deepseek' : 'qwen');
    assert.deepEqual(thinkingChoices(old), ['enabled', 'disabled', 'provider']);
    assert.doesNotMatch(render(old), /对象字段|布尔字段|thinking\.type|enable_thinking|设为默认/);
  }
});

test('fixed protocols never offer extra compatible or custom levels', () => {
  for (const api of ['google-generative-ai', 'anthropic-messages'] as const) {
    const form = { ...draft, api };
    assert.deepEqual(reasoningOptions(form).options, protocolReasoningEfforts(api));
    assert.doesNotMatch(render(form), /ultra|persistent|自定义档位|切换到开关/);
    assert.throws(() => editReasoning(form, 'custom-tier', 'default'), /不支持/);
  }
  const google: ReasoningForm = {
    ...draft, api: 'google-generative-ai', model: 'gemini-3-flash-preview',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  };
  assert.deepEqual(reasoningOptions(google).options, ['low', 'medium', 'high']);
  assert.throws(() => editReasoning(google, 'max', 'toggle'), /不支持/);
});

test('the default follows the selected set without mutating other settings or saved rank order', () => {
  let chosen = draft;
  for (const level of ['none', 'high', 'low']) chosen = { ...chosen, ...editReasoning(chosen, level, 'toggle') };
  chosen = { ...chosen, ...editReasoning(chosen, 'max', 'default') };
  assert.deepEqual(thinkingChoices(chosen), ['none', 'low', 'high', 'max']);
  assert.equal(chosen.reasoningEffort, 'max');
  assert.equal(sessionMode(chosen, 'low').reasoningEffort, 'low');
  assert.equal(chosen.reasoningEffort, 'max');
  assert.match(render(chosen), /class="rl-tag" data-level="max" data-default="true"/);
  const removed = { ...chosen, ...editReasoning(chosen, 'max', 'toggle') };
  assert.equal(removed.reasoningEffort, 'none');
  assert.deepEqual(thinkingChoices(removed), ['none', 'low', 'high']);
  assert.deepEqual({ ...removed, ...editReasoning(removed, 'max', 'default') }, chosen);
  const custom = { ...chosen, reasoningEffortLevels: ['max', 'Neo.v2', 'low'] };
  assert.deepEqual(editReasoning(custom, 'Neo.v2', 'default').reasoningEffortLevels, ['max', 'Neo.v2', 'low']);
  assert.deepEqual(editReasoning(custom, 'Tier-9', 'toggle').reasoningEffortLevels, ['max', 'Neo.v2', 'low', 'Tier-9']);
  assert.throws(() => editReasoning(custom, 'bad tier', 'toggle'), /不支持/);
  const implicit = { ...custom, reasoningEffortLevels: undefined };
  assert.deepEqual(reasoningOptions(implicit).selected, protocolReasoningEfforts(implicit.api));
  assert.equal(editReasoning(implicit, 'high', 'default').reasoningEffortLevels, undefined);
  assert.equal(draft.thinkingMode, 'default');
});

test('a deliberate destination change resets only known incompatible declarations', () => {
  const prior = { ...draft, ...editReasoning(draft, 'max', 'default') };
  const known = { ...prior, model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' };
  assert.deepEqual(revalidateReasoning(known), {});
  const custom = { ...known, ...editReasoning(prior, 'custom', 'toggle') };
  assert.deepEqual(reasoningOptions(custom).selected, ['max', 'custom']);
  assert.deepEqual(revalidateReasoning(custom), switchReasoning('default'));
  assert.deepEqual(revalidateReasoning({ ...custom, baseUrl: draft.baseUrl }), {});
  const switched = { ...prior, model: 'kimi-k2.6', baseUrl: 'https://api.moonshot.cn/v1' };
  assert.deepEqual(revalidateReasoning(switched), switchReasoning('default'));
  assert.deepEqual(revalidateReasoning({ ...switched, ...switchReasoning('thinking-enabled') }), {});
  assert.deepEqual(revalidateReasoning({ ...switched, ...switchReasoning('enable-thinking') }), switchReasoning('default'));
});

test('binary choices agree with the public catalog, picker, and new session overrides', async () => {
  const { MOONSHOTAI_CN_MODELS } = await import('@earendil-works/pi-ai/providers/moonshotai-cn.models');
  const { PickerStrength } = await import('../src/pi/renderer/PickerStrength');
  const restricted: string[] = [];
  for (const entry of Object.values(MOONSHOTAI_CN_MODELS)) {
    if (entry.compat?.supportsReasoningEffort !== false) {
      const graded = { ...draft, model: entry.id, baseUrl: entry.baseUrl };
      assert.equal(reasoningOptions(graded).flags, false);
      continue;
    }
    const off = entry.thinkingLevelMap?.off !== null;
    if (!off) restricted.push(entry.id);
    for (const suffix of ['', '/', '/chat/completions/']) {
      const profile = {
        ...draft, id: 'main', active: true, locked: false, api: entry.api,
        model: entry.id, baseUrl: entry.baseUrl + suffix, ...switchReasoning('thinking-enabled'),
      };
      assert.equal(reasoningOptions(profile).canDisable, off);
      assert.equal(render(profile).includes('关闭推理'), off);
      assert.deepEqual(thinkingChoices(profile), off ? ['enabled', 'disabled', 'provider'] : ['enabled', 'provider']);
      const picker = renderToStaticMarkup(createElement(PickerStrength, {
        profile, disabled: false, commit: () => assert.fail('Rendering must not change the session'),
      }));
      assert.equal(picker.includes('>关闭</button>'), off);
      assert.match(picker, />开启<.*>服务商默认</);
      assert.equal(sessionMode(profile, 'provider').thinkingMode, 'default');
      assert.equal(sessionMode(profile, 'enabled').thinkingMode, 'thinking-enabled');
      if (off) assert.equal(sessionMode(profile, 'disabled').thinkingMode, 'thinking-disabled');
      else assert.throws(() => sessionMode(profile, 'disabled'), /思考参数已改变/);
      assert.equal(profile.thinkingMode, 'thinking-enabled');
    }
  }
  assert.deepEqual(restricted.sort(), ['kimi-k2.7-code', 'kimi-k2.7-code-highspeed']);
});

test('a direct endpoint restriction never rewrites explicit history or applies to a proxy or alias', () => {
  const direct = { ...draft, model: 'kimi-k2.7-code', baseUrl: 'https://api.moonshot.cn/v1' };
  for (const mode of ['thinking-disabled', 'disable-thinking'] as const) {
    const saved = { ...direct, ...switchReasoning(mode) };
    assert.equal(reasoningOptions(saved).canDisable, true);
    assert.equal(sessionMode(saved).thinkingMode, mode);
    assert.equal(sessionMode(saved, 'disabled').thinkingMode, mode);
    assert.equal(revalidateReasoning(saved).thinkingMode, 'default');
  }
  const legacy = { ...direct, thinkingMode: undefined, disableThinking: true };
  assert.equal(sessionMode(legacy).disableThinking, true);
  assert.equal(sessionMode(legacy, 'disabled').thinkingMode, 'thinking-disabled');
  for (const target of [
    { baseUrl: 'https://api.moonshot.cn/custom/v1' }, { baseUrl: 'https://api.moonshot.cn.example.invalid/v1' },
    { baseUrl: 'https://api.moonshot.cn:8443/v1' }, { baseUrl: 'https://proxy.invalid/v1/chat/completions' },
    { model: 'kimi-k2.7-code-alias' },
  ]) {
    const custom = { ...direct, ...target, ...switchReasoning('enable-thinking') };
    assert.equal(reasoningOptions(custom).unknown, true);
    assert.equal(sessionMode(custom, 'disabled').thinkingMode, 'disable-thinking');
  }
  assert.throws(() => sessionMode({ ...direct, api: undefined, ...switchReasoning('thinking-enabled') }, 'disabled'));
});

test('the editor and native adapter recognize the same API paths, including canonical suffixes', async () => {
  const { nativeBaseUrl } = await import('../src/pi/model-config');
  const endpoints = [
    ['openai-responses', 'gpt-4.1', 'https://api.openai.com/v1', 'https://API.OPENAI.COM:443/v1/responses/'],
    ['openai-completions', 'deepseek-flash', 'https://api.deepseek.com', 'https://api.deepseek.com/chat/completions/'],
    ['anthropic-messages', 'claude-haiku-4-5', 'https://api.anthropic.com', 'https://api.anthropic.com/v1/messages/'],
    ['anthropic-messages', 'claude-haiku-4-5', 'https://api.anthropic.com', 'https://api.anthropic.com/v1/'],
    ['google-generative-ai', 'gemini-3-flash-preview', 'https://generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com/'],
  ] as const;
  for (const [api, model, canonical, baseUrl] of endpoints) {
    const form = { ...draft, api, model, baseUrl };
    assert.equal(nativeBaseUrl(form), canonical);
    assert.equal(reasoningOptions(form).unknown, false);
    assert.deepEqual(reasoningOptions(form), reasoningOptions({ ...form, baseUrl: canonical }));
    if (model === 'gpt-4.1') {
      assert.equal(reasoningOptions(form).unsupported, true);
      assert.throws(() => editReasoning(form, 'max', 'default'), /不支持/);
    }
  }
});

test('invalid or incomplete endpoints never resolve to a catalog entry or bypass host validation', async () => {
  const { nativeBaseUrl } = await import('../src/pi/model-config');
  const { capabilityEndpoint } = await import('../src/pi/model-endpoint');
  for (const [api, baseUrl] of [
    ['openai-responses', 'https://api.openai.com/v1/chat/completions'],
    ['openai-responses', 'https://api.openai.com/v1?'],
    ['openai-responses', 'https://api.openai.com/v1/responses#example'],
    ['openai-responses', 'https://user@api.openai.com/v1'],
    ['openai-completions', 'https://api.moonshot.cn/v1/responses/'],
    ['anthropic-messages', 'https://api.anthropic.com/messages'],
    ['google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta/models/'],
    ['google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta/messages'],
    ['openai-responses', 'ftp://api.openai.com/v1'],
    ['openai-responses', 'https://'],
  ] as const) {
    const invalid = { ...draft, api, baseUrl, model: 'gpt-4.1' };
    assert.equal(capabilityEndpoint(invalid), undefined);
    assert.equal(reasoningOptions(invalid).unknown, true);
    assert.throws(() => nativeBaseUrl(invalid), /地址/);
  }
});
