import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fingerprint, integrity } from './pi-sdk-integrity';

test('Pi package pins and installed upstream files stay intact without patch steps', () => {
  const { patches, changed } = integrity(resolve(import.meta.dirname, '..'));
  assert.deepEqual(patches, [], 'Review patch files and install scripts');
  assert.deepEqual(changed, [], 'Review package integrity before upgrading Pi');
});

test('SDK fingerprints track names and bytes, dependency snapshots also track chmod and links', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'friend-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'module.js');
  writeFileSync(file, 'a', { mode: 0o600 });
  const initial = fingerprint(root, 'sdk');
  if (process.platform !== 'win32') {
    const installed = fingerprint(root, 'dependencies');
    chmodSync(file, 0o700);
    assert.deepEqual(fingerprint(root, 'sdk'), initial);
    assert.notDeepEqual(fingerprint(root, 'dependencies'), installed);
    symlinkSync('module.js', join(root, 'link'));
    assert.throws(() => fingerprint(root, 'sdk'), /Unexpected SDK file type/);
    const linked = fingerprint(root, 'dependencies');
    rmSync(join(root, 'link'));
    assert.notDeepEqual(fingerprint(root, 'dependencies'), linked);
  }
  writeFileSync(file, 'b');
  assert.notDeepEqual(fingerprint(root, 'sdk'), initial);
  writeFileSync(file, 'a');
  renameSync(file, join(root, 'moved.js'));
  assert.notDeepEqual(fingerprint(root, 'sdk'), initial);
});
