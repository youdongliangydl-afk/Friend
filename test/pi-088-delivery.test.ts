import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSession, SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  deliveryCheck,
  deliveryEvidence,
  deliveryVerdict,
  DeliveryReview,
  type DeliveryRequirement,
} from '../src/pi/completion-review';

function user(id: string, text: string) {
  return { type: 'message', id, message: { role: 'user', content: text } } as unknown as SessionEntry;
}
function assistant(id: string, text: string) {
  return {
    type: 'message',
    id,
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] },
  } as unknown as SessionEntry;
}
function tool(
  id: string,
  toolName: string,
  text: string,
  options: { isError?: boolean; details?: Record<string, unknown> } = {},
) {
  return {
    type: 'message',
    id,
    message: {
      role: 'toolResult',
      toolName,
      isError: options.isError,
      details: options.details,
      content: [{ type: 'text', text }],
    },
  } as unknown as SessionEntry;
}

const request = '把四月和五月分派给两个子任务，等双方交回后给我月份编号和合计。';
const full = '四月 MAPLE-847，五月 PINE-364，合计 7 项。';
const partial = '四月 MAPLE-847，五月 PINE-364。';
const deliveredBoth: DeliveryRequirement[] = [
  { requestQuote: '月份编号', status: 'delivered', answerQuote: '四月 MAPLE-847，五月 PINE-364' },
  { requestQuote: '合计', status: 'delivered', answerQuote: '合计 7 项' },
];
const missingTotal: DeliveryRequirement[] = [
  { requestQuote: '月份编号', status: 'delivered', answerQuote: '四月 MAPLE-847，五月 PINE-364' },
  {
    requestQuote: '合计',
    status: 'missing',
    answerQuote: '四月 MAPLE-847，五月 PINE-364。',
    missing: '合计数量',
  },
];

test('structured delivery check needs grounded item coverage and rejects bare or forged claims', () => {
  const complete = deliveryCheck(JSON.stringify({ status: 'complete', requirements: deliveredBoth }), {
    request,
    answer: full,
  });
  assert.equal(complete.status, 'complete');
  assert.equal(complete.requirements.length, 2);

  // Old bare complete stays compatible for the legacy helper but is not proof here.
  assert.equal(deliveryVerdict('{"status":"complete","quote":""}', full), 'complete');
  for (const raw of [
    '{"status":"complete"}',
    '{"status":"complete","quote":""}',
    '{"status":"complete","requirements":[]}',
    '{"status":"unknown","requirements":[]}',
  ])
    assert.equal(deliveryCheck(raw, { request, answer: full }).status, 'unknown');

  // The reviewer claims both are delivered but the total has no verbatim answer evidence.
  const unsupported = deliveryCheck(JSON.stringify({ status: 'complete', requirements: deliveredBoth }), {
    request,
    answer: partial,
  });
  assert.equal(unsupported.status, 'unknown');

  const groundedMonths: DeliveryRequirement = {
    requestQuote: '月份编号',
    status: 'delivered',
    answerQuote: '四月 MAPLE-847',
  };
  for (const forged of [
    { requestQuote: '不存在的交付项', status: 'delivered', answerQuote: '合计 7 项' },
    { requestQuote: '合计', status: 'delivered', answerQuote: '编造的合计 9 项' },
    { requestQuote: '合计', status: 'missing', answerQuote: '编造的答复', missing: '合计数量' },
    { requestQuote: '合计', status: 'missing', answerQuote: '四月 MAPLE-847', missing: '' },
  ])
    assert.equal(
      deliveryCheck(JSON.stringify({ status: 'missing', requirements: [groundedMonths, forged] }), {
        request,
        answer: '四月 MAPLE-847，合计 7 项。',
      }).status,
      'unknown',
    );

  // A quote may not be stitched together from two public texts.
  assert.equal(
    deliveryCheck(
      JSON.stringify({
        status: 'complete',
        requirements: [
          groundedMonths,
          { requestQuote: '合计', status: 'delivered', answerQuote: '四月 MAPLE-847，合计 7 项' },
        ],
      }),
      { request, answer: '合计 7 项。', previous: ['四月 MAPLE-847'] },
    ).status,
    'unknown',
  );

  // Legacy grounded missing evidence still requests a repair; forged legacy quotes do not.
  const legacy = deliveryCheck('{"status":"missing","quote":"下面将直接汇总"}', {
    request,
    answer: '两份计数一致，下面将直接汇总。',
  });
  assert.equal(legacy.status, 'missing');
  assert.equal(legacy.legacy, true);
  assert.equal(
    deliveryCheck('{"status":"missing","quote":"虚构的答复"}', { request, answer: full }).status,
    'unknown',
  );

  // A missing report must actually point at a missing item, and all-delivered items
  // cannot silently override an outer "missing" declaration.
  assert.equal(
    deliveryCheck(JSON.stringify({ status: 'missing', requirements: [deliveredBoth[0]] }), {
      request,
      answer: '四月 MAPLE-847，五月 PINE-364',
    }).status,
    'unknown',
  );
  assert.equal(
    deliveryCheck(JSON.stringify({ status: 'missing', requirements: deliveredBoth }), {
      request,
      answer: full,
    }).status,
    'unknown',
  );
});

