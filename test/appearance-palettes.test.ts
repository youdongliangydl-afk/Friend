import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appearanceValues, customColors, desktopDefaults, desktopPatch, desktopPrefs, editColors, exportAppearance, importAppearance } from '../src/pi/preferences';
import { createPiSettings } from '../src/pi/settings';
import { contrast, featured, paletteFor, presets, themePatch } from '../src/pi/renderer/appearance-palettes';

test('fresh profiles start in light blue, with the classic presets still available', () => {
  const prefs = desktopPrefs();
  assert.equal(prefs.theme, 'light');
  assert.equal(prefs.lightPalette, 'air');
  assert.equal(prefs.darkPalette, 'night');
  const p = paletteFor(prefs, false);
  assert.equal(p.ink, '#192c46');
  assert.equal(p.bubble, '#eaf3ff');
  assert.equal(p.onBubble, p.ink);
  for (const night of [false, true]) {
    assert.equal(new Set(presets.map(name => paletteFor(prefs, night, name).sidebar)).size, 4);
    assert.equal(new Set(presets.map(name => paletteFor(prefs, night, name).bubble)).size, 4);
  }
});

test('all built-in palettes retain readable text, status cues, selections and action labels', () => {
  for (const name of [...featured, ...presets]) for (const dark of [true, false]) {
    const p = paletteFor(desktopDefaults, dark, name);
    for (const [ink, base] of [
      ['ink', 'paper'], ['ink', 'card'], ['ink', 'sidebar'], ['secondary', 'surface'],
      ['muted', 'surface'], ['muted', 'sidebar'], ['muted', 'accent'],
      ['brand', 'accent'], ['brand', 'paper'], ['brand', 'fill'],
      ['success', 'card'], ['danger','card'], ['info', 'surface'], ['warning', 'amber'],
      ['onAction', 'action'], ['onBubble', 'bubble'],
    ] as const) assert.ok(contrast(p[ink], p[base]) >= 4.5, [name, dark, ink, base].join(' / '));
    assert.notEqual(p.success, p.danger);
  }
});

test('trying successive themes does not mutate the saved periods or unrelated preferences', () => {
  const saved = desktopPrefs({desktop:{lightPalette:'blue', darkPalette:'jade', sendKey:'modEnter'}});
  assert.equal(saved.theme, 'system');
  for (const name of featured) {
    const patch = desktopPatch(themePatch(name));
    const draft = {...saved, ...patch};
    assert.equal(draft.theme, name === 'night' ? 'dark' : 'light');
    assert.equal(draft.darkPalette, name === 'night' ? 'night' : 'jade');
    assert.equal(draft.lightPalette, name === 'night' ? 'blue' : name);
    assert.equal(draft.sendKey, 'modEnter');
    assert.deepEqual(importAppearance(exportAppearance(draft)), appearanceValues(draft));
  }
  assert.equal(saved.lightPalette, 'blue');
  assert.equal(saved.darkPalette, 'jade');
  assert.throws(() => desktopPatch({darkPalette:'iris'}));
  assert.throws(() => desktopPatch({lightPalette:'night'}));
  assert.equal(paletteFor(saved, true, 'night').action, '#f3c47c');
  assert.equal(paletteFor(saved, false, 'pine').paper, '#fcfbf5');
  assert.equal(paletteFor(saved, false, 'iris').onBubble, '#272c52');
});

test('a legacy custom palette remains selected and survives switching and editing the other period', () => {
  const old = { foregroundColor:'#223344', backgroundColor:'#fffefa', accent:'forest' as const, theme:'dark' as const };
  const prefs = desktopPrefs({desktop:old});
  assert.equal(prefs.lightPalette, 'custom');
  assert.equal(prefs.darkPalette, 'custom');
  assert.equal(paletteFor(prefs,false).paper, old.backgroundColor);
  assert.equal(paletteFor({...prefs,lightPalette:'jade'},false).paper, '#f9fcfa');
  const result = { ...prefs, ...editColors(prefs,true,'backgroundColor','#291420') };
  assert.equal(customColors(result,false).backgroundColor, old.backgroundColor);
  assert.equal(customColors(result,true).backgroundColor, '#291420');
  const day = { ...result, ...editColors(result,false,'foregroundColor','#28282F') };
  assert.equal(customColors(day,true).foregroundColor, old.foregroundColor);
  assert.equal(customColors(day,false).foregroundColor, '#28282F');
  assert.equal(day.theme, 'dark');
  assert.deepEqual(importAppearance(exportAppearance(day)), appearanceValues(day));
});

