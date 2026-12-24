import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ComposerMaterials } from '../src/desktop/composer-materials';

process.env.FRIEND_PDF_TEXT_WORKER = fileURLToPath(new URL('../dist-pi/pdf-text.mjs', import.meta.url));

test('a PDF attachment becomes page-labelled text without an image-only model dependency', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'friend-pdf-material-'));
  const materials = new ComposerMaterials(directory);
  t.after(() => {
    materials.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const fixture = fileURLToPath(new URL('./fixtures/pdf-two-page.pdf', import.meta.url));
  const [item] = materials.freeze([fixture]);
  assert.equal(item.kind, 'text');
  assert.match(item.summary, /^PDF 文本 · 2 页 · /);
  assert.ok(item.text.includes('--- 第 1 页 ---'));
  assert.ok(item.text.includes('--- 第 2 页 ---'));
  assert.ok(item.text.includes('中文内容测试'));
  assert.ok(item.text.includes('总结与结论'));
  assert.ok(item.text.indexOf('--- 第 1 页 ---') < item.text.indexOf('--- 第 2 页 ---'));
  assert.equal(item.name, 'pdf-two-page.pdf');
});

test('a corrupt PDF attachment is rejected with an actionable message', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'friend-pdf-material-bad-'));
  const outside = mkdtempSync(join(tmpdir(), 'friend-pdf-file-'));
  const materials = new ComposerMaterials(directory);
  t.after(() => {
    materials.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const broken = join(outside, 'broken.pdf');
  writeFileSync(broken, '%PDF-1.7\nthis is not a real PDF');
  assert.throws(() => materials.freeze([broken]), /无法读取这份 PDF/);
});
