import assert from 'node:assert/strict';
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
const { ModelEditor, modelErrorField, modelLimitIssue } =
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
  assert.match(fresh, /添加供应商及首个模型.*选择供应商.*供应商标识/);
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
