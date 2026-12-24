import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { handoffRows, makeHandoffInput } from '../src/pi/handoff';
import type { OpenAIConfig } from '../src/pi/model-config';

const now = Date.now();
function entry(id: string, message: object): SessionMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(now).toISOString(),
    message: { timestamp: now, ...message } as SessionMessageEntry['message'],
  };
}
const config: OpenAIConfig = { baseUrl: 'http://127.0.0.1', model: 'fixture', apiKey: 'fixture' };

test('handoff input carries only public dialogue text and no tool, attachment, reasoning or hidden event content', () => {
  const user = '继续修复';
  const attachmentName = 'secret.txt';
  const prefix = '\n\n[附件资料 ' + JSON.stringify(attachmentName) + ']\n';
  const attachment = 'SECRET_ATTACHMENT';
  const branch: SessionEntry[] = [
    entry('a', {
      role: 'user',
      content: user + prefix + attachment + '\n[附件结束]',
      forestMaterials: {
        length: user.length,
        files: [{ name: attachmentName, start: user.length + prefix.length, size: attachment.length }],
      },
    }),
    entry('b', {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'SECRET_REASONING' },
        { type: 'toolCall', name: 'read', id: 'x', arguments: { path: 'SECRET_ARGS' } },
      ],
    }),
    entry('c', { role: 'toolResult', content: [{ type: 'text', text: 'SECRET_TOOL' }] }),
    entry('d', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '已定位问题' }] }),
    entry('e', { role: 'user', content: 'SECRET_EVENT' }),
    entry('f', {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'SECRET_EVENT_ANSWER' }],
    }),
    entry('g', { role: 'user', content: 'SECRET_SCHEDULE', forestTaskOrigin: 'scheduled' }),
    entry('h', {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'SECRET_SCHEDULE_ANSWER' }],
    }),
    entry('i', { role: 'user', content: '下一步' }),
    entry('j', { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'SECRET_ERROR' }] }),
  ];
  const rows = handoffRows(branch, new Set(['e']));
  assert.deepEqual(rows, [
    { role: 'user', text: user },
    { role: 'assistant', text: '已定位问题' },
    { role: 'user', text: '下一步' },
  ]);
  const { prompt, scope } = makeHandoffInput(rows, '聚焦代码', config);
  assert.doesNotMatch(prompt, /SECRET_|secret\.txt/);
  assert.equal(JSON.parse(prompt).focus, '聚焦代码');
  assert.match(scope, /未包含附件内容/);
});

test('handoff rejects malformed attachment snapshots before exposing private text', () => {
  const branch = [
    entry('a', { role: 'user', content: 'secret', forestMaterials: { length: 99, files: [] } }),
  ];
  assert.throws(() => handoffRows(branch, new Set()), /附件快照/);
});

test('handoff bounds serialized bytes, retains the recent suffix and marks truncation explicitly', () => {
  const rows = [
    { role: 'user' as const, text: 'old' },
    { role: 'assistant' as const, text: '😀'.repeat(12000) + '末尾' },
    { role: 'user' as const, text: '继续' },
  ];
  const result = makeHandoffInput(rows, '', { ...config, contextWindow: 8192, maxOutputTokens: 1024 });
  const body = JSON.parse(result.prompt);
  assert.ok(Buffer.byteLength(result.prompt) < 8192 - 1024);
  assert.equal(body.omittedEarlierRows, 1);
  assert.equal(body.shortenedMessage, true);
  assert.match(body.history[0].text, /前文已截断/);
  assert.match(body.history[0].text, /末尾$/);
  assert.equal(body.history.at(-1).text, '继续');
  assert.match(result.scope, /历史已截断/);
  assert.throws(() => makeHandoffInput([], '', config), /没有可交接/);
});
