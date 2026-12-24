import assert from 'node:assert/strict';
import test from 'node:test';
import { longPasteDecision, LONG_PASTE_CHAR_THRESHOLD } from '../src/pi/long-paste';
import { plainTextAttachmentError } from '../src/desktop/composer-materials';

test('long-paste threshold counts Unicode characters and rejects text over the inline limit', () => {
  assert.equal(LONG_PASTE_CHAR_THRESHOLD, 5000);
  assert.equal(longPasteDecision('a'.repeat(4999)), 'inline');
  assert.equal(longPasteDecision('a'.repeat(5000)), 'attach');
  assert.equal(longPasteDecision('😀'.repeat(4999)), 'inline');
  assert.equal(longPasteDecision('😀'.repeat(5000)), 'attach');
  assert.equal(longPasteDecision('x'.repeat(96 * 1024)), 'attach');
  assert.equal(longPasteDecision('x'.repeat(96 * 1024 + 1)), 'too-large');
  assert.equal(longPasteDecision(''), 'inline');
});

test('huge clipboard text is rejected cheaply and unsafe text never becomes an attachment', () => {
  assert.equal(longPasteDecision('x'.repeat(1_000_000)), 'too-large');
  assert.equal(plainTextAttachmentError('ordinary long text'), undefined);
  assert.match(plainTextAttachmentError('before\0after') ?? '', /空字节/);
  assert.match(plainTextAttachmentError('-----BEGIN PRIVATE KEY-----\nabc') ?? '', /私钥/);
  assert.match(plainTextAttachmentError('%PDF-1.7\nnot really a pdf') ?? '', /PDF/);
});
