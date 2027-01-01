import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import {
  visualFrameTimeMs,
  visualReferenceContext,
  type AnswerVisualKind,
  type AnswerVisualScope,
  type VisualReference,
} from '../src/pi/answer-visual-contract';
import { AnswerVisualService, generateAnswerVisual, type AnswerVisualSource } from '../src/pi/answer-visual-service';

const scope: AnswerVisualScope = { surface: 'work', profileId: 'local-a', projectId: 'proj-1', conversationId: 'session-1' };
const original = '先做两天验证。\n证据充分后进行发布；样本不足则延期。';
const source: AnswerVisualSource = {
  text: original,
  model: { baseUrl: 'https://example.com/v1', model: 'fixture', apiKey: 'fixture' },
  consentKey: 'consent-1',
};

function payload(kind: AnswerVisualKind) {
  return {
    title: '验证后发布',
    layout: 'flow',
    nodes: [
      { id: 'a', label: '验证', detail: '验证需两天', source: '先做两天验证。' },
      { id: 'b', label: '发布决策', detail: '取决于验证证据', source: '证据充分后进行发布；样本不足则延期。' },
    ],
    edges: [{ from: 'a', to: 'b', label: '依据' }],
    scenes: kind === 'diagram' ? [] : [
      { focus: ['a'], caption: '先核对样本', seconds: 1.02 },
      { focus: ['b'], caption: '证据支持发布才继续', seconds: 1 },
    ],
  };
}

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-visual-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('lazy read, duplicate click, kind isolation, durable reload, and historical scope authorization', async t => {
  let providerCalls = 0;
  let generationLookups = 0;
  let current: AnswerVisualSource | undefined = source;
  const store = directory(t);
  const make = () => new AnswerVisualService({
    directory: store,
    resolve(s, messageId, _version, generation) {
      if (generation) generationLookups += 1;
      if (s.surface === scope.surface && s.profileId === scope.profileId &&
          s.projectId === scope.projectId && s.conversationId === scope.conversationId && messageId === 'response') {
        return current;
      }
    },
    async generate(_current, kind) {
      providerCalls += 1;
      return payload(kind);
    },
  });
  const service = make();
  assert.equal(service.read(scope, 'response', 'diagram'), null);
  assert.equal(service.read(scope, 'response', 'video'), null);
  assert.equal(generationLookups, 0);
  assert.equal(providerCalls, 0);
  const diagram1 = service.generate(scope, 'response', 'diagram');
  const diagram2 = service.generate(scope, 'response', 'diagram');
  assert.equal(diagram1, diagram2);
  const diagram = await diagram1;
  assert.equal(providerCalls, 1);
  assert.equal(service.read(scope, 'response', 'video'), null);
  assert.deepEqual(await make().generate(scope, 'response', 'diagram'), diagram);
  assert.equal(providerCalls, 1);

  const workFromAnotherProject = { ...scope, projectId: 'proj-2' };
  assert.equal(service.read(workFromAnotherProject, 'response', 'diagram', diagram.version), null);
  for (const other of [
    { ...scope, profileId: 'local-b' },
    { ...scope, conversationId: 'session-2' },
    { surface: 'personal', profileId: scope.profileId, conversationId: scope.conversationId } as const,
  ]) assert.equal(service.read(other, 'response', 'diagram', diagram.version), null);

  current = { ...source, text: '编辑后的回复内容。' };
  assert.equal(make().read(scope, 'response', 'diagram'), null);
  assert.deepEqual(make().read(scope, 'response', 'diagram', diagram.version), diagram);
  current = undefined;
  assert.equal(make().read(scope, 'response', 'diagram', diagram.version), null);
});

test('legacy Bots files stay intact and inaccessible across visual operations and supported scopes', async t => {
  const store = directory(t);
  const version = createHash('sha256').update(original).digest('hex');
  const personal: AnswerVisualScope = { surface: 'personal', profileId: scope.profileId, conversationId: scope.conversationId };
  const key = JSON.stringify(['bots', personal.profileId, null, personal.conversationId, 'response', 'video']);
  const filename = createHash('sha256').update(JSON.stringify([key, version])).digest('hex') + '.json';
  const legacy = JSON.stringify({ key, source: original, visual: { ...payload('video'), title: '旧讨论组资料', kind: 'video', version } });
  const legacyPath = join(store, filename);
  writeFileSync(legacyPath, legacy);
  const reference: VisualReference = {
    messageId: 'response', version, kind: 'video',
    anchor: { frame: 31, timeMs: visualFrameTimeMs(31), points: [{ x: 0.13, y: 0.8 }] },
  };
  let lookups = 0;
  let providerCalls = 0;
  const service = new AnswerVisualService({
    directory: store,
    resolve: () => { lookups += 1; return source; },
    generate: async (_source, kind) => { providerCalls += 1; return payload(kind); },
  });
  for (const surface of ['bots', 'unknown']) {
    const unsupported = { ...personal, surface } as AnswerVisualScope;
    assert.throws(() => service.read(unsupported, 'response', 'video', version), /会话范围无效/);
    assert.throws(() => service.generate(unsupported, 'response', 'video'), /会话范围无效/);
    assert.throws(() => service.cancel(unsupported, 'response', 'video'), /会话范围无效/);
    assert.throws(() => service.resolveReference(unsupported, reference), /会话范围无效/);
  }
  assert.equal(lookups, 0);
  assert.equal(providerCalls, 0);
  for (const supported of [personal, scope]) {
    assert.equal(service.read(supported, 'response', 'video', version), null);
    assert.throws(() => service.resolveReference(supported, reference), /不可访问/);
    const generated = await service.generate(supported, 'response', 'video');
    assert.equal(generated.title, '验证后发布');
    assert.equal(service.resolveReference(supported, reference).title, generated.title);
  }
  assert.equal(providerCalls, 2);
  assert.equal(readFileSync(legacyPath, 'utf8'), legacy);
});