test('missing items are locatable and partial or total alone never proves coverage', () => {
  const check = deliveryCheck(JSON.stringify({ status: 'missing', requirements: missingTotal }), {
    request,
    answer: partial,
  });
  assert.equal(check.status, 'missing');
  assert.deepEqual(
    check.missing.map((item) => ({ requestQuote: item.requestQuote, missing: item.missing })),
    [{ requestQuote: '合计', missing: '合计数量' }],
  );
  assert.equal(check.requirements.length, 2);

  // Claiming only the total is delivered still leaves the other explicit item uncovered.
  const onlyTotal = deliveryCheck(
    JSON.stringify({
      status: 'missing',
      requirements: [
        { requestQuote: '月份编号', status: 'missing', answerQuote: '合计 7 项。', missing: '月份编号' },
        { requestQuote: '合计', status: 'delivered', answerQuote: '合计 7 项' },
      ],
    }),
    { request, answer: '合计 7 项。' },
  );
  assert.equal(onlyTotal.status, 'missing');
  assert.deepEqual(
    onlyTotal.missing.map((item) => item.requestQuote),
    ['月份编号'],
  );
});

test('repair recheck is constrained by the original requirements and catches dropped items', () => {
  const first = deliveryCheck(JSON.stringify({ status: 'missing', requirements: missingTotal }), {
    request,
    answer: partial,
  });
  assert.equal(first.status, 'missing');
  const constraints = first.requirements;

  const dropped = deliveryCheck(
    JSON.stringify({
      status: 'complete',
      requirements: [{ requestQuote: '合计', status: 'delivered', answerQuote: '合计 7 项' }],
    }),
    { request, answer: '合计 7 项。', previous: [partial], constraints },
  );
  assert.equal(dropped.status, 'missing');
  assert.ok(dropped.missing.some((item) => item.requestQuote === '月份编号'));

  // An originally missing item cannot be "delivered" by quoting the old partial answer.
  const oldQuote = deliveryCheck(
    JSON.stringify({
      status: 'complete',
      requirements: [deliveredBoth[0], { requestQuote: '合计', status: 'delivered', answerQuote: partial }],
    }),
    { request, answer: '补答完成。', previous: [partial], constraints },
  );
  assert.equal(oldQuote.status, 'missing');
  assert.ok(oldQuote.missing.some((item) => item.requestQuote === '合计'));

  const repaired = deliveryCheck(JSON.stringify({ status: 'complete', requirements: deliveredBoth }), {
    request,
    answer: '合计 7 项。',
    previous: [partial],
    constraints,
  });
  assert.equal(repaired.status, 'complete');
});

