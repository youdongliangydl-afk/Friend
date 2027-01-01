import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const { buildNativeLaunch, cupSource } = await import(new URL('../scripts/pi-launch-build.mjs', import.meta.url).href);
const html = await readFile(join(root, 'src/pi/renderer/index.html'), 'utf8');

test('the macOS cup follows the renderer artwork and rejects unsupported paths or missing drops', () => {
  const source = cupSource(html);
  assert.equal(source.match(/shape\(p,/g)?.length, 9);
  assert.equal(source.match(/CGPathAddEllipseInRect/g)?.length, 2);
  assert.match(source, /small = shape\(p,ink,nullptr,0\)/);
  assert.match(source, /tall = shape\(p,ink,nullptr,0\)/);
  assert.match(source, /CGPathMoveToPoint\(p,&svg,612,351\)/);
  assert.match(cupSource(html.replace('M612 351', 'M611 350')), /CGPathMoveToPoint\(p,&svg,611,350\)/);
  assert.throws(() => cupSource(html.replace('M612 351', 'm612 351')), /Unsupported launch SVG path/);
  assert.throws(() => cupSource(html.replace('splash-small', 'missing-drop')), /Unexpected launch SVG layers/);
  assert.throws(() => cupSource(html.replace('rotate(-13', 'rotate(-11')), /SVG transform/);
});

test('both bundle identities seal a loadable launch addon with distinct final bytes', {
  skip: process.platform !== 'darwin',
}, async () => {
  const { signAdHoc, signBundle } = await import(new URL('../scripts/pi-sign.mjs', import.meta.url).href);
  const { packageIdentity } = await import(new URL('../scripts/pi-package-config.mjs', import.meta.url).href);
  const temp = await mkdtemp(join(tmpdir(), 'friend-launch-package-'));
  try {
    const raw = await buildNativeLaunch(root, temp, html);
    const module = join(temp, 'launch.node');
    assert.deepEqual(await readFile(module), raw);
    assert.equal(execFileSync('/usr/bin/lipo', ['-archs', module], { encoding: 'utf8' }).trim(),
      process.arch === 'arm64' ? 'arm64' : 'x86_64');
    const ids = [packageIdentity('launch-test'), packageIdentity()].map(({ bundleId }) => bundleId + '.launch.node');
    let previous = raw;
    for (const [index, id] of ids.entries()) {
      const file = join(temp, index + '.node');
      await copyFile(module, file);
      signAdHoc(file, id);
      const verify = (expected: string) => spawnSync('/usr/bin/codesign',
        ['--verify', '--strict', '-R', `=identifier "${expected}"`, file]).status;
      assert.equal(verify(id), 0);
      assert.equal(verify(ids[1 - index]), 3);
      const signed = await readFile(file);
      assert.notDeepEqual(signed, previous);
      previous = signed;
      const ink = JSON.parse(execFileSync(process.execPath, [
        '-e', 'console.log(require(process.argv[1])("ink"))', file,
      ], { encoding: 'utf8' }));
      assert.equal(ink.glyphs, 6);
      assert.equal(ink.weight, 670);
      assert.deepEqual(await readFile(file), signed);
    }

    // An otherwise signed payload from another bundle must be rejected before
    // outer signing. Use isolated Mach-O copies for the two prebuild checks.
    const app = join(temp, 'Mismatch.app');
    const resources = join(app, 'Contents/Resources/app');
    const pty = join(resources, 'node_modules/node-pty/prebuilds/darwin-' + process.arch);
    const dist = join(resources, 'dist-pi');
    await mkdir(pty, { recursive: true });
    await mkdir(dist);
    for (const name of ['spawn-helper', 'pty.node']) await copyFile(join(temp, '0.node'), join(pty, name));
    const launch = join(dist, 'launch.node');
    await copyFile(join(temp, '1.node'), launch);
    await assert.rejects(signBundle(app, { mode: 'ad-hoc', identifier: packageIdentity('launch-test').bundleId }),
      { status: 3, message: /launch\.node/ });
    assert.deepEqual(await readFile(launch), previous);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