test('a cancelled or revoked request never publishes its late result and can be retried', async t => {
  let current = source;
  let dispatch: AbortSignal | undefined;
  let finish: (result: unknown) => void = () => assert.fail('provider did not start');
  const service = new AnswerVisualService({
    directory: directory(t), resolve: () => current,
    generate: async (_source, _kind, signal) => {
      dispatch = signal;
      return new Promise(resolve => { finish = resolve; });
    },
  });
  const canceled = service.generate(scope, 'response', 'diagram');
  await setImmediate();
  service.cancel(scope, 'response', 'diagram');
  assert.equal(dispatch?.aborted, true);
  await assert.rejects(canceled, /取消/);
  finish(payload('diagram'));
  assert.equal(service.read(scope, 'response', 'diagram'), null);

  const revoked = service.generate(scope, 'response', 'diagram');
  await setImmediate();
  current = { ...source, consentKey: 'revoked-authorization' };
  finish(payload('diagram'));
  await assert.rejects(revoked, /授权已变更/);
  assert.equal(service.read(scope, 'response', 'diagram'), null);

  const retried = service.generate(scope, 'response', 'diagram');
  await setImmediate();
  const bad = payload('diagram');
  bad.nodes[0].source = '编造了一条依据';
  finish(bad);
  await assert.rejects(retried, /缺少可核对的原文依据/);
  assert.equal(service.read(scope, 'response', 'diagram'), null);

  const success = service.generate(scope, 'response', 'diagram');
  await setImmediate();
  finish(payload('diagram'));
  const saved = await success;
  assert.deepEqual(service.read(scope, 'response', 'diagram'), saved);
});

test('reopened references preserve exact frames, normalized paths, and the original excerpt', async t => {
  const store = directory(t);
  const make = () => new AnswerVisualService({
    directory: store, resolve: () => source, generate: async (_source, kind) => payload(kind),
  });
  const video = await make().generate(scope, 'response', 'video');
  const mark: VisualReference = {
    messageId: 'response',
    version: video.version,
    kind: 'video',
    anchor: { frame: 31, timeMs: visualFrameTimeMs(31), points: [{ x: 0.13, y: 0.8 }, { x: 0.19, y: 0.2 }] },
  };
  const service = make();
  const resolved = service.resolveReference(scope, mark);
  assert.deepEqual(resolved.anchor, mark.anchor);
  assert.deepEqual(resolved.excerpts, ['证据充分后进行发布；样本不足则延期。']);
  assert.equal(resolved.caption, '证据支持发布才继续');
  assert.match(visualReferenceContext([resolved]), /样本不足则延期/);
  assert.throws(() => service.resolveReference(scope, {
    ...mark, anchor: { ...mark.anchor, frame: 61, timeMs: visualFrameTimeMs(61) },
  }), /超出时长/);
  assert.throws(() => service.resolveReference(scope, {
    ...mark, anchor: { ...mark.anchor, timeMs: mark.anchor.timeMs + 1 },
  }), /引用无效/);
  assert.throws(() => service.resolveReference(scope, {
    ...mark, anchor: { ...mark.anchor, points: [{ x: -0.1, y: 0.1 }] },
  }), /引用无效/);
  assert.throws(() => service.resolveReference(scope, {
    ...mark, anchor: { ...mark.anchor, nodeIds: ['missing-node'] },
  }), /引用节点不在/);
});

test('the real model adapter makes zero HTTP calls for discovery and one on a failed or successful click', async t => {
  const bodies: string[] = [];
  let rateLimited = false;
  const provider = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks).toString());
    if (rateLimited) {
      return res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        .end(JSON.stringify({ error: { message: 'fixture rate limit' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (choice: object) => res.write('data: ' + JSON.stringify({
      id: 'fixture', model: 'fixture', choices: [{ index: 0, ...choice }],
    }) + '\n\n');
    write({ delta: { role: 'assistant', content: JSON.stringify(payload('diagram')) }, finish_reason: null });
    write({ delta: {}, finish_reason: 'stop' });
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  await once(provider, 'listening');
  const transportSource: AnswerVisualSource = {
    ...source,
    model: { ...source.model!, timeoutMs: 4000, baseUrl: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1' },
  };
  const service = new AnswerVisualService({
    directory: directory(t), resolve: () => transportSource, generate: generateAnswerVisual,
  });
  assert.equal(service.read(scope, 'response', 'diagram'), null);
  assert.equal(service.read(scope, 'response', 'video'), null);
  assert.equal(bodies.length, 0);
  rateLimited = true;
  await assert.rejects(service.generate(scope, 'response', 'diagram'), /未返回完整内容/);
  assert.equal(bodies.length, 1);
  rateLimited = false;
  await Promise.all([
    service.generate(scope, 'response', 'diagram'),
    service.generate(scope, 'response', 'diagram'),
  ]);
  assert.equal(bodies.length, 2);
  const request = JSON.parse(bodies[1]);
  assert.equal(request.tools, undefined);
  assert.deepEqual(JSON.parse(request.messages.at(-1).content), { kind: 'diagram', original });
  assert.equal(service.read(scope, 'response', 'video'), null);
  await service.generate(scope, 'response', 'diagram');
  assert.equal(bodies.length, 2);
});