test('evidence covers two or more real results or multiple files without slowing a single simple read', () => {
  const ask = '读取 a.txt 和 b.txt 并比较';
  assert.equal(
    deliveryEvidence([user('u', ask), tool('t1', 'read', 'a=1'), assistant('a', 'a=1')], 'u'),
    undefined,
  );

  const twoReads = [
    user('u', ask),
    tool('t1', 'read', 'a=1'),
    tool('t2', 'read', 'b=2'),
    assistant('a', 'a=1，b=2'),
  ];
  assert.equal(deliveryEvidence(twoReads, 'u')?.steps, 2);

  const files = (count: number) =>
    JSON.stringify({
      items: Array.from({ length: count }, (_, i) => ({
        ok: true,
        path: 'f' + i + '.txt',
        content: 'value ' + i,
      })),
    });
  const batch = [user('u', ask), tool('t1', 'read_batch', files(2)), assistant('a', '比较完成')];
  assert.equal(deliveryEvidence(batch, 'u')?.steps, 2);
  const sources = deliveryEvidence(batch, 'u')!.results;
  assert.deepEqual(sources.map((s) => JSON.parse(s)), [
    { path: 'f0.txt', text: 'value 0' }, { path: 'f1.txt', text: 'value 1' },
  ]);
  assert.equal(
    deliveryEvidence([user('u', ask), tool('t1', 'read_batch', files(1)), assistant('a', '完成')], 'u'),
    undefined,
  );

  // Failed or empty receipts never count as successful results.
  assert.equal(
    deliveryEvidence(
      [
        user('u', ask),
        tool('t1', 'read', 'a=1'),
        tool('t2', 'read', 'failed', { isError: true }),
        assistant('a', 'a=1'),
      ],
      'u',
    ),
    undefined,
  );
  assert.equal(
    deliveryEvidence(
      [
        user('u', ask),
        tool('t1', 'read', 'a=1'),
        tool('t2', 'read', 'failed', { details: { status: 'failed' } }),
        assistant('a', 'a=1'),
      ],
      'u',
    ),
    undefined,
  );

  // A delivered card with visible text remains checkable; an empty confirmation stays fast.
  const card = [
    user('c', '做个卡片并给出文字分析'),
    tool('w', 'show_widget', '卡片已展示'),
    assistant('a', '分析：增长'),
  ];
  const cardEvidence = deliveryEvidence(card, 'c');
  assert.equal(cardEvidence?.cardDelivered, true);
  assert.equal(cardEvidence?.answer, '分析：增长');
  assert.equal(
    deliveryEvidence(
      [user('c', '做个卡片'), tool('w', 'show_widget', '卡片已展示'), assistant('a', '')],
      'c',
    ),
    undefined,
  );
  // A failed card receipt is not delivered work and cannot make a short turn checkable.
  assert.equal(
    deliveryEvidence(
      [
        user('c', '做个卡片并分析'),
        tool('w', 'show_widget', '失败', { details: { status: 'failed' } }),
        assistant('a', '完成'),
      ],
      'c',
    ),
    undefined,
  );
});

