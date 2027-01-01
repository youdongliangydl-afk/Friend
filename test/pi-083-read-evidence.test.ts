import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { compactReadEvidence } from '../src/pi/read-evidence';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const CONTENT_A = 'alpha '.repeat(200);
const CONTENT_B = 'beta '.repeat(200);

type Receipt = {
  path: string;
  sha256: string;
  size: number;
  offset: number;
  content: string;
};

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    path: 'src/a.ts',
    sha256: SHA_A,
    size: 1200,
    offset: 0,
    content: CONTENT_A,
    ...overrides,
  };
}

type ReadOptions = {
  details?: unknown;
  isError?: boolean;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
};

function readMessage(id: string, rec: Receipt = receipt(), options: ReadOptions = {}): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: options.toolCallId ?? id,
    toolName: options.toolName ?? 'read',
    content: options.content ?? [{ type: 'text', text: JSON.stringify(rec) }],
    details: options.details ?? { status: 'ok', file: rec.path, hash: rec.sha256, ...rec },
    isError: options.isError ?? false,
    timestamp: 1,
  } as unknown as AgentMessage;
}

function assistantMessage(): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: '继续读取' }],
    timestamp: 1,
  } as unknown as AgentMessage;
}

function userMessage(text = '下一轮'): AgentMessage {
  return { role: 'user', content: text, timestamp: 1 } as unknown as AgentMessage;
}

function toolResultText(message: AgentMessage): string {
  const content = (message as unknown as { content: unknown }).content;
  if (typeof content === 'string') return content;
  const parts = content as { type?: string; text?: string }[];
  return parts.map((part) => part.text ?? '').join('');
}

function parseText(message: AgentMessage): Record<string, unknown> {
  return JSON.parse(toolResultText(message)) as Record<string, unknown>;
}

