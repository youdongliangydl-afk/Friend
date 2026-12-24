import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { retryCheckpointArgs } from '../src/pi/ptc-retry';

function fixture(
  params: Record<string, unknown> = { fields: ['sku', 'total'] },
  name = 'ptc_checkpoint',
  callId = 'c',
) {
  const args = { paths: ['a.json', 'b.json', 'c.json'], ...params };
  const counted = Array.isArray(params.count);
  const body = {
    items: args.paths.map((path, index) =>
      index
        ? { path, ok: false, error: 'not found' }
        : {
            path,
            ok: true,
            cached: false,
            sha256: 'a'.repeat(64),
            ...(counted ? { counts: [1, 2] } : { value: { sku: 1, total: 6 } }),
          },
    ),
    failed: 2,
    succeeded: 1,
    cached: 0,
    elapsedMs: 1,
    ...(counted ? { countedLiterals: params.count } : {}),
  };
  return [
    { type: 'message', id: 'question', message: { role: 'user', content: 'check' } },
    {
      type: 'message',
      id: 'plan',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: args }] },
    },
    { type: 'message', id: 'another', message: { role: 'toolResult', toolCallId: 'unrelated' } },
    {
      type: 'message',
      id: 'original',
      message: {
        role: 'toolResult',
        toolName: 'ptc_checkpoint',
        toolCallId: 'c',
        content: [{ type: 'text', text: JSON.stringify(body) }],
      },
    },
  ] as unknown as SessionEntry[];
}
test('重试仅取原 Pi 调用中实际失败的相对路径，原顺序、字段或计数参数不变', () => {
  assert.deepEqual(retryCheckpointArgs(fixture(), 'original', ['c.json', 'b.json']), {
    paths: ['b.json', 'c.json'],
    fields: ['sku', 'total'],
  });
  assert.deepEqual(retryCheckpointArgs(fixture({ count: ['one', 'two'] }), 'original', ['c.json']), {
    paths: ['c.json'],
    count: ['one', 'two'],
  });
});
test('伪造成功项、越权路径、错配工具、其他轮次及原项目历史均无法重试', () => {
  for (const paths of [
    ['a.json'],
    ['other.json'],
    ['b.json', 'a.json'],
    ['b.json', 'b.json'],
    ['/root'],
    ['../b.json'],
    [],
    ['(不安全路径)'],
  ])
    assert.throws(() => retryCheckpointArgs(fixture(), 'original', paths));
  for (const branch of [
    fixture({}, 'write'),
    fixture({}, undefined, 'z'),
    fixture().slice(-2),
    [...fixture().slice(0, 2), fixture()[0], fixture()[3]],
  ])
    assert.throws(() => retryCheckpointArgs(branch, 'original', ['c.json']));
  for (const id of ['plan', 'original'])
    assert.throws(() => retryCheckpointArgs(fixture(), 'original', ['b.json'], [id]));
});