test('review flow keeps one tool-less repair, real usage, feedback only on missing items and original constraints', async () => {
  const ask = '给我四月和五月的月份编号和合计';
  const firstAnswer = '四月 MAPLE-847，五月 PINE-364。';
  const finalAnswer = '合计 7 项；四月 MAPLE-847，五月 PINE-364。';
  let branch: SessionEntry[] = [
    user('u1', ask),
    tool('t1', 'read', 'april'),
    tool('t2', 'read', 'may'),
    assistant('a1', firstAnswer),
  ];
  const checks: string[] = [];
  const usage: unknown[] = [];
  const missingResponse = {
    stopReason: 'stop',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'missing',
          requirements: [
            { requestQuote: '月份编号', status: 'delivered', answerQuote: '四月 MAPLE-847，五月 PINE-364' },
            {
              requestQuote: '合计',
              status: 'missing',
              answerQuote: firstAnswer,
              missing: '合计数量',
            },
          ],
        }),
      },
    ],
    usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 },
  };
  const completeResponse = {
    stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify({ status: 'complete', requirements: deliveredBoth }) }],
    usage: { totalTokens: 14, inputTokens: 9, outputTokens: 5 },
  };
  let queue: unknown[] = [missingResponse, completeResponse];
  const session = {
    model: { id: 'model', provider: 'test', maxTokens: 2048 },
    sessionManager: { getBranch: () => branch },
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    modelRuntime: {
      completeSimple: async (
        _model: unknown,
        input: { systemPrompt: string; messages: { content: string }[] },
        options: { maxTokens: number },
      ) => {
        checks.push(input.messages[0].content);
        assert.ok(input.systemPrompt.startsWith('你是 Friend 的交付检查员。'));
        assert.ok(options.maxTokens <= 1024);
        return queue.shift();
      },
    },
  };
  const guard = new DeliveryReview(
    () => session as unknown as AgentSession,
    () => true,
    (text) => text,
  );
  const handlers: Record<string, (...args: never[]) => unknown> = {};
  guard.extension({
    on: (name: string, handler: (...args: never[]) => unknown) => {
      handlers[name] = handler;
    },
    appendUsage: (entry: unknown) => usage.push(entry),
  } as unknown as Parameters<typeof guard.extension>[0]);

  guard.begin('u1');
  const first = (await (
    handlers.agent_before_settle as unknown as (event: object, ctx: object) => Promise<unknown>
  )({ outcome: 'completed' }, {})) as {
    continue: boolean;
    entries: { content: string }[];
  };
  assert.equal(first.continue, true);
  assert.equal(first.entries.length, 1);
  const content = first.entries[0].content;
  assert.ok(content.startsWith('交付检查发现'));
  const repair = JSON.parse(content.slice(content.lastIndexOf('\n') + 1));
  assert.equal(repair.request, ask);
  assert.equal(repair.missing.length, 1);
  assert.deepEqual(repair.missing[0], { requirement: '合计', missing: '合计数量' });
  const firstPayload = JSON.parse(checks[0]);
  assert.equal(firstPayload.answer, firstAnswer);
  assert.equal(firstPayload.originalRequirements, undefined);
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0], {
    kind: 'delivery-review',
    model: 'model',
    provider: 'test',
    usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 },
  });

  // During the repair turn no tool may run.
  const ctx = {
    aborted: false,
    abort() {
      this.aborted = true;
    },
  };
  const blocked = (
    handlers.tool_call as unknown as (event: object, context: typeof ctx) => { block?: boolean }
  )({}, ctx);
  assert.equal(blocked.block, true);
  assert.equal(ctx.aborted, true);

  branch = [...branch, assistant('a2', finalAnswer)];
  const second = await (
    handlers.agent_before_settle as unknown as (event: object, ctx: object) => Promise<unknown>
  )({ outcome: 'completed' }, {});
  assert.equal(second, undefined);
  assert.equal(guard.failure, undefined);
  assert.equal(checks.length, 2);
  const secondPayload = JSON.parse(checks[1]);
  assert.deepEqual(
    secondPayload.originalRequirements.map((item: { requestQuote: string }) => item.requestQuote),
    ['月份编号', '合计'],
  );
  assert.equal(usage.length, 2);

  // A repair that still misses a requirement becomes a failure, not success.
  guard.begin('u1');
  branch = [
    user('u1', ask),
    tool('t1', 'read', 'april'),
    tool('t2', 'read', 'may'),
    assistant('a1', firstAnswer),
  ];
  queue = [missingResponse, missingResponse];
  await (handlers.agent_before_settle as unknown as (event: object, ctx: object) => Promise<unknown>)(
    { outcome: 'completed' },
    {},
  );
  branch = [...branch, assistant('a2', finalAnswer)];
  await (handlers.agent_before_settle as unknown as (event: object, ctx: object) => Promise<unknown>)(
    { outcome: 'completed' },
    {},
  );
  assert.equal(guard.failure, '已尝试补充汇总，但仍缺少交付结果。已有工具回执保留，可继续追问。');
});

test('redacted review text grounds quotes consistently without leaking secrets', async () => {
  const branch: SessionEntry[] = [
    user('u', '分析 SECRET 文件并给结论'),
    tool('t1', 'read', 'secret data'),
    tool('t2', 'read', 'more data'),
    assistant('a', '还没结论'),
  ];
  let payloadText = '';
  const session = {
    model: { id: 'model', provider: 'test', maxTokens: 1024 },
    sessionManager: { getBranch: () => branch },
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    modelRuntime: {
      completeSimple: async (_model: unknown, input: { messages: { content: string }[] }) => {
        payloadText = input.messages[0].content;
        return {
          stopReason: 'stop',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'missing',
                requirements: [
                  {
                    requestQuote: '[已隐藏]',
                    status: 'missing',
                    answerQuote: '还没结论',
                    missing: '结论',
                  },
                ],
              }),
            },
          ],
        };
      },
    },
  };
  const guard = new DeliveryReview(
    () => session as unknown as AgentSession,
    () => true,
    (text) => text.replaceAll('SECRET', '[已隐藏]'),
  );
  let run!: (event: object, ctx: object) => Promise<unknown>;
  guard.extension({
    on: (name: string, handler: typeof run) => {
      if (name === 'agent_before_settle') run = handler;
    },
  } as unknown as Parameters<typeof guard.extension>[0]);
  guard.begin('u');
  const result = (await run({ outcome: 'completed' }, {})) as {
    continue: boolean;
    entries: { content: string }[];
  };
  assert.equal(result.continue, true);
  assert.ok(payloadText.includes('[已隐藏]'));
  assert.ok(!payloadText.includes('SECRET'));
  const repairText = result.entries[0].content;
  assert.ok(repairText.includes('[已隐藏]'));
  assert.ok(!repairText.includes('SECRET'));
});

