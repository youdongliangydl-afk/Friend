import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { createPiTools } from '../src/pi/tools';

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

interface VerificationResult {
  path: string;
  readable: boolean;
  size: number | null;
  sha256: string | null;
  format: string;
  verified: boolean;
  checks: { name: string; status: string; rows?: number; columns?: number; detail?: string }[];
  failures: string[];
  unverified: string[];
}

type ToolResult = {
  content: { type: string; text?: string }[];
  details: Record<string, unknown>;
  isError: boolean;
};

type CallableTool = {
  execute: (id: string, input: unknown, signal: AbortSignal) => Promise<ToolResult>;
};

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'friend-deliverable-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function toolInDefaultSet(root: string): CallableTool {
  const tools = createPiTools({ workspace: root });
  const tool = tools.find((item) => item.name === 'verify_deliverable');
  assert.ok(tool, 'verify_deliverable must be registered in the default tool set');
  return tool as unknown as CallableTool;
}

async function call(root: string, input: unknown) {
  const result = await toolInDefaultSet(root).execute('call_verify', input, new AbortController().signal);
  const text = result.content.find((item) => item.type === 'text')?.text ?? '';
  let message: VerificationResult | undefined;
  try {
    message = JSON.parse(text) as VerificationResult;
  } catch {
    message = undefined;
  }
  return { result, text, message };
}

function zip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content);
  return zipSync(entries);
}

