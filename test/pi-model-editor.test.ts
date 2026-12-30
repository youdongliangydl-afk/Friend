import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Profile } from '../src/pi/shared';
import { modelGroupKey, providerLabel } from '../src/pi/renderer/profile-labels';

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

test('one editor shows the connection and model capabilities while keeping transport overrides collapsed', () => {
  const html = editor({ profile });
  assert.match(html, /编辑模型.*基本连接.*供应商名称.*供应商标识.*API 格式.*API 协议.*接口地址.*服务地址.*API Key.*自定义请求头/);
  assert.equal(html.match(/<form\b/g)?.length, 1);
  assert.doesNotMatch(html, /pi-model-profile|pi-model-proxy|pi-model-library-search|解锁|pi-remember-model/);
  assert.match(html, /aria-label="高级设置" aria-expanded="false"/);
  assert.match(html, /aria-label="模型" aria-expanded="true".*获取模型.*型号 ID.*上下文窗口.*最大输出.*推理等级.*默认 max.*支持的附件/);
  assert.match(html, /name="supportsImages" checked=""/);
  assert.match(html, /class="me-transport"[^>]*hidden/);
  assert.doesNotMatch(html, /对象字段|布尔字段|思考模式|enable_thinking|thinking\.type/);
  assert.match(html, /name="contextWindow"[^>]*value="65536"/);
  assert.match(html, /name="maxOutputTokens"[^>]*value="5000"/);
  assert.match(html, /type="password"[^>]*placeholder="留空以保留原密钥"[^>]*value=""/);
  assert.doesNotMatch(html, /文本连接测试通过后才保存|model-scope|测试不验证/);
  assert.match(html, /me-footer.*取消.*测试连接.*保存模型/);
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
  assert.equal(html.match(/class="me-level" data-default="true"/g)?.length, 1);
  assert.equal(html.match(/class="rl-tag"[^>]*data-default="true"/g)?.length, 1);
  assert.match(html, /data-level="max" data-default="true"/);
  assert.match(html, /class="me-level" data-default="true"><input[^>]*aria-label="max"/);
  assert.match(html, /aria-label="max"[^>]*disabled=""[^>]*checked="".*?aria-label="默认 max"/);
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
    ['供应商标识无效', 'provider'], ['供应商 ID 无效', 'provider'], ['供应商名称无效', 'providerName'],
    ['模型输出参数无效', 'outputTokenField'], ['请求超时参数无效', 'timeoutMs'],
    ['自定义请求头名称无效', 'headersText'], ['请输入有效的推理档位', 'reasoningEffort'],
    ['模型地址与接口协议不匹配', 'baseUrl'], ['API Key 无效', 'apiKey'],
  ]) {
    assert.equal(modelErrorField(message), field);
    const html = editor({ profile }, message);
    const control = html.match(new RegExp('<(?:input|textarea|select|button)\\b[^>]* name="' + field + '"[^>]*>'))?.[0];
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
    assert.ok(field && field.includes('aria-label="供应商标识"') && field.includes('placeholder="可选，留空使用 openai-compatible"'));
    assert.match(html, /<input[^>]*aria-label="供应商名称"[^>]*name="providerName"/);
    assert.match(html, /<select class="me-presets".*value="google".*Google Gemini.*<select aria-label="API 协议"/);
    assert.match(html, /name="api".*value="google-generative-ai"/);
  }
  assert.match(editor({ profile }), /name="provider"[^>]*value="sample"/);
  assert.match(editor({ profile: { ...profile, provider: 'anthropic', api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/' } }), /value="anthropic" selected=""/);
});

test('display names survive editing and adding peers without affecting destination or credential binding', () => {
  const named = { ...profile, providerName: '我的模型 Ark Connector' };
  for (const input of [{ profile: named }, { sibling: named }]) {
    const html = editor(input);
    assert.match(html, /name="providerName"[^>]*value="我的模型 Ark Connector"/);
    assert.match(html, /name="provider"[^>]*value="sample"/);
    assert.match(html, /name="baseUrl"[^>]*value="https:\/\/example.invalid\/v1"/);
  }
  assert.equal(providerLabel(named), named.providerName);
  assert.equal(modelGroupKey(named), modelGroupKey(profile));
  assert.equal(providerLabel({ ...named, providerName: '' }), providerLabel(profile));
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
  assert.equal(changed.providerName, 'Google Gemini');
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
  assert.equal(manual.providerName, '');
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
  assert.match(html, /me-scroll.*me-connection.*headersText.*me-model-fields.*me-features.*me-transport.*me-footer.*保存模型/);
  const css = readFileSync(new URL('../src/pi/renderer/model-editor.css', import.meta.url), 'utf8');
  assert.match(css, /grid-template: minmax\(0, 1fr\) auto/);
  assert.match(css, /\.me-scroll\s*{[^}]*overflow: auto/);
  assert.doesNotMatch(css, /position:\s*(?:fixed|sticky)/);
  assert.match(css, /@container \(max-width: 600px\)[\s\S]*me-limits[^{}]*{ grid-template-columns: repeat\(2/);
  assert.match(css, /@container \(max-width: 360px\)[\s\S]*me-limits[^{}]*{ grid-template-columns: minmax\(0, 1fr\)/);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('collapsed errors restore focus and edits preserve only the intended connection', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer',
}, async t => {
  const fixture = await build({
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', outdir: 'virtual',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import './app.css';
      import './settings-panel.css';
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { ModelEditor } from './ModelSettings';
      const profile = ${JSON.stringify(profile)};
      window.calls = [];
      function Editor() {
        const [notice, setNotice] = useState();
        return <ModelEditor editor={{profile}} busy={false} notice={notice} setNotice={setNotice}
          closeModel={() => { window.closedForm = true; }}
          perform={async (action, done) => {
            const { op, provider, providerName, profileId, model, reasoningEffort } = action;
            window.calls.push({op, provider, providerName, profileId, model, reasoningEffort,
              key: !!action.apiKey, extra: !!Object.keys(action.headers).length});
            done?.({models:['unique','unique']});
          }}/>;
      }
      createRoot(document.getElementById('root')).render(
        <div className="pi-settings-panel"><div className="pref-scroll" style={{height:445}}>
          <div className="pref-center"><Editor/></div>
        </div></div>
      );
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 730, height: 500 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', route => route.abort());
  page.setDefaultTimeout(3500);
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const field = (name: string) => page.locator('[name="' + name + '"]');
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const invalid = async (name: string) => {
    await press('保存模型');
    await field(name).waitFor();
    assert.equal(await field(name).getAttribute('aria-invalid'), 'true');
    assert.equal(await field(name).evaluate(node => document.activeElement === node), true);
    assert.equal(await page.evaluate('window.calls.length'), 0);
  };
  await field('providerName').fill('改名 Example');
  await field('providerName').press('Control+Enter');
  await field('providerName').press('Meta+Enter');
  await field('maxOutputTokens').fill('65536');
  await press('模型');
  assert.match(await page.getByRole('button', { name: '模型', exact: true }).innerText(), /max · 65,536 Token · 允许图片/);
  await invalid('maxOutputTokens');
  await field('maxOutputTokens').fill('5000');
  await press('高级设置');
  await field('timeoutMs').fill('0');
  await press('高级设置');
  await press('模型');
  await invalid('timeoutMs');
  await field('timeoutMs').fill('1000');
  await press('自定义请求头');
  await field('headersText').fill('missing separator');
  await press('自定义请求头');
  await invalid('headersText');
  await field('headersText').fill('X-Test: test');
  await press('测试连接');
  assert.deepEqual(await page.evaluate('window.calls'), [{
    op: 'testDraft', provider: 'sample', providerName: '改名 Example', profileId: 'saved',
    model: 'stored-model', reasoningEffort: 'max', key: false, extra: true,
  }]);
  await press('获取模型');
  await field('model').focus();
  assert.equal(await field('model').inputValue(), 'unique');
  assert.equal(await page.locator('datalist option').count(), 1);
  await press('供应商标识');
  for (const change of [
    () => field('provider').fill('new'),
    () => field('api').selectOption('openai-responses'),
    () => field('baseUrl').fill('https://alternate.example.invalid/v1'),
    () => page.locator('.me-presets').selectOption('google'),
  ]) {
    await field('apiKey').fill('synthetic');
    await field('headersText').fill('X-Test: test');
    await change();
    assert.ok(!await field('apiKey').inputValue() && !await field('headersText').inputValue());
    assert.equal(await page.locator('datalist option').count(), 0);
    assert.equal(await page.getByRole('button', { name: '保存模型' }).isDisabled(), true);
  }
  assert.equal(await field('api').inputValue(), 'google-generative-ai');
  assert.equal(await field('providerName').inputValue(), 'Google Gemini');
  assert.equal(await field('model').inputValue(), 'unique');
  await press('取消');
  assert.equal(await page.evaluate('window.closedForm'), true);
  assert.deepEqual(await page.evaluate('window.calls.map(c => c.op)'), ['testDraft', 'listModels']);
  assert.deepEqual(errors, []);
});