test('v1 imports replace a previous palette selection without letting old colors mask the import', () => {
  const legacy = {version:1,appearance:{accentColor:'#306A2A',backgroundColor:'#F7FEFA'}};
  const prefs = desktopPrefs({desktop:{darkPalette:'jade',lightPalette:'sand',...importAppearance(JSON.stringify(legacy))}});
  assert.equal(prefs.darkPalette,'custom');
  assert.equal(paletteFor(prefs,false).paper,'#F7FEFA');
  assert.equal(prefs.theme,'system');
  assert.deepEqual(importAppearance(JSON.stringify({version:1,appearance:{fontSize:13}})),{fontSize:13});
  assert.throws(() => desktopPatch({darkPalette:'url()'}));
  for (const value of [{}, {accent:'invalid'}, { ...customColors(desktopDefaults,false),extra:1 },
    { ...customColors(desktopDefaults,false),foregroundColor:'red' }])
    assert.throws(() => desktopPatch({lightColors:value}));
});

test('the real settings store reads two styles and both custom palettes after restart without touching other fields', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-color-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const open = () => createPiSettings(dir, () => {}, {env:{},safeStorage:{
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => { throw Error('unexpected credential use'); },
    decryptStringAsync: async () => { throw Error('unexpected credential use'); },
  }});
  const store = open();
  const path = join(dir, 'pi-settings', 'preferences.json');
  try {
    await store.act({type:'settings',patch:{desktop:{theme:'system',fontSize:16,sendKey:'modEnter',backgroundColor:'#F1EEE8'}}});
    const before = readFileSync(path,'utf8');
    const prefs = desktopPrefs({desktop:store.desktop()});
    assert.equal(prefs.lightPalette,'custom');
    assert.equal(readFileSync(path,'utf8'),before);
    await store.act({type:'settings',patch:{desktop:editColors(prefs,true,'backgroundColor','#101919')}});
    await store.act({type:'settings',patch:{desktop:{lightPalette:'blue',darkPalette:'sand'}}});
  } finally { await store.close(); }
  const next=open();
  try {
    const prefs=desktopPrefs({desktop:next.desktop()});
    assert.equal(prefs.theme,'system');
    assert.equal(prefs.fontSize,16);
    assert.equal(prefs.sendKey,'modEnter');
    assert.equal(prefs.lightPalette,'blue');
    assert.equal(prefs.darkPalette,'sand');
    assert.equal(customColors(prefs,false).backgroundColor,'#F1EEE8');
    assert.equal(customColors(prefs,true).backgroundColor,'#101919');
    await next.act({type:'settings',patch:{desktop:{...themePatch('pine'),messageSize:18,messageLeading:1.9}}});
    await next.act({type:'settings',patch:{desktop:themePatch('night')}});
  } finally { await next.close(); }
  const reopened=open();
  try {
    const prefs=desktopPrefs({desktop:reopened.desktop()});
    assert.equal(prefs.theme,'dark');
    assert.equal(prefs.lightPalette,'pine');
    assert.equal(prefs.darkPalette,'night');
    assert.equal(prefs.messageSize,18);
    assert.equal(prefs.messageLeading,1.9);
    assert.equal(prefs.sendKey,'modEnter');
    assert.equal(customColors(prefs,true).backgroundColor,'#101919');
    assert.equal(customColors(prefs,false).backgroundColor,'#F1EEE8');
  } finally { await reopened.close(); }
});