function xlsx(text: string): Uint8Array {
  return zip({
    'xl/workbook.xml': `<workbook xmlns:r="${OFFICE_REL}"><sheets><sheet name="概览" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':
      `<Relationships xmlns="${REL_NS}">` +
      `<Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`,
  });
}

test('verify_deliverable verifies a real text file and accepts expected size, sha and required text', async (t) => {
  const root = workspace(t);
  const content = '交付说明\n世界你好\n';
  writeFileSync(join(root, 'report.txt'), content);
  const sha256 = createHash('sha256').update(content).digest('hex');

  const first = await call(root, {
    path: 'report.txt',
    expectedSize: Buffer.byteLength(content),
    expectedSha256: sha256,
    requiredText: ['交付说明', '世界'],
  });
  assert.equal(first.result.isError, false);
  assert.equal(first.result.details.status, 'ok');
  assert.equal(first.result.details.verified, true);
  const firstMessage = first.message;
  assert.ok(firstMessage);
  assert.equal(firstMessage.verified, true);
  assert.equal(firstMessage.path, 'report.txt');
  assert.equal(firstMessage.readable, true);
  assert.equal(firstMessage.size, Buffer.byteLength(content));
  assert.equal(firstMessage.sha256, sha256);
  assert.equal(firstMessage.format, 'text');
  assert.deepEqual(firstMessage.failures, []);
  assert.deepEqual(firstMessage.unverified, []);

  // A single requiredText string should also be checked.
  const alias = await call(root, {
    path: 'report.txt',
    expectedSize: Buffer.byteLength(content),
    expectedSha256: sha256,
    requiredText: '世界你好',
  });
  assert.equal(alias.message?.verified, true);
});

test('verify_deliverable reports mismatches without false success', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'data.json'), '{"status":"draft"}');

  const { result, message } = await call(root, {
    path: 'data.json',
    expectedSize: 1,
    expectedSha256: '0'.repeat(64),
    requiredText: '已发布',
  });
  assert.equal(result.isError, true);
  assert.equal(message?.verified, false);
  assert.ok(message?.failures.some((line) => line.startsWith('size:')));
  assert.ok(message?.failures.some((line) => line.startsWith('sha256:')));
  assert.ok(message?.failures.some((line) => line.startsWith('requiredText:')));
  assert.ok(message?.checks.some((check) => check.name === 'size' && check.status === 'failed'));
  assert.ok(message?.checks.some((check) => check.name === 'sha256' && check.status === 'failed'));
  assert.ok(message?.checks.some((check) => check.name === 'requiredText' && check.status === 'failed'));
});

test('verify_deliverable validates JSON, CSV and UTF-8 text content', async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'good.json'), '{"name":"交付"}');
  const json = await call(root, { path: 'good.json', requiredText: '"name"' });
  assert.equal(json.message?.format, 'json');
  assert.equal(json.message?.verified, true);

  writeFileSync(join(root, 'broken.json'), '{"name":');
  const badJson = await call(root, { path: 'broken.json', requiredText: '交付' });
  assert.equal(badJson.message?.verified, false);
  assert.ok(badJson.message?.failures.some((line) => line.startsWith('content:')));
  assert.ok(badJson.message?.unverified.includes('requiredText'));

  writeFileSync(join(root, 'table.csv'), 'name,note\n"甲,乙","第一行\n第二行"\n丙,丁\n');
  const csv = await call(root, { path: 'table.csv', requiredText: ['第一行', '丙'] });
  assert.equal(csv.message?.format, 'csv');
  assert.equal(csv.message?.verified, true);
  const csvCheck = csv.message?.checks.find((check) => check.name === 'content');
  assert.equal(csvCheck?.rows, 3);
  assert.equal(csvCheck?.columns, 2);

  writeFileSync(join(root, 'broken.csv'), 'a,b\n"未闭合,c\n');
  const badCsv = await call(root, { path: 'broken.csv' });
  assert.equal(badCsv.message?.verified, false);
  assert.ok(badCsv.message?.failures.some((line) => line.startsWith('content:')));

  writeFileSync(join(root, 'binary.txt'), new Uint8Array([0xff, 0xfe, 0x00]));
  const badText = await call(root, { path: 'binary.txt' });
  assert.equal(badText.message?.verified, false);
  assert.ok(badText.message?.failures.some((line) => line.startsWith('content:')));
});

test('Excel evidence preview is bounded, opt-in, linked to the same bytes and skips hidden worksheets',async(t)=>{
  const root=workspace(t);
  const sheet=(name:string)=>`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${name}</t></is></c><c r="B1"><v>12</v></c></row></sheetData></worksheet>`;
  const book=zip({
    'xl/workbook.xml':`<workbook xmlns:r="${OFFICE_REL}"><sheets><sheet name="private" sheetId="1" r:id="rId1" state="veryHidden"/><sheet name="orders" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${REL_NS}">`+
      [1,2].map(i=>`<Relationship Id="rId${i}" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`).join('')+'</Relationships>',
    'xl/worksheets/sheet1.xml':sheet('private-cell'),
    'xl/worksheets/sheet2.xml':sheet('current-product'),
  });
  writeFileSync(join(root,'report.xlsx'),book);
  const original=await call(root,{path:'report.xlsx'});
  const visible=await call(root,{path:'report.xlsx',xlsxPreview:true});
  const excerpt=visible.message?.checks.find(c=>c.name==='content')?.detail??'';
  assert.equal(visible.message?.sha256,createHash('sha256').update(book).digest('hex'));
  assert.equal(original.message?.sha256,visible.message?.sha256);
  assert.match(excerpt,/current-product\t12/);
  assert.doesNotMatch(excerpt,/private-cell/);
  assert.doesNotMatch(JSON.stringify(original.message),/current-product/);
  writeFileSync(join(root,'big.xlsx'),xlsx('long'.repeat(600)+'tail-end'));
  const long=await call(root,{path:'big.xlsx',xlsxPreview:true});
  assert.match(JSON.stringify(long.message),/已截断/);
  assert.doesNotMatch(JSON.stringify(long.message),/tail-end/);
  assert.equal((await call(root,{path:'wrong.txt',xlsxPreview:true})).result.isError,true);
});

