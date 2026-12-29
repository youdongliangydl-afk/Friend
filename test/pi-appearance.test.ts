import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appearanceValues,
  desktopDefaults,
  desktopPatch,
  desktopPrefs,
  exportAppearance,
  importAppearance,
  readableInk,
} from '../src/pi/preferences';

test('a low-contrast imported palette keeps settings readable without overwriting the original color', () => {
  const prefs = desktopPrefs({ desktop: { foregroundColor: '#F4F4F4', sendKey: 'modEnter' } });
  assert.equal(readableInk(prefs, false), '#111111');
  assert.equal(readableInk(prefs, true), '#F4F4F4');
  assert.equal(readableInk({ ...prefs, foregroundColor: '#292929' }, true), '#ffffff');
  assert.equal(prefs.foregroundColor, '#F4F4F4');
  assert.equal({ ...prefs, ...appearanceValues(desktopDefaults) }.sendKey, 'modEnter');
});

test('old appearance settings keep legacy defaults and options', () => {
  const prefs = desktopPrefs({ desktop: { chatWidth: 'wide', accent: 'forest', theme: 'dark' } });
  assert.equal(prefs.chatWidth, 'wide');
  assert.equal(prefs.accent, 'forest');
  assert.equal(prefs.widthPosition, 0);
  assert.equal(prefs.foregroundColor, '');
  assert.equal(prefs.backgroundColor, '');
  assert.equal(prefs.accentColor, '');
  assert.equal(prefs.codeFont, 'system');
  assert.equal(prefs.contrast, 50);
});

test('appearance patches enforce bounds and accept empty color reset', () => {
  const appearance = {
    foregroundColor: '#171717',
    accentColor: '#ab1234',
    backgroundColor: '',
    codeFont: 'menlo',
    contrast: 75,
    widthPosition: 100,
  };
  assert.deepEqual(desktopPatch(appearance), appearance);
  for (const invalid of [
    { backgroundColor: 'red' },
    { contrast: -1 },
    { widthPosition: 101 },
    { contrast: 0.5 },
    { codeFont: 'injected' },
    { accentColor: '#123' },
  ]) {
    assert.throws(() => desktopPatch(invalid));
  }
});

test('export and import round-trip only appearance settings', () => {
  const prefs = desktopPrefs({
    desktop: {
      codeFont: 'mono',
      theme: 'dark',
      fontSize: 15,
      chatWidth: 'wide',
      widthPosition: 75,
      contrast: 65,
      accentColor: '#123456',
      childLimit: 8,
    },
  });
  const recovered = importAppearance(exportAppearance(prefs));
  assert.equal(recovered.codeFont, 'mono');
  assert.equal(recovered.accentColor, '#123456');
  assert.equal(recovered.widthPosition, 75);
  assert.equal(recovered.contrast, 65);
  assert.equal(recovered.childLimit, undefined);
  assert.deepEqual(importAppearance(exportAppearance(desktopDefaults)).theme, 'light');
  assert.throws(() => importAppearance('{"version":1,"appearance":{"childLimit":10}}'));
  assert.throws(() => importAppearance('{"version":1,"appearance":{"fontSize":200}}'));
});

test('UI and code font weights persist, round-trip and reject unsupported values', () => {
  const prefs = desktopPrefs({ desktop: { uiWeight: 600, codeWeight: 500 } });
  assert.equal(prefs.uiWeight, 600);
  assert.equal(prefs.codeWeight, 500);
  assert.equal(desktopPrefs({}).uiWeight, 400);
  assert.deepEqual(desktopPatch({ uiWeight: 700, codeWeight: 400 }), { uiWeight: 700, codeWeight: 400 });
  const recovered = importAppearance(exportAppearance(prefs));
  assert.equal(recovered.uiWeight, 600);
  assert.equal(recovered.codeWeight, 500);
  for (const invalid of [{ uiWeight: 450 }, { codeWeight: 350 }, { uiWeight: '600' }])
    assert.throws(() => desktopPatch(invalid));
});

