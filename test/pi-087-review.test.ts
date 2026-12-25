import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSession, SessionEntry } from '@earendil-works/pi-coding-agent';
import { deliveryEvidence, deliveryVerdict, DeliveryReview } from '../src/pi/completion-review';
import { widgetProbe, widgetReviewResult } from '../src/pi/widget';
import { layoutReview, inspectVisualResponse } from '../src/pi/widget-visual';

function branch() {
  return [
    { type: 'message', id: 'a', message: { role: 'user', content: '核对两份文件并汇总' } },
    {
      type: 'message',
      id: 'b',
      message: {
        role: 'toolResult',
        toolName: 'wait_agent',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'idle',
              id: 'worker',
              entryId: 'result',
              active: false,
              summary: '只读核对完成',
            }),
          },
        ],
      },
    },
    {
      type: 'message',
      id: 'c',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: 'not-public' },
          { type: 'text', text: '马上汇总。' },
        ],
      },
    },
  ] as SessionEntry[];
}
test('delivery check is scoped to one consumed user entry with completed work and public evidence', () => {
  const entries = branch();
  const evidence = deliveryEvidence(entries, 'a');
  assert.deepEqual(evidence?.results, ['只读核对完成']);
  assert(!JSON.stringify(evidence).includes('not-public'));
  assert.equal(deliveryEvidence([entries[0], entries[2]], 'a'), undefined);
  assert.equal(deliveryEvidence([...entries, { ...entries[0], id: 'new' }], 'a'), undefined);
  assert.equal(deliveryVerdict('{"status":"missing","quote":"汇总"}', '马上汇总。'), 'missing');
  for (const raw of [
    '{}',
    '{"status":"missing","quote":"not in answer"}',
    'malformed',
    '{"status":"missing","quote":" " }',
  ])
    assert.equal(deliveryVerdict(raw, '已回复'), 'unknown');
});
test('correction during a pending read-only decision invalidates the stale continuation', async () => {
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const started = barrier();
  const finish = barrier();
  const session = {
    model: { id: 'model', provider: 'test', maxTokens: 1024 },
    sessionManager: { getBranch: branch },
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    modelRuntime: {
      completeSimple: async () => {
        started.resolve();
        await finish.promise;
        return {
          stopReason: 'stop',
          content: [{ type: 'text', text: '{"status":"missing","quote":"马上汇总。"}' }],
        };
      },
    },
  };
  const guard = new DeliveryReview(
    () => session as unknown as AgentSession,
    () => true,
    (s) => s,
  );
  let run!: (event: { outcome: string }, ctx: object) => Promise<unknown>;
  await guard.extension({
    on: (name: string, handler: typeof run) => {
      if (name === 'agent_before_settle') run = handler;
    },
  } as unknown as Parameters<typeof guard.extension>[0]);
  guard.begin('a');
  const outcome = run({ outcome: 'completed' }, {});
  await started.promise;
  guard.cancel();
  finish.resolve();
  assert.equal(await outcome, undefined);
  assert.equal(guard.failure, undefined);
});
test('only a matching image readback counts, and transient screenshots are stripped from persisted reviews', () => {
  const views = [680, 360].map((width, i) => ({
    width,
    issues: [],
    warnings: [],
    image: { marker: String(3210 + i), jpeg: '/9j/ABCD', blank: false },
  }));
  const input = widgetProbe({ samples: [], views });
  const { images, visual } = layoutReview(input.views);
  assert.equal(visual?.status, 'layout');
  assert.equal(images.length, 2);
  const frames = images.map((img) => ({ marker: img.marker, observation: '两条标注相互覆盖', verdict: 'fix' }));
  assert.equal(inspectVisualResponse(JSON.stringify({ frames }), images)?.fixes.length, 2);
  assert.equal(inspectVisualResponse(JSON.stringify({ frames: [...frames].reverse() }), images), undefined);
  assert.equal(inspectVisualResponse(JSON.stringify({ frames: frames.slice(0, 1) }), images), undefined);
  const old = { status: 'checked', samples: 2, attempts: 1, model: true, findings: [] };
  assert.deepEqual(widgetReviewResult(old), old);
  assert.equal(
    widgetReviewResult({ ...old, visual: { ...visual, status: 'checked', frames: 0 } })?.visual,
    undefined,
  );
  assert(!JSON.stringify(widgetReviewResult({ ...old, visual: { ...visual, images } })).includes('jpeg'));
  assert.equal(
    widgetProbe({ views: [{ ...views[0], image: { ...images[0], jpeg: 'x'.repeat(500000) } }] }).views[0].image,
    undefined,
  );
});