test('verify_deliverable uses existing Office text extraction for xlsx, docx and pptx', async (t) => {
  const root = workspace(t);

  writeFileSync(join(root, 'book.xlsx'), xlsx('季度交付'));
  const excel = await call(root, { path: 'book.xlsx', requiredText: '季度交付' });
  assert.equal(excel.message?.format, 'xlsx');
  assert.equal(excel.message?.verified, true);

  writeFileSync(
    join(root, 'doc.docx'),
    zip({
      'word/document.xml':
        '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>验收报告</w:t></w:r></w:p></w:body></w:document>',
    }),
  );
  const word = await call(root, { path: 'doc.docx', requiredText: '验收报告' });
  assert.equal(word.message?.format, 'docx');
  assert.equal(word.message?.verified, true);

  writeFileSync(
    join(root, 'deck.pptx'),
    zip({
      'ppt/presentation.xml':
        '<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst>' +
        '<p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels':
        `<Relationships xmlns="${REL_NS}">` +
        `<Relationship Id="rId1" Type="${OFFICE_REL}/slide" Target="slides/slide1.xml"/></Relationships>`,
      'ppt/slides/slide1.xml':
        '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>' +
        '<p:sp><p:txBody><a:p><a:r><a:t>幻灯片交付</a:t></a:r></a:p></p:txBody></p:sp>' +
        '</p:spTree></p:cSld></p:sld>',
    }),
  );
  const slide = await call(root, { path: 'deck.pptx', requiredText: '幻灯片交付' });
  assert.equal(slide.message?.format, 'pptx');
  assert.equal(slide.message?.verified, true);

  writeFileSync(join(root, 'corrupt.docx'), new Uint8Array([0x50, 0x4b, 0x00]));
  const corrupt = await call(root, { path: 'corrupt.docx', requiredText: '验收报告' });
  assert.equal(corrupt.message?.verified, false);
  assert.ok(corrupt.message?.failures.some((line) => line.startsWith('content:')));
  assert.ok(corrupt.message?.unverified.includes('requiredText'));
});

test('verify_deliverable enforces workspace path safety and reports unreadable files explicitly', async (t) => {
  const root = workspace(t);

  const escaped = await call(root, { path: '../outside.txt', requiredText: 'x' });
  assert.equal(escaped.result.isError, true);
  assert.equal(escaped.result.details.status, 'error');
  assert.match(escaped.text, /工作区内的相对路径|超出受控工作区/);

  const missing = await call(root, {
    path: 'missing.txt',
    expectedSize: 3,
    expectedSha256: 'a'.repeat(64),
    requiredText: 'x',
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.message?.readable, false);
  assert.equal(missing.message?.verified, false);
  assert.ok(missing.message?.failures.some((line) => line.startsWith('readable:')));
  assert.ok(missing.message?.unverified.includes('content'));
  assert.ok(missing.message?.unverified.includes('size'));
  assert.ok(missing.message?.unverified.includes('sha256'));
  assert.ok(missing.message?.unverified.includes('requiredText'));

  writeFileSync(join(root, 'data.bin'), new Uint8Array([0xff, 0xfe]));
  const binary = await call(root, { path: 'data.bin' });
  assert.equal(binary.message?.readable, true);
  assert.equal(binary.message?.format, 'unknown');
  assert.equal(binary.message?.verified, false);
  assert.ok(binary.message?.unverified.includes('content'));
});

test('workspace capability inputs use exact checked bytes and never follow a symlink or bypass tool scope', async (t) => {
  const { capabilityInput } = await import('../src/pi/capability-access');
  const { symlinkSync, realpathSync } = await import('node:fs');
  const project = realpathSync(workspace(t)),
    root = realpathSync(workspace(t));
  const s = {
    kind: 'chat',
    workspace: project,
    agentMode: 'ptc',
  } as import('../src/pi/catalog').StoredSession;
  writeFileSync(join(project, 'a.xlsx'), xlsx('旧值'));
  writeFileSync(join(project, 'b.xlsx'), xlsx('新值'));
  const args = { id: 'diff', input: {}, files: ['a.xlsx', 'b.xlsx'] };
  const payload = capabilityInput(args, s, root, true) as {
    input: { files: { text: string; format: string }[] };
  };
  assert.ok(payload.input.files[0].text.includes('旧值') && payload.input.files[1].text.includes('新值'));
  assert.equal(payload.input.files[1].format, 'office-text');
  assert.throws(() => capabilityInput(args, s, root, false));
  assert.throws(() => capabilityInput(args, { ...s, disabledTools: ['read'] }, root, true));
  assert.throws(() => capabilityInput(args, { ...s, agentMode: 'web-only' }, root, true));
  assert.throws(() => capabilityInput(args, { ...s, kind: 'assistant' }, root, true));
  assert.throws(() => capabilityInput(args, s, project, true));
  writeFileSync(join(root, 'private.txt'), 'never');
  symlinkSync(join(root, 'private.txt'), join(project, 'link.txt'));
  assert.throws(() => capabilityInput({ ...args, files: ['link.txt'] }, s, root, true));
});