test('new font and size choices keep legacy defaults and accept old options', () => {
  assert.equal(desktopDefaults.bodyFont, 'system');
  assert.equal(desktopDefaults.codeFont, 'system');
  assert.equal(desktopDefaults.fontSize, 14);
  assert.equal(desktopDefaults.codeSize, 13);
  const oldProfile = desktopPrefs({ desktop: { theme: 'dark', chatWidth: 'wide' } });
  assert.equal(oldProfile.bodyFont, 'system');
  assert.equal(oldProfile.codeFont, 'system');
  assert.equal(oldProfile.fontSize, 14);
  assert.equal(oldProfile.codeSize, 13);

  for (const bodyFont of ['system', 'native', 'avenir', 'charter', 'serif', 'sans']) {
    assert.equal(desktopPatch({ bodyFont }).bodyFont, bodyFont);
  }
  for (const codeFont of ['system', 'native', 'jetbrains', 'menlo', 'mono', 'courier']) {
    assert.equal(desktopPatch({ codeFont }).codeFont, codeFont);
  }
  for (const fontSize of [13, 14, 15, 16]) {
    assert.equal(desktopPatch({ fontSize }).fontSize, fontSize);
  }
  for (const codeSize of [12, 13, 14, 15, 16]) {
    assert.equal(desktopPatch({ codeSize }).codeSize, codeSize);
  }

  const legacy = { bodyFont: 'serif', codeFont: 'menlo', fontSize: 15, codeSize: 15 };
  assert.deepEqual(desktopPatch(legacy), legacy);
  assert.deepEqual(desktopPatch({ bodyFont: 'sans', codeFont: 'courier', fontSize: 16, codeSize: 16 }), {
    bodyFont: 'sans',
    codeFont: 'courier',
    fontSize: 16,
    codeSize: 16,
  });
});

test('invalid font and size values are rejected', () => {
  for (const invalid of [
    { bodyFont: 'injected' },
    { bodyFont: 'system-ui' },
    { bodyFont: '' },
    { bodyFont: 42 },
    { codeFont: 'fira' },
    { codeFont: 'JetBrains Mono' },
    { codeFont: null },
    { fontSize: 12 },
    { fontSize: 17 },
    { fontSize: '14' },
    { fontSize: 15.5 },
    { codeSize: 11 },
    { codeSize: 17 },
    { codeSize: '13' },
    { codeSize: 15.5 },
  ]) {
    assert.throws(() => desktopPatch(invalid));
  }
  assert.throws(() => importAppearance('{"version":1,"appearance":{"bodyFont":"injected"}}'));
  assert.throws(() => importAppearance('{"version":1,"appearance":{"codeFont":"fira"}}'));
  assert.throws(() => importAppearance('{"version":1,"appearance":{"fontSize":"14"}}'));
  assert.throws(() => importAppearance('{"version":1,"appearance":{"codeSize":17}}'));
});

test('new appearance options round-trip and restore legacy defaults', () => {
  const prefs = desktopPrefs({
    desktop: {
      bodyFont: 'charter',
      codeFont: 'jetbrains',
      fontSize: 16,
      codeSize: 16,
      theme: 'dark',
      widthPosition: 75,
      contrast: 65,
      accentColor: '#123456',
      childLimit: 8,
    },
  });
  const recovered = importAppearance(exportAppearance(prefs));
  assert.equal(recovered.bodyFont, 'charter');
  assert.equal(recovered.codeFont, 'jetbrains');
  assert.equal(recovered.fontSize, 16);
  assert.equal(recovered.codeSize, 16);
  assert.equal(recovered.childLimit, undefined);
  assert.deepEqual(recovered, appearanceValues(prefs));

  const restored = { ...prefs, ...appearanceValues(desktopDefaults) };
  assert.equal(restored.bodyFont, 'system');
  assert.equal(restored.codeFont, 'system');
  assert.equal(restored.fontSize, 14);
  assert.equal(restored.codeSize, 13);
  assert.equal(restored.widthPosition, 0);
  assert.equal(restored.contrast, 50);
});


test('reading typography is independent from UI and code size and survives import', () => {
  const prefs = desktopPrefs({desktop:{fontSize:13,codeSize:15}});
  assert.equal(prefs.messageSize,16);
  assert.equal(prefs.messageLeading,1.7);
  for (const [messageSize,messageLeading] of [[14,1.4],[17,1.8],[20,2]]) {
    const patch = desktopPatch({messageSize,messageLeading});
    const saved = importAppearance(exportAppearance({...prefs,...patch}));
    assert.equal(saved.messageSize,messageSize);
    assert.equal(saved.messageLeading,messageLeading);
    assert.equal(saved.fontSize,13);
    assert.equal(saved.codeSize,15);
  }
  for (const invalid of [{messageLeading:'1.7'},{messageLeading:1.45},{messageLeading:2.1},{messageSize:13},{messageSize:21}])
    assert.throws(() => desktopPatch(invalid));
});
