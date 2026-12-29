import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('native desktop privacy and scope checks use only isolated inputs', { skip: process.platform !== 'darwin' }, t => {
  const temp = mkdtempSync(join(tmpdir(), 'friend-native-probe-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const binary = join(temp, 'probe');
  const sources = ['Window', 'Recognize', 'Applications', 'Messenger', 'Computer', 'Bridge', 'Foreground',
    'CompanionSense', ...['InputTap', 'Keys', 'Commands', 'Mapping', 'EventPlan', 'EventPoster', 'Drive']
      .map(name => 'Freefall/' + name)];
  execFileSync('/usr/bin/swiftc', ['-swift-version', '5', '-parse-as-library', '-D', 'FRIEND_NATIVE_PROBE',
    ...sources.map(name => 'src/pi/native/' + name + '.swift'), 'test/desktop-native-probe.swift', '-o', binary],
    { timeout: 150000 });
  assert.equal(execFileSync(binary, { timeout: 5000, encoding: 'utf8' }).trim(), 'ok');
});
