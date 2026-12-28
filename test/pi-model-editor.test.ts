import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Profile } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { ModelEditor, applyModelTemplate, modelErrorField, modelLimitIssue } =
  await import('../src/pi/renderer/ModelSettings').finally(() => styles.deregister());

const profile: Profile = {
  id: 'saved', active: true, locked: false, api: 'openai-completions', provider: 'sample',
  baseUrl: 'https://example.invalid/v1', model: 'stored-model', contextWindow: 65536, maxOutputTokens: 5000,
  thinkingMode: 'reasoning-effort', reasoningEffort: 'max',
  reasoningEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};
const noAction = () => assert.fail('rendering the editor cannot start a connection or save');
function editor(options: { profile?: Profile; sibling?: Profile }, error?: string, busy = false) {
  return render(h(ModelEditor, {
    editor: options, busy, closeModel: noAction, setNotice: noAction, perform: noAction,
    notice: error ? { error: true, text: error } : undefined,
  }));
}

test('the editor starts with one connection form, a live summary and collapsed advanced controls', () => {
  const html = editor({ profile });
  assert.match(html, /编辑模型.*基本连接.*供应商标识.*API 协议.*服务地址.*API Key.*型号 ID.*获取模型/);
  assert.equal(html.match(/<form\b/g)?.length, 1);
  assert.doesNotMatch(html, /pi-model-profile|pi-model-proxy|pi-model-library-search|解锁|pi-remember-model/);
  assert.match(html, /aria-label="高级设置" aria-expanded="false"/);
  assert.match(html, /max · 65,536 Token · 允许图片/);
  assert.match(html, /class="pi-model-advanced-fields"[^>]*hidden/);
  assert.match(html, /name="contextWindow"[^>]*value="65536"/);
  assert.match(html, /name="maxOutputTokens"[^>]*value="5000"/);
  assert.match(html, /type="password"[^>]*placeholder="留空以保留原密钥"[^>]*value=""/);
  assert.match(html, /文本连接测试通过后才保存.*取消.*测试连接.*保存模型/);
});

test('adding a provider, adding a sibling and editing do not share a plaintext credential', () => {
  const fresh = editor({});
  assert.match(fresh, /添加供应商及首个模型.*供应商标识.*选择供应商/);
  assert.match(fresh, /type="password" required=""/);
  const sibling = editor({ sibling: profile });
  assert.match(sibling, /添加模型.*使用此地址已保存的 API Key/);
  assert.doesNotMatch(sibling, /选择供应商|type="password"/);
  for (const source of [{ ...profile, locked: true }, { ...profile, id: 'environment' }]) {
    const html = editor({ sibling: source });
    assert.doesNotMatch(html, /使用此地址已保存的 API Key/);
    assert.match(html, /type="password" required=""/);
  }
});

test('the tier grid distinguishes selectable, selected and mandatory default values without adding protocol tiers', () => {
  const html = editor({ profile });
  assert.equal(html.match(/class="me-level"/g)?.length, 9);
  assert.equal(html.match(/data-default="true"/g)?.length, 1);
  assert.match(html, /class="me-level" data-default="true"><input[^>]*aria-label="max"/);
  assert.match(html, /aria-label="max"[^>]*disabled=""[^>]*checked="".*?>默认</);
  assert.match(html, /aria-label="persistent"[^>]*checked=""/);
  assert.doesNotMatch(html, /aria-label="minimal"[^>]*checked/);
  const fixed = editor({ profile: { ...profile, api: 'google-generative-ai',
    reasoningEffort: 'high', reasoningEffortLevels: ['low', 'high'] } });
  assert.doesNotMatch(fixed, /persistent|ultra|添加档位|最大输出参数/);
  assert.match(fixed, /aria-label="high"[^>]*disabled=""[^>]*checked=""/);
});

