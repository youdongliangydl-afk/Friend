import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPiTools } from '../src/pi/tools';

function item(path: string, content: string) {
  return {
    path,
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
    size: Buffer.byteLength(content),
    ok: true,
  };
}

test('read_batch applies the exact JSON limit as the success and failure count widths change', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'friend-batch-limit-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const successes = Array.from({ length: 9 }, (_, i) =>
    item(`read-${i}.txt`, i === 0 ? '\n'.repeat(15_000) : i === 1 ? '\u0001'.repeat(6_500) : '中文'),
  );
  for (const { path, content } of successes) writeFileSync(join(workspace, path), content);
  const failures = Array.from({ length: 9 }, (_, i) => ({
    path: `read-${i}.docx`,
    ok: false,
    error: '请单独用 read 提取这份文档的正文。',
  }));
  const finalPath = 'boundary.txt';
  const items = [...successes, ...failures];
  const withFinal = (content: string) => JSON.stringify({
    items: [...items, item(finalPath, content)], succeeded: 10, failed: 9,
  });
  const placeholder = 'a'.repeat(20_000);
  const exact = placeholder + 'a'.repeat(100_000 - withFinal(placeholder).length);
  const tool = createPiTools({ workspace, standardBatch: true }).find(({ name }) => name === 'read_batch');
  assert.ok(tool);
  const paths = [...items.map(({ path }) => path), finalPath];
  // The local callback consumes only its input and signal, not a live extension context.
  const callback = tool.execute;
  const execute = callback as (id: string, input: { paths: string[] }, signal: AbortSignal) => ReturnType<typeof callback>;

  writeFileSync(join(workspace, finalPath), exact);
  const fits = await execute('exact-limit', { paths }, new AbortController().signal);
  const fitText = fits.content.find(item => item.type === 'text')?.text;
  assert.equal(fitText?.length, 100_000);
  assert.equal(fitText, withFinal(exact));

  writeFileSync(join(workspace, finalPath), exact + 'a');
  const overflows = await execute('over-limit', { paths }, new AbortController().signal);
  assert.equal(overflows.content.find(item => item.type === 'text')?.text, JSON.stringify({
    items: [...items, {
      path: finalPath, ok: false, error: '批量返回 JSON 超过 100000 字符上限，请单独使用 read 读取此文件。',
    }],
    succeeded: 9,
    failed: 10,
  }));
});
