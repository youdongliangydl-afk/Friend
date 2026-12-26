import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { PiCatalog } from '../src/pi/catalog';
import {
  archiveDeliveryVersion,
  archiveIntegratedDocuments,
  integratedDocuments,
  reviewDeliveryVersion,
  assessJointDelivery,
  captureDeliveryVersion,
  compareDeliveryVersions,
  openableArchivedDelivery,
  readArchivedDelivery,
  recordDeliveryCheck,
  type DeliveryScope,
} from '../src/pi/delivery-evidence';
import { WorkspaceFiles } from '../src/tools/files';
import { ProjectTestRunner } from '../src/tools/project-test';
import type { Message } from '../src/pi/shared';
import { createPiTools } from '../src/pi/tools';
import { declaredJsonShape, documentProblem } from '../src/pi/document-format';

const producer = { taskId: 'build', sessionId: 'dev-session', runId: 'build-r2' };
const checker = { taskId: 'test', sessionId: 'test-session', runId: 'test-r2' };
const pdfPath = 'reports/report.pdf';
const excelPath = 'reports/report.xlsx';

test('enforce a closed, user-declared document shape without interpreting examples as requirements',()=>{
  const text='先写一份 data.json，根节点必须是一个 JSON 对象，不能套数组。只保留 name、score、unit 三项，前一项用字符串，score 用数字，unit 为字符串。';
  const shape=declaredJsonShape(text,['data.json']);
  assert.deepEqual(shape,{path:'data.json',keys:['name','score','unit'],types:{name:'string',score:'number',unit:'string'}});
  const obj={name:'sample',score:5,unit:'point'};
  const check=(value:unknown)=>documentProblem('data.json',Buffer.from(JSON.stringify(value)),shape);
  assert.equal(check(obj),undefined);
  for (const value of [{rows:[obj]},[obj],{...obj,extra:1},{...obj,score:'5'},{...obj,score:null}])
    assert.match(check(value)??'',/根对象/);
  for (const value of ['例如'+text, '如果'+text,text.replace('只保留','可以包含'), text.replace('三项','四项'),
    text.replace('根节点','本段'),text.replace('只保留','每个子对象只保留'),text.replace('score、unit','score、score')])
    assert.equal(declaredJsonShape(value,['data.json']),undefined,value);
  assert.equal(declaredJsonShape(text,['other.json']),undefined);
  assert.equal(declaredJsonShape(text,['data.json','more.json']),undefined);
  for(const [path,body] of [['data.json','<html>oops'],['a.csv','a,b\n1,2,3\n'],['a.jsonl','{"a":1}\nnot JSON'],['a.md','x\0y']])
    assert.ok(documentProblem(path,Buffer.from(body)),path);
});

test('a valid terminal write cannot stand in for a content verification of a binary deliverable',async(t)=>{
  const {workspace,root}=testProject(t);
  const catalog=new PiCatalog(join(root,'archive'));
  t.after(()=>catalog.close());
  const session=catalog.create({profiles:[],permission:'ask',defaultMode:'steer',webProvider:'duckduckgo',webConfigured:false},
    {kind:'task',workspace,taskId:producer.taskId});
  const actor={...producer,sessionId:session.id};
  const verifier=createPiTools({workspace,authorize:async()=>true}).find(tool=>tool.name==='verify_deliverable')!;
  const verify=async(path:string,requiredText?:string)=>{
    const result=await verifier.execute('verify',{path,...(requiredText&&{requiredText})},undefined,undefined,undefined as never);
    const text=result.content.find(row=>row.type==='text');
    assert.ok(text?.type==='text');
    return {id:'verify',callId:'verify',tool:'verify_deliverable',role:'tool',file:path,
      at:2,text:text.text,error:!!result.isError} satisfies Message;
  };
  for(const [path,data] of [[pdfPath,reportPdf(12)],[excelPath,reportExcel()]] as const) {
    writeFileSync(join(workspace,path),data);
    const extra='scratch.csv';
    const scratch='name\nnot-for-delivery\n';
    writeFileSync(join(workspace,extra),scratch);
    const command:Message={id:'cmd',callId:'id',role:'tool',tool:'run_shell',exitCode:0,text:'ok',at:1,projectChange:{
      status:'integrated',beforeVersion:'a'.repeat(64),integratedVersion:'b'.repeat(64),totalChanges:2,changes:[
        {path,before:null,after:createHash('sha256').update(data).digest('hex')},
        {path:extra,before:null,after:createHash('sha256').update(scratch).digest('hex')},
      ]}};
    const docs=integratedDocuments([command,await verify(extra)],[path]);
    assert.deepEqual(docs.map(d=>d.path),[path]);
    const files=archiveIntegratedDocuments(catalog.db,workspace,actor,docs);
    const inspect=(...messages:Message[])=>reviewDeliveryVersion(workspace,files,messages,[path],catalog.db)!.problems;
    const success=await verify(path);
    const failure=await verify(path,'not present in the actual file');
    assert.ok(!success.error && failure.error);
    assert.ok(inspect(command).length);
    assert.ok(inspect(success,command).length);
    assert.ok(inspect(command,success,failure).length);
    assert.deepEqual(inspect(command,failure,success),[]);
    assert.ok(inspect(command,{...success,priorWorkspace:true}).length);
    assert.ok(inspect({...command,id:'other'},success).length);
    assert.ok(inspect(command,{...success,text:success.text.replace(/"sha256":"[a-f0-9]+"/u,'"sha256":"'+ 'f'.repeat(64)+'"')}).length);
  }
});

