import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { readCoverage } from '../src/pi/read-evidence';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';
import type { Message } from '../src/pi/shared';

process.env.FRIEND_PDF_TEXT_WORKER = fileURLToPath(new URL('../dist-pi/pdf-text.mjs', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const documents = [
  ['office-sample.docx', 'Friend 办公文档'],
  ['office-sample.xlsx', '设计'],
  ['office-sample.pptx', '第一页正文'],
  ['pdf-two-page.pdf', '中文内容测试'],
];
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function fixture(t: TestContext) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'friend-doc-read-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const [name] of documents) copyFileSync(join(fixtures, name), join(workspace, name));
  const reader = (readFiles?: string[]) => {
    const tools = createPiTools({
      workspace,
      readFiles,
      readOnly: true,
      standardBatch: true,
      allowedTools: ['read', 'read_batch'],
      authorize: async () => assert.fail('document reads must not request an approval'),
    });
    if (readFiles)
      assert.deepEqual(
        tools.map((t) => t.name),
        ['read'],
      );
    return async (path: string, args = {}, name = 'read') => {
      const tool = tools.find((t) => t.name === name)!;
      const result = await tool.execute(
        'readDoc',
        name === 'read' ? { path, ...args } : args,
        undefined,
        undefined,
        undefined as never,
      );
      const first = result.content[0];
      assert.equal(first.type, 'text');
      return { text: first.text, failed: result.isError, details: result.details as PiToolReceipt };
    };
  };
  return { workspace, reader };
}

for (const [path, needle] of documents) {
  test(`read and scoped read extract ${path} with the original version and a distinct text digest`, async (t) => {
    const { workspace, reader } = fixture(t);
    const bytes = readFileSync(join(workspace, path));
    const shown = await reader()(path);
    assert.equal(shown.failed, false, shown.text);
    const receipt = JSON.parse(shown.text);
    assert.ok(receipt.content.includes(needle));
    assert.equal(receipt.size, bytes.length);
    assert.equal(receipt.sha256, sha(bytes));
    assert.equal(shown.details.hash, receipt.sha256);
    assert.equal(shown.details.file, path);
    assert.equal(receipt.documentText.kind, path.split('.').pop());
    assert.equal(receipt.documentText.sha256, sha(receipt.content));
    assert.notEqual(receipt.sha256, receipt.documentText.sha256);
    assert.equal(receipt.nextOffset, undefined);
    if (path.endsWith('.pdf')) {
      assert.match(receipt.content, /第 1 页[\s\S]*第 2 页[\s\S]*总结与结论/u);
    }
    const scoped = reader([path]);
    assert.equal((await scoped(path)).text, shown.text);
    assert.equal((await scoped(documents.find((d) => d[0] !== path)![0])).failed, true);
    assert.deepEqual(readFileSync(join(workspace, path)), bytes);
  });
}

test('read paginates extracted text while checking the original bytes before each page', async (t) => {
  const { workspace, reader } = fixture(t);
  const path = 'office-sample.xlsx';
  const read = reader([path]);
  const full = JSON.parse((await read(path)).text);
  const first = JSON.parse((await read(path, { maxChars: 4 })).text);
  assert.equal(first.nextOffset, 4);
  assert.equal(first.truncated, true);
  const tail = JSON.parse((await read(path, { offset: first.nextOffset, expectedHash: first.sha256 })).text);
  assert.equal(first.content + tail.content, full.content);
  assert.deepEqual(tail.documentText, first.documentText);
  assert.equal(
    JSON.parse((await read(path, { startLine: 2, endLine: 2 })).text).content,
    full.content.split('\n')[1] + '\n',
  );
  copyFileSync(join(fixtures, 'office-shared-strings.xlsx'), join(workspace, path));
  const stale = await read(path, { offset: first.nextOffset, expectedHash: first.sha256 });
  assert.equal(stale.failed, true);
  assert.equal(stale.details.status, 'conflict');
  assert.match(stale.text, /文件已变化/u);
});

test('document read refuses escape, oversized and malformed inputs; read_batch directs to individual extraction', async (t) => {
  const { workspace, reader } = fixture(t);
  const read = reader();
  symlinkSync(join(fixtures, documents[0][0]), join(workspace, 'link.docx'));
  linkSync(join(workspace, documents[1][0]), join(workspace, 'hard.xlsx'));
  for (const path of ['link.docx', 'hard.xlsx', '../other.docx', join(fixtures, documents[3][0])]) {
    assert.equal((await read(path)).failed, true);
  }
  for (const [path] of documents) {
    writeFileSync(join(workspace, path), 'damaged');
    const response = await read(path);
    assert.equal(response.failed, true);
    assert.doesNotMatch(response.text, /damaged/);
  }
  truncateSync(join(workspace, 'office-sample.docx'), 2 * 1024 * 1024 + 1);
  assert.match((await read('office-sample.docx')).text, /超过 2 MiB/u);
  writeFileSync(join(workspace, 'ok.txt'), 'ok');
  const batch = JSON.parse((await read('', { paths: ['ok.txt', 'office-sample.docx'] }, 'read_batch')).text);
  assert.equal(batch.succeeded, 1);
  assert.match(batch.items[1].error, /read.*文档/u);
});

test('scoped receipts distinguish extracted text from full bytes and reject partial, edited or stale evidence', async (t) => {
  const { reader } = fixture(t);
  const path = documents[0][0];
  const read = reader([path]);
  const text = (await read(path)).text;
  const part = (await read(path, { maxChars: 2 })).text;
  const line = (await read(path, { endLine: 1 })).text;
  const receipt = JSON.parse(text);
  const evidence = (overrides: Partial<Message>) =>
    readCoverage(
      [
        { id: 'user', role: 'user', text: 'read', at: 1 },
        {
          id: 'step',
          role: 'tool',
          tool: 'read',
          text,
          file: path,
          hash: receipt.sha256,
          at: 2,
          outcome: 'ok',
          ...overrides,
        },
        { id: 'answer', role: 'assistant', text: 'checked', at: 3, entryId: 'frozen' },
      ],
      'frozen',
      [path],
    );
  assert.deepEqual(evidence({}), { complete: [], extracted: [path], unconfirmed: [] });
  for (const invalid of [
    { text: part },
    { text: line },
    { priorWorkspace: true },
    { hash: 'a'.repeat(64) },
    { text: JSON.stringify({ ...receipt, documentText: { ...receipt.documentText, kind: 'xlsx' } }) },
    { text: JSON.stringify({ ...receipt, nextOffset: 8 }) },
    { text: JSON.stringify({ ...receipt, content: 'altered' }) },
    { error: true },
    { truncated: true },
  ]) {
    assert.deepEqual(evidence(invalid), { complete: [], unconfirmed: [path] });
  }
});

test('a PDF with no text layer cannot pass read on page labels alone', async (t) => {
  const { workspace, reader } = fixture(t);
  const path = 'pdf-two-page.pdf';
  // Keep the valid cross-reference offsets and page count, but detach both page content streams.
  const bytes = readFileSync(join(workspace, path), 'latin1').replaceAll('/Contents', '/NoStream');
  writeFileSync(join(workspace, path), bytes, 'latin1');
  const empty = await reader([path])(path);
  assert.equal(empty.failed, true);
  assert.match(empty.text, /没有可提取的文字层.*OCR/u);
});

test('highly compressed Office text cannot bypass the read budget', async (t) => {
  const { workspace, reader } = fixture(t);
  const path = 'large.docx';
  const xml =
    '<w:document><w:body><w:p><w:r><w:t>' + '数'.repeat(700_000) + '</w:t></w:r></w:p></w:body></w:document>';
  const bytes = zipSync({ 'word/document.xml': strToU8(xml) });
  assert.ok(bytes.length < 2 * 1024 * 1024);
  writeFileSync(join(workspace, path), bytes);
  const limit = await reader()(path);
  assert.equal(limit.failed, true);
  assert.match(limit.text, /文档正文超过 2 MiB/u);
});
