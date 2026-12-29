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