describe('compactReadEvidence', () => {
  it('压缩同一用户轮次内重复且完全一致的完整 read 回执', () => {
    const first = readMessage('call-1');
    const second = readMessage('call-2');
    const input = [assistantMessage(), first, assistantMessage(), second];
    const originalSecondText = toolResultText(second);

    const output = compactReadEvidence(input);

    assert.notEqual(output, input);
    assert.deepEqual(input, [assistantMessage(), first, assistantMessage(), second]);
    assert.equal(output[1], first);
    assert.notEqual(output[3], second);
    assert.notEqual(toolResultText(output[3]), originalSecondText);
    assert.equal(toolResultText(input[3]), originalSecondText);
    assert.deepEqual(parseText(output[3]), {
      path: 'src/a.ts',
      toolCallId: 'call-1',
      unchanged: true,
      note: '与本轮前一次读取相同，请复用已有内容，无需重新读取。',
    });
    assert.ok(!toolResultText(output[3]).includes(CONTENT_A));
    assert.deepEqual(Object.keys(parseText(output[3])), ['path', 'toolCallId', 'unchanged', 'note']);
  });

  it('多次重复都引用首次完整回执，且保留 details 不变', () => {
    const first = readMessage('call-1');
    const input = [first, readMessage('call-2'), readMessage('call-3')];

    const output = compactReadEvidence(input);

    assert.equal(output[0], first);
    assert.equal(parseText(output[1]).toolCallId, 'call-1');
    assert.equal(parseText(output[2]).toolCallId, 'call-1');
    assert.equal(
      (output[2] as unknown as { details: unknown }).details,
      (input[2] as unknown as { details: unknown }).details,
    );
    assert.ok(toolResultText(input[2]).includes(CONTENT_A));
  });

  it('没有可替换内容时返回原数组且不修改对象', () => {
    const input = [readMessage('call-1')];
    const output = compactReadEvidence(input);
    assert.equal(output, input);
    assert.equal(output[0], input[0]);
  });

  it('仅在节省字符数时才替换', () => {
    const tiny = receipt({ path: 'a', size: 0, content: '' });
    // A long first toolCallId makes the compact reference longer than the tiny original JSON.
    const first = readMessage('call-' + 'x'.repeat(200), tiny);
    const second = readMessage('c2', tiny);
    const output = compactReadEvidence([first, second]);
    assert.equal(output[1], second);
    assert.deepEqual(output, [first, second]);
  });

  it('A -> B -> A 不复用旧的 A，新的 A 成为新的首次完整回执', () => {
    const a1 = readMessage('a1', receipt());
    const b = readMessage('b', receipt({ path: 'src/b.ts', sha256: SHA_B, content: CONTENT_B }));
    const a2 = readMessage('a2', receipt());
    const a3 = readMessage('a3', receipt());

    const output = compactReadEvidence([a1, b, a2, a3]);

    assert.equal(output[0], a1);
    assert.equal(output[1], b);
    assert.equal(output[2], a2);
    assert.ok(toolResultText(output[2]).includes(CONTENT_A));
    assert.equal(parseText(output[3]).toolCallId, 'a2');
  });

  it('不同路径、哈希、大小或内容都不复用并打断旧回执', () => {
    const variants: Receipt[] = [
      receipt({ path: 'src/other.ts' }),
      receipt({ sha256: SHA_B }),
      receipt({ size: 1201 }),
      receipt({ content: CONTENT_B }),
    ];
    for (const variant of variants) {
      const a1 = readMessage('a1', receipt());
      const middle = readMessage('middle', variant);
      const a2 = readMessage('a2', receipt());
      const output = compactReadEvidence([a1, middle, a2]);
      assert.equal(output[0], a1);
      assert.equal(output[1], middle);
      assert.equal(output[2], a2);
      assert.equal(toolResultText(output[2]), JSON.stringify(receipt()));
    }
  });

  it('用户消息和系统汇总打断复用', () => {
    const summary = {
      role: 'custom',
      customType: 'forest_child_report',
      content: '系统汇总',
      timestamp: 1,
    } as unknown as AgentMessage;
    for (const breaker of [userMessage(), summary]) {
      const first = readMessage('a1');
      const second = readMessage('a2');
      const output = compactReadEvidence([first, breaker, second]);
      assert.equal(output[1], breaker);
      assert.equal(output[2], second);
      assert.equal(toolResultText(output[2]), JSON.stringify(receipt()));
    }
  });

  it('非读取工具结果（写入等）打断复用，即使正文碰巧相同', () => {
    const write = readMessage('w1', receipt(), {
      toolName: 'write',
      details: { status: 'ok' },
    });
    const first = readMessage('a1');
    const second = readMessage('a2');
    const output = compactReadEvidence([first, write, second]);
    assert.equal(output[1], write);
    assert.equal(output[2], second);
    assert.equal(toolResultText(output[2]), JSON.stringify(receipt()));
  });

  it('失败、未完成或 details 未核实的 read 打断复用', () => {
    const failures: AgentMessage[] = [
      readMessage('a1', receipt(), { isError: true }),
      readMessage('a1', receipt(), { details: { ...receipt(), status: 'error' } }),
      readMessage('a1', receipt(), { details: { ...receipt() } }),
      readMessage('a1', receipt(), { details: { ...receipt(), status: 'ok', sha256: SHA_C } }),
      readMessage('a1', receipt(), { details: { ...receipt(), status: 'ok', content: CONTENT_B } }),
      readMessage('a1', receipt(), { toolCallId: '' }),
    ];
    for (const failure of failures) {
      const first = readMessage('a0');
      const after = readMessage('a2');
      const output = compactReadEvidence([first, failure, after]);
      assert.equal(output[1], failure);
      assert.equal(output[2], after);
      assert.equal(toolResultText(output[2]), JSON.stringify(receipt()));
    }
  });

  it('截断、分页、额外字段、图片或多文本回执不压缩并打断复用', () => {
    const rec = receipt();
    const text = JSON.stringify(rec);
    const variants: AgentMessage[] = [
      readMessage('a1', rec, { details: { status: 'ok', truncated: true } }),
      readMessage('a1', rec, { details: { status: 'ok', nextOffset: 10 } }),
      readMessage('a1', rec, {
        content: [{ type: 'text', text: JSON.stringify({ ...rec, truncated: true, nextOffset: 10 }) }],
        details: { status: 'ok' },
      }),
      readMessage('a1', rec, {
        content: [{ type: 'text', text: JSON.stringify({ ...rec, extra: 1 }) }],
        details: { status: 'ok' },
      }),
      readMessage('a1', rec, {
        content: [{ type: 'text', text }],
        details: { status: 'ok', offset: 10 },
      }),
      readMessage('a1', rec, {
        content: [
          { type: 'text', text },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        details: { status: 'ok' },
      }),
      readMessage('a1', rec, {
        content: [
          { type: 'text', text },
          { type: 'text', text: 'duplicate' },
        ],
        details: { status: 'ok' },
      }),
      readMessage('a1', rec, {
        content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
        details: { status: 'ok' },
      }),
    ];
    for (const variant of variants) {
      const first = readMessage('a0');
      const after = readMessage('a2');
      const output = compactReadEvidence([first, variant, after]);
      assert.equal(output[0], first);
      assert.equal(output[1], variant);
      assert.equal(output[2], after);
      assert.equal(toolResultText(output[2]), text);
    }
  });

  it('offset 非 0 的分页 read 不压缩并打断复用', () => {
    const paged = receipt({ offset: 400, content: 'tail' });
    const first = readMessage('p1', paged);
    const second = readMessage('p2', paged);
    const output = compactReadEvidence([first, second]);
    assert.equal(output[1], second);
    assert.equal(toolResultText(output[1]), JSON.stringify(paged));
  });
});

it('授权路径内仅标记已核实长度和版本的完整文本，原始回执不变', async () => {
  const { createHash } = await import('node:crypto');
  const content = '{"项目":"甲","数量":2}';
  const r = receipt({
    content,
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  });
  const original = [readMessage('entry', r)];
  const parsed = (items: AgentMessage[]) =>
    JSON.parse((items[0] as { content: { text: string }[] }).content[0].text);
  assert.equal(parsed(compactReadEvidence(original, [r.path])).complete, true);
  assert.deepEqual(parsed(original), r);
  assert.equal(compactReadEvidence(original), original);
  assert.equal(compactReadEvidence(original, ['other.txt']), original);
  for (const altered of [{ size: 1 }, { sha256: SHA_B }, { offset: 1 }]) {
    const sample = [readMessage('entry', { ...r, ...altered })];
    assert.equal(compactReadEvidence(sample, [r.path]), sample);
  }
});

it('isolated reads need no JSON decoding but scoped reads still get completeness checks', () => {
  const base = readMessage('a');
  const separated = [base, assistantMessage(), userMessage(), readMessage('b')];
  assert.equal(compactReadEvidence(separated), separated);
  assert.equal(compactReadEvidence(separated, []), separated);
  const input = [readMessage('scoped', receipt({ sha256: createHash('sha256').update(CONTENT_A).digest('hex') }))];
  assert.equal(parseText(compactReadEvidence(input, ['src/a.ts'])[0]).complete, true);
});

it('file hints only rule out different paths, with missing metadata falling back to full comparison', () => {
  const a = readMessage('a');
  const b = readMessage('b', receipt({ path: 'b.txt' }));
  const unknown = readMessage('c', receipt(), { details: { status: 'ok' } });
  const cases = [[a, unknown], [unknown, a], [b, a, assistantMessage(), unknown]];
  for (const rows of cases) {
    const projected = compactReadEvidence(rows);
    assert.equal(parseText(projected.at(-1)!).unchanged, true);
  }
  const rows = [a, assistantMessage(), b, a];
  assert.equal(compactReadEvidence(rows), rows);
  const bad = readMessage('d', receipt(), { details: { status: 'ok', file: 'not-the-same' } });
  const mismatched = [a, bad, a];
  assert.equal(compactReadEvidence(mismatched), mismatched);
});