test('simple read and steering skip the review call entirely', async () => {
  let steering: string[] = [];
  let calls = 0;
  let branch: SessionEntry[] = [user('u', '读一下 a.txt'), tool('t1', 'read', 'a=1'), assistant('a', 'a=1')];
  const session = {
    model: { id: 'model', provider: 'test', maxTokens: 1024 },
    sessionManager: { getBranch: () => branch },
    getSteeringMessages: () => steering,
    getFollowUpMessages: () => [],
    modelRuntime: {
      completeSimple: async () => {
        calls++;
        throw Error('review should not be called');
      },
    },
  };
  const guard = new DeliveryReview(
    () => session as unknown as AgentSession,
    () => true,
    (text) => text,
  );
  let run!: (event: object, ctx: object) => Promise<unknown>;
  guard.extension({
    on: (name: string, handler: typeof run) => {
      if (name === 'agent_before_settle') run = handler;
    },
  } as unknown as Parameters<typeof guard.extension>[0]);
  guard.begin('u');
  assert.equal(await run({ outcome: 'completed' }, {}), undefined);
  assert.equal(calls, 0);

  // Two real results would normally be checked, but a pending steering message wins.
  branch = [
    user('u', '读两份文件'),
    tool('t1', 'read', 'a=1'),
    tool('t2', 'read', 'b=2'),
    assistant('a', 'a=1，b=2'),
  ];
  assert.equal(deliveryEvidence(branch, 'u')?.steps, 2);
  steering = ['插话'];
  assert.equal(await run({ outcome: 'completed' }, {}), undefined);
  assert.equal(calls, 0);
});

test('literal evidence has to come from a result and survive the correction', () => {
  const source = {
    request: '按原文给出两个物料号。',
    answer: '数量一致。',
    results: ['原料 NEW-91', '辅料 TEST-08'],
  };
  const output = (values: string[]) =>
    JSON.stringify({
      status: 'complete',
      requirements: [
        { status: 'delivered', requestQuote: '两个物料号', answerQuote: '数量一致', requiredValues: values },
      ],
    });
  const raw = output(['NEW-91', 'TEST-08']);
  const first = deliveryCheck(raw, source);
  assert.equal(first.status, 'missing');
  assert.equal(deliveryCheck(output(['FORGED']), source).status, 'unknown');
  assert.equal(
    deliveryCheck(output([]), { ...source, answer: '数量一致。NEW-91', constraints: first.requirements })
      .status,
    'missing',
  );
  assert.equal(
    deliveryCheck(raw, { ...source, answer: '数量一致。NEW-91 与 TEST-08', constraints: first.requirements })
      .status,
    'complete',
  );
});

test('recheck binds results to original requirement ids and cannot erase receipt values', () => {
  const constraints: DeliveryRequirement[] = [
    {
      requestQuote: '月份编号',
      answerQuote: '下面',
      status: 'missing',
      requiredValues: ['MAPLE-847', 'PINE-364'],
    },
    { requestQuote: '合计', answerQuote: '下面', status: 'missing' },
  ];
  const sources = { request, answer: full, results: ['四月 MAPLE-847', '五月 PINE-364'], constraints };
  const a = { requirementId: 1, status: 'delivered', answerQuote: '四月 MAPLE-847', requiredValues: [] };
  const b = { requirementId: 2, status: 'delivered', answerQuote: '合计 7 项' };
  const raw = (...requirements: unknown[]) => JSON.stringify({ status: 'complete', requirements });
  const verdict = deliveryCheck(raw(b, a), sources);
  assert.equal(verdict.status, 'complete');
  assert.equal(verdict.requirements[1].requestQuote, '月份编号');
  assert.equal(
    deliveryCheck(raw(a, b), { ...sources, answer: '四月 MAPLE-847 合计 7 项' }).status,
    'missing',
  );
  for (const invalid of [
    raw(a),
    raw(a, a),
    raw(a, { ...b, requirementId: 4 }),
    raw(a, { ...b, requestQuote: '月份编号' }),
    raw(a, { ...b, answerQuote: '待核实' }),
  ])
    assert.equal(deliveryCheck(invalid, sources).status, 'unknown');
  assert.equal(deliveryCheck(raw(a, b), { ...sources, constraints: undefined }).status, 'unknown');
});