function testProject(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-delivery-evidence-')));
  const workspace = join(root, 'reporting-project');
  mkdirSync(join(workspace, 'reports'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace };
}

function reportPdf(secondFooterY: number) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
  ];
  for (const [page, firstObject, footerY] of [[1, 3, 14], [2, 5, secondFooterY]]) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 210] /Contents ${firstObject + 1} 0 R ` +
      '/Resources << /Font << /F1 7 0 R >> >> >>',
    );
    const stream =
      `BT /F1 12 Tf 20 130 Td (Report body ${page}) Tj ET\n` +
      `BT /F1 12 Tf 20 ${footerY} Td (Page ${page}) Tj ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const index = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${index}\n%%EOF\n`;
  return Buffer.from(pdf);
}

function reportExcel() {
  const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${relationship}"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>124</v></c></row></sheetData></worksheet>',
    ),
  });
}

test('joint acceptance requires fresh independent tests and an actual visible second-page PDF footer', async (t) => {
  const { root, workspace } = testProject(t);
  const excel = reportExcel();
  const clipped = reportPdf(1);
  writeFileSync(join(workspace, excelPath), excel);
  writeFileSync(join(workspace, pdfPath), clipped);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.mjs' } }));
  writeFileSync(join(workspace, 'check.mjs'), `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    import { existsSync, readFileSync } from 'node:fs';

    test('current report export test', () => {
      assert.ok(existsSync('reports/report.pdf'));
      assert.equal(readFileSync('acceptance-condition', 'utf8'), 'pass');
    });
  `);
  const paths = [pdfPath, 'check.mjs', 'package.json', 'acceptance-condition'];
  const runner = new ProjectTestRunner(new WorkspaceFiles(workspace));
  async function runProjectTest(id: string): Promise<Message> {
    const testResult = await runner.execute(runner.propose({ id, name: 'run_tests' }), new AbortController().signal);
    return { id, callId: id, tool: 'run_tests', role: 'tool', text: JSON.stringify(testResult), at: Date.now(),
      error: testResult.status !== 'passed' };
  }

  writeFileSync(join(workspace, 'acceptance-condition'), 'pass');
  const oldScope = { deliveryId: 'export', version: 1, requirement: '交付 Excel' };
  const old = await recordDeliveryCheck({
    scope: oldScope,
    checker: { ...checker, runId: 'test-r1' },
    before: captureDeliveryVersion(workspace, [excelPath]),
    messages: [await runProjectTest('old-excel-test')],
  });
  assert.deepEqual(old.problems, []);

  const scope: DeliveryScope = { deliveryId: 'export', version: 2, requirement: '修复 PDF 第二页页脚' };
  const version = captureDeliveryVersion(workspace, paths);
  const stale = assessJointDelivery({ scope, producer, expected: version, check: old });
  assert.equal(stale.ok, false);
  assert.ok(stale.problems.some((problem) => problem.reason.includes('当前要求版本')));

  const claimedPass: Message = {
    id: 'untrusted-summary', role: 'assistant', at: Date.now(), text: '{"status":"passed","exitCode":0}',
  };
  const failedNative = await recordDeliveryCheck({
    scope, checker, before: version, messages: [claimedPass, await runProjectTest('clipped-footer')],
  });
  assert.equal(failedNative.pdfs[0].pageCount, 2);
  assert.deepEqual(failedNative.pdfs[0].footerPages, []);
  assert.equal(failedNative.receipts.length, 1);
  assert.match(failedNative.problems[0].reason, /第 2 页.*页脚/);
  assert.equal(assessJointDelivery({ scope, producer, expected: version, check: failedNative }).ok, false);

  const repaired = reportPdf(18);
  writeFileSync(join(workspace, pdfPath), repaired);
  writeFileSync(join(workspace, 'acceptance-condition'), 'fail');
  const failingVersion = captureDeliveryVersion(workspace, paths);
  const failedTest = await runProjectTest('test-failed');
  assert.equal(failedTest.error, true);
  const failedProject = await recordDeliveryCheck({
    scope, checker, before: failingVersion, messages: [failedTest, claimedPass],
  });
  assert.deepEqual(failedProject.pdfs[0].footerPages, [2]);
  assert.equal(assessJointDelivery({ scope, producer, expected: failingVersion, check: failedProject }).ok, false);

  writeFileSync(join(workspace, 'acceptance-condition'), 'pass');
  const expected = captureDeliveryVersion(workspace, paths);
  const selfReport = await recordDeliveryCheck({
    scope, checker, before: expected, messages: [
      claimedPass,
      { id: 'echo', callId: 'echo', role: 'tool', tool: 'run_shell', at: Date.now(),
        command: 'echo tests passed', text: 'tests passed', exitCode: 0 },
    ],
  });
  assert.equal(selfReport.receipts.length, 0);
  assert.equal(assessJointDelivery({ scope, producer, expected, check: selfReport }).ok, false);

  const passedTest = await runProjectTest('test-passed');
  assert.equal(passedTest.error, false);
  const replayed = await recordDeliveryCheck({
    scope, checker, before: expected, messages: [{ ...passedTest, at: expected.capturedAt - 1 }],
  });
  assert.equal(replayed.receipts.length, 0);
  assert.equal(assessJointDelivery({ scope, producer, expected, check: replayed }).ok, false);
  const accepted = await recordDeliveryCheck({
    scope, checker: { ...checker, runId: 'test-r3' }, before: expected, messages: [passedTest],
  });
  assert.deepEqual(accepted.problems, []);
  // The report can be loaded from a previous process without weakening version binding.
  const restored = JSON.parse(JSON.stringify(accepted)) as typeof accepted;
  assert.equal(assessJointDelivery({ scope, producer, expected, check: restored }).ok, true);
  assert.equal(assessJointDelivery({ scope, producer: { ...producer, sessionId: checker.sessionId }, expected, check: restored }).ok, false);
  assert.equal(
    assessJointDelivery({ scope, producer, expected, expectedChecker: checker, check: restored }).ok,
    false,
  );

  const catalogRoot = join(root, 'archive');
  let catalog = new PiCatalog(catalogRoot);
  const session = catalog.create({
    profiles: [], permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  }, { kind: 'task', workspace, taskId: producer.taskId });
  const archiveActor = { ...producer, sessionId: session.id };
  const [archive] = archiveDeliveryVersion(catalog.db, scope, archiveActor, expected, [pdfPath]);
  assert.deepEqual(archiveDeliveryVersion(catalog.db, scope, archiveActor, expected, [pdfPath]), [archive]);
  assert.equal(archive.sha256, createHash('sha256').update(repaired).digest('hex'));
  // Catalog updates the session row when the user continues work or changes its title.
  catalog.save({ ...session, title: '返工中的执行会话' });
  assert.deepEqual(readArchivedDelivery(catalog.db, session.id, archive.version)?.bytes, repaired);
  catalog.close();

  // A byte-identical replacement after independent verification is still a new file.
  const replacement = join(workspace, 'reports', 'replacement.pdf');
  writeFileSync(replacement, repaired);
  renameSync(replacement, join(workspace, pdfPath));
  assert.equal(assessJointDelivery({ scope, producer, expected, check: restored }).ok, false);
  catalog = new PiCatalog(catalogRoot);
  try {
    const exact = readArchivedDelivery(catalog.db, session.id, archive.version)!;
    assert.deepEqual(exact.bytes, repaired);
    assert.equal(openableArchivedDelivery(exact), 'report.pdf');
    assert.equal(readArchivedDelivery(catalog.db, checker.sessionId, archive.version), undefined);
    assert.throws(() => archiveDeliveryVersion(catalog.db, scope, archiveActor, expected), /已有变化/);
    catalog.forget(session.id);
    assert.equal(readArchivedDelivery(catalog.db, session.id, archive.version), undefined);
    assert.equal(catalog.db.prepare('SELECT 1 FROM verified_delivery_files WHERE session_id = ?').get(session.id), undefined);
  } finally {
    catalog.close();
  }

  const evidenceDir = process.env.FRIEND_R1_EVIDENCE_DIR;
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, 'r1-excel.xlsx'), excel);
    writeFileSync(join(evidenceDir, 'r2-clipped.pdf'), clipped);
    writeFileSync(join(evidenceDir, 'r3-accepted.pdf'), repaired);
    writeFileSync(join(evidenceDir, 'delivery-checks.json'), JSON.stringify({
      stale: stale.problems,
      clipped: { pdfs: failedNative.pdfs, receipts: failedNative.receipts, problems: failedNative.problems },
      failed: { projectTest: JSON.parse(failedTest.text), problems: failedProject.problems },
      accepted: { pdfs: accepted.pdfs, receipts: accepted.receipts, projectTest: JSON.parse(passedTest.text), archive },
    }, null, 2) + '\n');
  }
});

test('delivery snapshots fail closed for missing files and links to project-external bytes', (t) => {
  const { root, workspace } = testProject(t);
  const inside = join(workspace, pdfPath);
  const outside = join(root, 'external.pdf');
  writeFileSync(outside, reportPdf(18));
  const missing = captureDeliveryVersion(workspace, [pdfPath]);
  assert.match(missing.problems[0].reason, /不存在/);
  symlinkSync(outside, inside);
  const unsafe = captureDeliveryVersion(workspace, [pdfPath]);
  assert.deepEqual(unsafe.files, []);
  assert.match(unsafe.problems[0].reason, /不安全/);
  assert.equal(compareDeliveryVersions(missing, unsafe), false);
  assert.ok(captureDeliveryVersion(workspace, ['../external.pdf']).problems.length);
});

test('A10/A13 task_inspect can examine an exact PDF page and report clipped text independently of a summary', async () => {
  const { previewArchivedDelivery } = await import('../src/pi/delivery-evidence');
  const archive = (bytes: Buffer, path = 'report.pdf') => ({
    bytes: Buffer.from(bytes), path, sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const preview = await previewArchivedDelivery(archive(reportPdf(18)),2);
  assert.ok(preview?.kind==='pdf');
  assert.equal(preview.pageCount,2);
  assert.equal(preview.pagesOmitted,1);
  assert.equal(preview.pages.length,1);
  assert.equal(preview.pages[0].page,2);
  assert.match(preview.pages[0].text,/Report body 2/);
  assert.equal(preview.pages[0].textTruncated,false);
  assert.deepEqual(preview.pages[0].bottomLines,[{ text:'Page 2', baselineFromBottom:18, withinCrop:true }]);
  const clipped = await previewArchivedDelivery(archive(reportPdf(1)));
  assert.ok(clipped?.kind==='pdf');
  assert.equal(clipped.pages[1].bottomLines[0].withinCrop,false);
  assert.equal(clipped.pages[0].bottomLines[0].withinCrop,true);
  assert.equal(clipped.pagesOmitted,0);
  for (const page of [0,3,1.5,'2']) await assert.rejects(previewArchivedDelivery(archive(reportPdf(18)),page),/页/);
  await assert.rejects(previewArchivedDelivery(archive(Buffer.from('hello'),'report.md'),2),/PDF/);
  const text = await previewArchivedDelivery(archive(Buffer.from('甲'.repeat(14000)),'report.md'));
  assert.ok(text?.kind==='text' && text.textTruncated && text.text.length===12000);
  const excel = await previewArchivedDelivery(archive(Buffer.from(reportExcel()),'report.xlsx'));
  assert.ok(excel?.kind==='xlsx' && excel.text.length>0);
  assert.equal(await previewArchivedDelivery(archive(Buffer.from([0,1,2]),'unknown.dat')),undefined);
  await assert.rejects(previewArchivedDelivery({...archive(reportPdf(18)),bytes:reportPdf(1)},2),/校验/);
});
