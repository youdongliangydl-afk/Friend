import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { companionToolHistory } from '../src/pi/companion-model';
import { PiEngine } from '../src/pi/engine';
import type { FromWorker } from '../src/pi/wire';

const jpeg = '/9j/YWJjZGVmZw==';
const imageResult = { jpeg, width: 80, height: 30, recognized: 'SYNTHETIC-OCR', scope: 'region',
  region: { x: 1, y: 20, width: 80, height: 30 }, perceptionTicket: 'opaque-grant' };
const rawEvidence = /SYNTHETIC-OCR|YWJjZGVmZw|SYNTHETIC-CONTROL|opaque-grant/;

async function run(t: TestContext, allow: boolean, name: string, result: object, changeModel = false) {
  const root = mkdtempSync(join(tmpdir(), 'friend-perception-'));
  const requests: string[] = [];
  const dispatches: { tickets?: string[]; classes: string[]; profile: string }[] = [];
  const events: FromWorker[] = [];
  let file = '';
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async (input: Request, options?: RequestInit) => {
    const body = typeof options?.body === 'string' ? options.body : await input.text();
    requests.push(body);
    const tool = requests.length === 1;
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'view', type: 'function',
      function: { name, arguments: '{}' } }] } : { role: 'assistant', content: requests.length === 2 ? 'DERIVED-SUMMARY' : '合成应答' };
    const frames = [
      { id: 'fake', model: 'test', choices: [{ index: 0, delta, finish_reason: null }] },
      { id: 'fake', model: 'test', choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
    ];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const engine = await PiEngine.open({
    type: 'init', id: 'synthetic', workspace: root, dataDir: join(root, 'transcript'),
    web: { provider: 'duckduckgo' }, kind: 'assistant', companionModelGuard: true,
    config: { model: 'test', modelProfileId: 'synthetic-profile', baseUrl: 'https://test.invalid/v1',
      apiKey: 'synthetic-only', supportsImages: true },
    remote: [{ name, description: 'synthetic', schema: { type: 'object', properties: {} } }],
  }, event => {
    if (event.type === 'ready') file = event.file;
    if (event.type === 'modelDispatch') {
      const tickets = (event as { perceptionTickets?: string[] }).perceptionTickets;
      dispatches.push({ tickets, classes: event.classes, profile: event.profileId });
      void engine.handle({ type: 'answer', id: event.id, value: !tickets?.length || allow });
    } else if (event.type === 'remote') {
      void engine.handle({ type: 'answer', id: event.id, value: { macAction: name, result } });
    } else events.push(event);
  });
  t.after(() => engine.handle({ type: 'close' }));
  await engine.handle({ type: 'send', id: 'read', mode: 'steer', text: '查看屏幕' });
  if (changeModel) await engine.handle({ type: 'model', id: 'switch', config: {
    model: 'second', modelProfileId: 'other-profile', baseUrl: 'https://other.invalid/v1',
    apiKey: 'second-synthetic-only', supportsImages: false,
  } });
  if (allow) await engine.handle({ type: 'send', id: 'next', mode: 'steer', text: '继续文字对话' });
  const transcript = readFileSync(file, 'utf8');
  assert.doesNotMatch(transcript, rawEvidence);
  assert.doesNotMatch(JSON.stringify(events), rawEvidence);
  return { requests, dispatches, transcript, events };
}

test('Pi 真实工具环只向已授权的一次请求附加局部图与 OCR，下轮、UI 与磁盘无原始资料', async t => {
  const { requests, dispatches, events, transcript } = await run(t, true, 'mac_screenshot', imageResult);
  assert.equal(requests.length, 3, JSON.stringify(events.filter(e => e.type === 'settled')));
  assert.deepEqual(dispatches.map(d => d.tickets), [undefined, ['opaque-grant'], undefined]);
  assert.ok(dispatches[1].classes.includes('vision'));
  assert.doesNotMatch(requests[0], rawEvidence);
  assert.match(requests[1], /YWJjZGVmZw/);
  assert.match(requests[1], /SYNTHETIC-OCR/);
  assert.doesNotMatch(requests[1], /opaque-grant/);
  assert.doesNotMatch(requests[2], rawEvidence);
  assert.match(transcript, /DERIVED-SUMMARY/);
  assert.doesNotMatch(requests[2], /DERIVED-SUMMARY/);
  const history = transcript.trim().split('\n').map(row => JSON.parse(row).message).filter(Boolean);
  assert.doesNotMatch(JSON.stringify(history.map(companionToolHistory)), /DERIVED-SUMMARY/);
});

test('Pi 真实工具环对结构化感知也仅投递一次，独立于图像授权', async t => {
  const { requests, dispatches } = await run(t, true, 'mac_inspect', {
    elements: [{ value: 'SYNTHETIC-CONTROL' }], perceptionTicket: 'opaque-grant',
  });
  assert.deepEqual(dispatches[1].tickets, ['opaque-grant']);
  assert.equal(dispatches[1].classes.includes('vision'), false);
  assert.match(requests[1], /SYNTHETIC-CONTROL/);
  assert.doesNotMatch(requests[2], rawEvidence);
});

test('模型投递前 Host 撤权，中止带画面的真实 fetch', async t => {
  const { requests, dispatches } = await run(t, false, 'mac_screenshot', imageResult);
  assert.ok(dispatches.some(d => d.tickets?.includes('opaque-grant')));
  // Pi may retry the text request. That retry gets only an explanatory marker.
  assert.doesNotMatch(JSON.stringify(requests), rawEvidence);
  for (const retry of requests.slice(1)) assert.match(retry, /已停止提交/);
});

test('Personal 工具只返回原始图但缺少授权票据时绝不接受图文内容', async t => {
  const { perceptionTicket: _, ...unbound } = imageResult;
  const { requests, dispatches } = await run(t, true, 'mac_screenshot', unbound);
  assert.ok(dispatches.every(d => !d.tickets?.length));
  assert.doesNotMatch(JSON.stringify(requests), rawEvidence);
});

test('更换到第二个仅有文字许可的模型，旧图、识别文字和基于图像的助手答复均不随历史发送', async t => {
  const { requests, dispatches, transcript } = await run(t, true, 'mac_screenshot', imageResult, true);
  assert.equal(requests.length, 3);
  assert.equal(dispatches[1].profile, 'synthetic-profile');
  assert.equal(dispatches[2].profile, 'other-profile');
  assert.deepEqual(dispatches[2].classes, ['chat']);
  assert.match(transcript, /DERIVED-SUMMARY/);
  assert.doesNotMatch(requests[2], rawEvidence);
  assert.doesNotMatch(requests[2], /DERIVED-SUMMARY/);
});

test('带有恢复标志的旧回执也不能把无凭证画面带入模型请求', async t => {
  const { perceptionTicket: _, ...image } = imageResult;
  const { requests } = await run(t, true, 'mac_screenshot', { ...image, resumedAfterIdle: true });
  assert.doesNotMatch(JSON.stringify(requests), rawEvidence);
});
