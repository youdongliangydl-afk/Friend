import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopDefaults, desktopPatch, desktopPrefs } from '../src/pi/preferences';

test('assistant collaboration defaults on and validates explicit choices', () => {
  assert.equal(desktopDefaults.assistantEnabled, true);
  assert.equal(desktopPrefs().assistantEnabled, true);
  assert.equal(desktopPrefs({ desktop: { assistantEnabled: false } }).assistantEnabled, false);
  assert.deepEqual(desktopPatch({ assistantEnabled: false }), { assistantEnabled: false });
  assert.throws(() => desktopPatch({ assistantEnabled: 'false' }));
});

test('disabling assistant retains startup preference', () => {
  const prefs = desktopPrefs({ desktop: { assistantEnabled: false, startupView: 'assistant' } });
  assert.equal(prefs.startupView, 'assistant');
});
