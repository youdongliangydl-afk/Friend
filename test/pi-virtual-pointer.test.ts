import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name: string) => readFileSync(new URL(`../src/pi/native/${name}`, import.meta.url), 'utf8');
const Computer = read('Computer.swift');
const Applications = read('Applications.swift');
const Window = read('Window.swift');

test('native input stays private: no global event tap, cursor warp, or HID session', () => {
  assert.doesNotMatch(Computer, /\.post\s*\(\s*tap\s*:/);
  assert.doesNotMatch(
    Computer,
    /CGWarpMouseCursorPosition|CGDisplayMoveCursorToPoint|CGAssociateMouseAndMouseCursorPosition/,
  );
  assert.doesNotMatch(Computer, /hidSystemState|combinedSessionState/);
  assert.match(Computer, /CGEventSource\(stateID:\s*\.privateState\)/);
  assert.match(Computer, /IsSecureEventInputEnabled\(\)/);
  assert.match(Computer, /postToPid\(/);
  assert.match(Computer, /mouseEventWindowUnderMousePointer/);
});

test('selection, launch, and capture never activate or raise apps', () => {
  const sources = { Computer, Applications, Window };
  for (const [name, src] of Object.entries(sources)) {
    assert.doesNotMatch(src, /\.activate\s*\(|activateIgnoringOtherApps|activateWithOptions/, name);
    assert.doesNotMatch(
      src,
      /makeKeyAndOrderFront|orderFrontRegardless|kAXRaiseAction|"AXRaise"|NSApp\.activate/,
      name,
    );
  }
  assert.match(Applications, /activates\s*=\s*false/);
  assert.match(Computer, /setActivationPolicy\(\.prohibited\)/);
});

test('actions yield to the user whenever the target app is frontmost', () => {
  assert.match(Window, /func requireBackground\(/);
  assert.match(Window, /current\.processIdentifier != pid, !target\.isActive/);
  assert.match(Window, /if req\.action == "input" \{ try requireBackground\(pid\) \}/);
  assert.ok(
    (Window.match(/try requireBackground\(/g) ?? []).length >= 3,
    'press/setText/input must all guard',
  );
});
