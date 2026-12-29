import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { displayMessage } from '../src/pi/engine-history';
import { isHttp403Failure, isRefusedReply } from '../src/pi/renderer/error-retry';
import { readablePersonalFailure } from '../src/pi/renderer/personal-delivery-report';
import type { Message, Session, View } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { Conversation, SessionStatus } = await import('../src/pi/renderer/Conversation').finally(() => styles.deregister());

const failure = '403 status code (no body)';
function reply(errorMessage = failure, text = '') {
  return displayMessage({
    type: 'message', id: 'a', parentId: 'q', timestamp: new Date(2).toISOString(),
    message: {
      role: 'assistant', timestamp: 2, content: text ? [{ type: 'text', text }] : [],
      stopReason: 'error', errorMessage, api: 'openai-completions', provider: 'fixture', model: 'fixture',
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  })!;
}

function screen(answer: Message, patch: Partial<Session> = {}, tools: Message[] = []) {
  const view: View = {
    session: { id: 's', kind: 'chat', status: 'failed', error: answer.text, created: 1, updated: 2,
      title: '会话', workspace: '/synthetic', model: 'fixture', permission: 'ask', pinned: false, archived: false, ...patch },
    messages: [{ id: 'q', entryId: 'q', role: 'user', text: '测试', at: 1 }, ...tools, answer],
    delta: '', pending: [], queue: [], tools: [],
  };
  const noop = () => {};
  const html = render(h(Conversation, {
    view, personalMainChat: view.session.kind === 'assistant',
    onQuote: noop, onOpenUrl: noop, onOpenFile: noop, onEdit: async () => {},
    onModelSettings: () => assert.fail('settings require a user action'),
    onRetry: async () => assert.fail('no automatic retry'),
    act: async () => assert.fail('no host action while presenting an error'),
  }));
  return html + render(h(SessionStatus, { view }));
}

test('Work explains an empty 403 before disclosure and keeps only the status in the details', () => {
  for (const raw of [failure, 'HTTP 403: {"error":"permission denied","url":"https://service.invalid/hidden"}']) {
    const answer = reply(raw);
    assert.equal(answer.emptyFailure, true);
    const html = screen(answer);
    assert.match(html, /请求被拒绝.*仅凭状态码无法确定原因.*模型服务、接口访问权限和当前数据范围/);
    assert.match(html, />检查模型设置<\/button>.*>重试<\/button>.*<details class="pi-model-error">.*<pre>HTTP 403<\/pre>/s);
    assert.equal(html.match(/403/g)?.length, 1);
    assert.doesNotMatch(html, /密钥|未获授权|no body|permission denied|service\.invalid/);
    assert.equal(answer.text, raw);
  }
});

test('Personal keeps diagnostics private and an independent local permission warning remains visible', () => {
  const local = '此模型未获授权使用「对话与附件」，请核对数据使用范围。';
  const html = screen(reply(), { kind: 'assistant', error: local });
  assert.match(html, /请求被拒绝.*检查模型设置/s);
  assert.ok(html.includes(local));
  assert.doesNotMatch(html, /403|no body|>重试<\/button>/);
  assert.equal(readablePersonalFailure(local), local);
  assert.equal(readablePersonalFailure('401 status code (no body)'), '本次请求未获授权，请先检查访问权限。');
});

test('only a transport refusal on an empty assistant error receives model guidance', () => {
  for (const raw of ['HTTP 403', '403 Forbidden', 'status code: 403', 'HTTP status code: 403',
    '403 permission denied', 'API error (403): {}', '403 {"error":"blocked"}'])
    assert.equal(isHttp403Failure(raw), true, raw);
  for (const raw of ['401 status code (no body)', 'HTTP 4030', '第 403 行', '403 tokens', '用户拒绝访问项目 403'])
    assert.equal(isHttp403Failure(raw), false, raw);
  assert.equal(isHttp403Failure(failure, 401), false);
  assert.equal(isHttp403Failure('', 403), true);
  const partial = reply(failure, 'HTTP 403 的常见含义');
  assert.ok(screen(partial).includes(partial.text));
  assert.doesNotMatch(screen(partial), /请求被拒绝|检查模型设置/);
  for (const message of [partial, { ...reply(), lengthTruncated: true }, { ...reply(), error: false },
    { ...reply(), role: 'tool' }, { ...reply(), role: 'user' }] as const)
    assert.equal(isRefusedReply(message), false);
  assert.doesNotMatch(screen(reply('HTTP 401')), /请求被拒绝|检查模型设置/);
});

test('opening model settings never makes an ineligible reply retryable', () => {
  for (const html of [screen(reply(), { archived: true }), screen(reply(), { managed: true }),
    screen(reply(), {}, [{ id: 't', at: 1, role: 'tool', tool: 'read', text: '已读取' }])]) {
    assert.match(html, /检查模型设置/);
    assert.doesNotMatch(html, />重试<\/button>/);
  }
});
