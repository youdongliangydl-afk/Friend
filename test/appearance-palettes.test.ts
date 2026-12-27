import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appearanceValues, customColors, desktopDefaults, desktopPatch, desktopPrefs, editColors, exportAppearance, importAppearance } from '../src/pi/preferences';
import { createPiSettings } from '../src/pi/settings';
import { contrast, paletteFor, presets } from '../src/pi/renderer/appearance-palettes';

test('the new default keeps paper, panes, selection, composer and message backgrounds neutral', () => {
  const prefs = desktopPrefs();
  assert.equal(prefs.theme, 'system');
  for (const night of [false, true]) {
    const p = paletteFor(prefs, night);
    for (const c of [p.paper, p.panel, p.card, p.sidebar, p.surface, p.fill, p.accent, p.bubble]) {
      assert.equal(c.slice(1, 3), c.slice(3, 5));
      assert.equal(c.slice(3, 5), c.slice(5));
    }
    assert.equal(new Set(presets.map(name => paletteFor(prefs, night, name).sidebar)).size, 4);
    assert.equal(new Set(presets.map(name => paletteFor(prefs, night, name).bubble)).size, 4);
  }
});

test('all built-in palettes retain readable text, status cues, selections and action labels', () => {
  for (const name of presets) for (const dark of [true, false]) {
    const p = paletteFor(desktopDefaults, dark, name);
    for (const [ink, base] of [
      ['ink', 'paper'], ['ink', 'card'], ['ink', 'sidebar'], ['secondary', 'surface'],
      ['muted', 'surface'], ['muted', 'sidebar'], ['muted', 'accent'], ['brand', 'accent'],
      ['success', 'card'], ['danger','card'], ['info', 'surface'], ['warning', 'amber'],
      ['onAction', 'action'], ['onBubble', 'bubble'],
    ] as const) assert.ok(contrast(p[ink], p[base]) >= 4.5, [name, dark, ink, base].join(' / '));
    assert.notEqual(p.success, p.danger);
  }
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
  } finally { await next.close(); }
});