test('advanced errors identify their editable field and leave the user draft intact', () => {
  assert.equal(modelLimitIssue('', ''), undefined);
  assert.equal(modelLimitIssue('4096', '')?.field, 'contextWindow');
  assert.equal(modelLimitIssue('4096', '4096')?.field, 'maxOutputTokens');
  assert.equal(modelLimitIssue('4096', '4095'), undefined);
  for (const [message, field] of [
    ['供应商标识无效', 'provider'],
    ['自定义请求头名称无效', 'headersText'], ['请输入有效的推理档位', 'reasoningEffort'],
    ['模型地址与接口协议不匹配', 'baseUrl'], ['API Key 无效', 'apiKey'],
  ]) {
    assert.equal(modelErrorField(message), field);
    const html = editor({ profile }, message);
    const control = html.match(new RegExp('<(?:input|textarea|select)\\b[^>]* name="' + field + '"[^>]*>'))?.[0];
    assert.ok(control && control.includes('aria-invalid="true"'), field);
    assert.match(html, /role="alert"/);
    assert.match(html, /value="stored-model"/);
  }
  assert.equal(modelErrorField('服务器暂时不可用'), undefined);
  assert.match(editor({ profile }, undefined, true), /type="submit" disabled=""/);
});

test('both free entry and native provider presets are available in all three editor modes', () => {
  for (const input of [{}, { profile }, { sibling: profile }]) {
    const html = editor(input);
    const field = html.match(/<input[^>]*name="provider"[^>]*>/)?.[0];
    assert.ok(field && field.includes('aria-label="供应商标识"') && field.includes('placeholder="供应商"'));
    assert.match(html, /<select class="me-presets".*value="google".*Google Gemini.*<select aria-label="API 协议"/);
    assert.match(html, /name="api".*value="google-generative-ai"/);
  }
  assert.match(editor({ profile }), /name="provider"[^>]*value="sample"/);
  assert.match(editor({ profile: { ...profile, provider: 'anthropic', api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/' } }), /value="anthropic" selected=""/);
});

test('changing a provider discards secrets and protocol overrides but keeps model limits', () => {
  const draft: Parameters<typeof applyModelTemplate>[0] = {
    provider: 'custom', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', model: 'existing',
    apiKey: 'temporary', headersText: 'X-Demo: sample', maxOutputTokens: '3000', contextWindow: '50000',
    supportsImages: false, thinkingMode: 'reasoning-effort', reasoningEffort: 'high',
    reasoningEffortLevels: ['high'], customEffort: 'draft', outputTokenField: 'max_tokens', timeoutMs: '9000',
  };
  const changed = applyModelTemplate(draft, 'google');
  assert.equal(changed.provider, 'google');
  assert.equal(changed.api, 'google-generative-ai');
  assert.equal(changed.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(changed.apiKey, '');
  assert.equal(changed.headersText, '');
  assert.equal(changed.thinkingMode, 'default');
  assert.equal(changed.reasoningEffortLevels, undefined);
  assert.equal(changed.reasoningEffort, '');
  assert.equal(changed.outputTokenField, '');
  assert.equal(changed.customEffort, '');
  assert.equal(changed.model, draft.model);
  assert.equal(changed.contextWindow, draft.contextWindow);
  assert.equal(changed.supportsImages, false);
  const manual = applyModelTemplate(changed, '');
  assert.equal(manual.provider, '');
  assert.equal(manual.baseUrl, '');
  assert.equal(draft.provider, 'custom');
});

test('model actions sit outside the scrollable fields in their own grid row', () => {
  const html = editor({ profile });
  let depth = 0;
  const rows = [];
  for (const [tag, close] of html.matchAll(/<(\/?)div\b[^>]*>/g)) {
    if (close) depth--;
    else if (depth++ === 0) rows.push(tag.match(/class="([^"]*)"/)?.[1]);
  }
  assert.deepEqual(rows, ['me-scroll', 'me-footer']);
  assert.match(html, /me-scroll.*me-connection.*pi-model-advanced-toggle.*pi-model-advanced-fields.*headersText.*me-footer.*保存模型/);
  const css = readFileSync(new URL('../src/pi/renderer/model-editor.css', import.meta.url), 'utf8');
  assert.match(css, /grid-template: minmax\(0, 1fr\) auto/);
  assert.match(css, /\.me-scroll\s*{[^}]*overflow: auto/);
  assert.doesNotMatch(css, /position:\s*(?:fixed|sticky)/);
  assert.match(css, /@container \(max-width: 480px\)[\s\S]*pi-model-effort-options { grid-template-columns: repeat\(2/);
  assert.match(css, /@container \(max-width: 315px\)[\s\S]*pi-model-effort-options { grid-template-columns: minmax\(0, 1fr\)/);
});
