import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { supplyInputs } from '../src/pi/supply-files';

const roots: string[] = [];
const mk = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'sf-'))); roots.push(d); return d; };
const write = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const pair = () => { const ws = mk(), ext = mk(); mkdirSync(join(ws, 'assets')); return { ws, ext }; };
const ok = () => true;
after(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));
test('copies selected same-named attachment into missing path in existing dir', () => {
  const { ws, ext } = pair();
  const src = join(ext, 'logo.png');
  write(src, 'logo');
  supplyInputs(ws, ['assets/logo.png'], [src], ok, ok);
  assert.equal(readFileSync(join(ws, 'assets/logo.png'), 'utf8'), 'logo');
});
test('rejects mismatched names and unselected files without residue', () => {
  const { ws, ext } = pair();
  const other = join(ext, 'other.png');
  write(other, 'x');
  assert.throws(() => supplyInputs(ws, ['assets/logo.png'], [other], ok, ok));
  assert.equal(existsSync(join(ws, 'assets/logo.png')), false);
  const logo = join(ext, 'logo.png');
  write(logo, 'x');
  assert.throws(() => supplyInputs(ws, ['assets/logo.png'], [logo], () => false, ok));
  assert.equal(existsSync(join(ws, 'assets/logo.png')), false);
});
test('rejects symlink sources and dot-directory targets', () => {
  const { ws, ext } = pair();
  const real = join(ext, 'real.png');
  write(real, 'x');
  const link = join(ext, 'logo.png');
  symlinkSync(real, link);
  assert.throws(() => supplyInputs(ws, ['assets/logo.png'], [link], ok, ok));
  assert.equal(existsSync(join(ws, 'assets/logo.png')), false);
  const src = join(ext, 'logo2.png');
  write(src, 'x');
  mkdirSync(join(ws, '.hidden'));
  assert.throws(() => supplyInputs(ws, ['.hidden/logo2.png'], [src], ok, ok));
  assert.equal(existsSync(join(ws, '.hidden/logo2.png')), false);
});
test('rejects overwrite and same-name ambiguity', () => {
  const { ws, ext } = pair();
  const target = join(ws, 'assets/logo.png');
  write(target, 'original');
  const src = join(ext, 'logo.png');
  write(src, 'new');
  assert.throws(() => supplyInputs(ws, ['assets/logo.png'], [src], ok, ok));
  assert.equal(readFileSync(target, 'utf8'), 'original');
  const ext2 = mk(), a = join(ext, 'icon.png'), b = join(ext2, 'icon.png');
  write(a, 'a'); write(b, 'b');
  assert.throws(() => supplyInputs(ws, ['assets/icon.png'], [a, b], ok, ok));
  assert.equal(existsSync(join(ws, 'assets/icon.png')), false);
});
test('rolls back on failure and enforces 1..8 count', () => {
  const { ws, ext } = pair();
  const a = join(ext, 'a.png'), b = join(ext, 'b.png');
  write(a, 'a'); write(b, 'b');
  assert.throws(() => supplyInputs(ws, ['assets/a.png', 'assets/c.png'], [a, b], ok, ok));
  assert.equal(existsSync(join(ws, 'assets/a.png')), false);
  assert.throws(() => supplyInputs(ws, [], [], ok, ok));
  const nine = Array.from({ length: 9 }, (_, i) => `f${i}.png`);
  const srcs = nine.map((n) => join(ext, n));
  srcs.forEach((p) => write(p, 'x'));
  assert.throws(() => supplyInputs(ws, nine.map((n) => `assets/${n}`), srcs, ok, ok));
});

test('revocation during batch keeps the sources and removes only this attempt', () => {
  const {ws,ext} = pair();
  const paths = ['a.bin','b.bin'].map(f => join(ext,f));
  const data = Buffer.from([0,255,4,8]);
  paths.forEach(p => writeFileSync(p,data));
  const names = ['assets/a.bin','assets/b.bin'];
  assert.throws(() => supplyInputs(ws,names,paths,ok,() => !existsSync(join(ws,names[0]))));
  assert.deepEqual(readdirSync(join(ws,'assets')),[]);
  supplyInputs(ws,names,paths,ok,ok);
  supplyInputs(ws,names,paths,ok,ok);
  for (const path of [...paths, ...names.map(n => join(ws,n))]) assert.deepEqual(readFileSync(path), data);
});
