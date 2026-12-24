import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deliveryDocumentKind,
  isDeliveryDocumentPath,
  deliveryReceiptComplete,
  deliveryMessageOpenable,
  deliveryFileOpenable,
  deliveryDocumentBytesAllowed,
} from '../src/pi/delivery-document';

const HASH = 'a'.repeat(64);

type Receipt = Parameters<typeof deliveryReceiptComplete>[0];

function receipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    role: 'tool',
    tool: 'write',
    file: 'report.pdf',
    applied: true,
    after: 'content',
    hash: HASH,
    afterHash: HASH,
    ...overrides,
  };
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

test('deliveryDocumentKind accepts known extensions case-insensitively', () => {
  assert.equal(deliveryDocumentKind('REPORT.PDF'), 'pdf');
  assert.equal(deliveryDocumentKind('Notes.Md'), 'markdown');
  assert.equal(deliveryDocumentKind('scan.PNG'), 'image');
  assert.equal(deliveryDocumentKind('dir.v1/readme.txt'), 'text');
});

test('deliveryDocumentKind rejects scripts, executables and prototype keys', () => {
  for (const name of [
    'a.constructor',
    'a.toString',
    'a.cmd',
    'a.exe',
    'a.app',
    'a.svg',
    'a.sh',
    'a.html',
    'a.__proto__',
    'noextension',
    '.md',
  ]) {
    assert.equal(deliveryDocumentKind(name), undefined, name);
    assert.equal(isDeliveryDocumentPath(name), false, name);
  }
});

test('deliveryReceiptComplete accepts applied write/edit receipts', () => {
  assert.equal(deliveryReceiptComplete(receipt()), true);
  assert.equal(deliveryReceiptComplete(receipt({ tool: 'edit' })), true);
  assert.equal(deliveryMessageOpenable(receipt({ file: 'notes.md' })), true);
});

test('deliveryReceiptComplete rejects incomplete, unapplied, legacy and mismatched receipts', () => {
  assert.equal(deliveryReceiptComplete(receipt({ role: 'assistant' })), false);
  assert.equal(deliveryReceiptComplete(receipt({ tool: 'bash' })), false);
  assert.equal(deliveryReceiptComplete(receipt({ error: true })), false);
  assert.equal(deliveryReceiptComplete(receipt({ running: true })), false);
  assert.equal(deliveryReceiptComplete(receipt({ after: undefined })), false);
  assert.equal(deliveryReceiptComplete(receipt({ afterHash: undefined })), false);
  // Legacy receipt from a previous workspace.
  assert.equal(deliveryReceiptComplete(receipt({ priorWorkspace: true })), false);
  // Not applied.
  assert.equal(deliveryReceiptComplete(receipt({ applied: false })), false);
  assert.equal(deliveryReceiptComplete(receipt({ applied: undefined })), false);
  // Hash mismatch or malformed hash.
  assert.equal(deliveryReceiptComplete(receipt({ afterHash: 'b'.repeat(64) })), false);
  assert.equal(deliveryReceiptComplete(receipt({ hash: HASH.toUpperCase() })), false);
  assert.equal(deliveryReceiptComplete(receipt({ hash: 'abc' })), false);
  assert.equal(deliveryMessageOpenable(receipt({ file: 'run.sh' })), false);
  assert.equal(deliveryMessageOpenable(receipt({ applied: false })), false);
});

test('deliveryFileOpenable requires version, snapshot and document path', () => {
  assert.equal(deliveryFileOpenable({ path: 'a.md', version: 'v1' }), true);
  assert.equal(deliveryFileOpenable({ path: 'a.md', version: '' }), false);
  assert.equal(deliveryFileOpenable({ path: 'a.md' }), false);
  assert.equal(deliveryFileOpenable({ path: 'a.md', version: 'v1', snapshotAvailable: false }), false);
  assert.equal(deliveryFileOpenable({ path: 'a.exe', version: 'v1' }), false);
});

test('plain UTF-8 Markdown is allowed, invalid UTF-8 and NUL are rejected', () => {
  assert.equal(deliveryDocumentBytesAllowed('notes.md', utf8('# 标题\n\nhello\n')), true);
  assert.equal(deliveryDocumentBytesAllowed('notes.txt', utf8('line one\nline two\n')), true);
  assert.equal(deliveryDocumentBytesAllowed('notes.txt', Uint8Array.from([0x68, 0x00, 0x69])), false);
  // Invalid UTF-8 sequence.
  assert.equal(deliveryDocumentBytesAllowed('notes.md', Uint8Array.from([0xc3, 0x28])), false);
  // Binary disguised as text.
  assert.equal(deliveryDocumentBytesAllowed('notes.md', Uint8Array.from([0xff, 0xfe, 0x00, 0x00])), false);
});

test('HTML and script content is rejected for text and Markdown', () => {
  for (const content of [
    '<!DOCTYPE html><html></html>',
    '<html><body>x</body></html>',
    '<script>alert(1)</script>',
    '   \n<svg onload="x"></svg>',
    '<iframe src="x"></iframe>',
    '<object data="x"></object>',
    '<embed src="x">',
  ]) {
    assert.equal(deliveryDocumentBytesAllowed('a.txt', utf8(content)), false, content);
    assert.equal(deliveryDocumentBytesAllowed('a.md', utf8(content)), false, content);
  }
  // Markdown prose mentioning a tag is not at the start and stays allowed.
  assert.equal(deliveryDocumentBytesAllowed('a.md', utf8('# Notes\n\nuse <script> carefully\n')), true);
});

test('PDF signature is required and verified', () => {
  assert.equal(deliveryDocumentBytesAllowed('doc.pdf', PDF), true);
  assert.equal(deliveryDocumentBytesAllowed('doc.PDF', PDF), true);
  assert.equal(deliveryDocumentBytesAllowed('doc.pdf', utf8('<html></html>')), false);
  assert.equal(deliveryDocumentBytesAllowed('doc.pdf', PNG), false);
  assert.equal(deliveryDocumentBytesAllowed('doc.pdf', Uint8Array.from([0x25, 0x50])), false);
});

test('PNG signature is required and verified, including uppercase extension', () => {
  assert.equal(deliveryDocumentBytesAllowed('pic.png', PNG), true);
  assert.equal(deliveryDocumentBytesAllowed('pic.PNG', PNG), true);
  assert.equal(deliveryDocumentBytesAllowed('pic.png', PDF), false);
  assert.equal(deliveryDocumentBytesAllowed('pic.png', utf8('not an image')), false);
  assert.equal(deliveryDocumentBytesAllowed('pic.png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), false);
  // Renamed active content with an image extension is rejected.
  assert.equal(deliveryDocumentBytesAllowed('pic.png', utf8('<html><script>1</script></html>')), false);
});
