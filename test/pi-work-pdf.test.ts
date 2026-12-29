import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Message } from '../src/pi/shared';
import { readWorkPdfPage } from '../src/pi/work-pdf';
import { WorkspaceFiles } from '../src/tools/files';

const pdf = readFileSync(new URL('./fixtures/pdf-two-page.pdf', import.meta.url));
const path = 'read.pdf';
test('read only the bound Work PDF, with inert thumbnails, and recheck its revision after rasterization', async t => {
  const root = mkdtempSync(join(tmpdir(),'friend-read-pdf-'));
  t.after(() => rmSync(root,{recursive:true, force:true}));
  const target = join(root, path);
  writeFileSync(target, pdf);
  const project = () => new WorkspaceFiles(root);
  const first = await readWorkPdfPage({path, page:1, thumbnails:true}, project, () => []);
  assert.equal(first.pageCount, 2);
  assert.match(first.data, /^data:image\/png;base64,/);
  assert.deepEqual(Object.keys(first.thumbnails!),['1','2']);
  assert.notEqual(first.thumbnails![1],first.thumbnails![2]);
  assert.doesNotMatch(JSON.stringify(first), /%PDF-|private|afterHash/);
  const next = await readWorkPdfPage({path, page:2, hash:first.hash}, project, () => []);
  assert.equal(next.thumbnails, undefined);
  assert.notEqual(first.data, next.data);
  for (const page of [0, -1, 33, 1.5]) await assert.rejects(readWorkPdfPage({path,page}, project, () => []));
  await assert.rejects(readWorkPdfPage({path:'../outside.pdf',page:1}, project, () => []));
  await assert.rejects(readWorkPdfPage({path,page:2, version:'missing'}, project, () => []));
  await assert.rejects(readWorkPdfPage({path,page:2, hash:'a'.repeat(64)}, project, () => []));
  const pending = readWorkPdfPage({path,page:2,hash:first.hash},project, () => []);
  writeFileSync(target,'changed');
  await assert.rejects(pending, /已变化/);
});

test('a historical PDF stays on its original receipt even when the disk file is absent', async t => {
  const root = mkdtempSync(join(tmpdir(),'friend-old-pdf-'));
  t.after(() => rmSync(root,{recursive:true, force:true}));
  const { renderPdf } = await import(new URL('./fixtures/friend-delivery/changes/pdf-export.mjs', import.meta.url).href);
  const after: string = renderPdf([{product:'sample', id:1, count:20, price:1}]);
  const hash = createHash('sha256').update(after).digest('hex');
  const receipt: Message = {role:'tool', id:'old', tool:'write', at:1, text:'', file:path, applied:true, after, hash, afterHash:hash};
  const project = () => new WorkspaceFiles(root);
  const request = {path, version:'old', page:1};
  const value = await readWorkPdfPage(request, project, () => [receipt]);
  assert.match(value.data, /^data:image\/png;base64,/);
  for (const messages of [[receipt, receipt], [{...receipt, after:'changed'}], [{...receipt, priorWorkspace:true}]])
    await assert.rejects(readWorkPdfPage(request, project, () => messages));
  let revoked = false;
  const pending = readWorkPdfPage(request, project, () => revoked ? [] : [receipt]);
  revoked = true;
  await assert.rejects(pending);
});
