import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { parsePackageOptions, packageIdentity } from '../scripts/pi-package-config.mjs';

const args = ['--candidate', 'R4-run42-abc123', '--out', '/tmp/output', '--sign', 'ad-hoc'];

test('candidate identity separates the release and other candidates', () => {
  const candidate = packageIdentity('R4-run42-abc123');
  assert.deepEqual(candidate, {
    productName: 'Friend-Pi-r4-run42-abc123',
    bundleId: 'dev.friend.desktop.pi.candidate.r4-run42-abc123',
  });
  assert.deepEqual(packageIdentity(), { productName: 'Friend', bundleId: 'dev.friend.desktop.pi' });
  assert.notDeepEqual(candidate, packageIdentity('R4-run43-abc123'));
  assert.throws(() => packageIdentity('../Friend'));
  assert.throws(() => packageIdentity(''));
});

test('ad-hoc signing and an output both require an explicit candidate', () => {
  assert.deepEqual(parsePackageOptions([]), {});
  assert.deepEqual(parsePackageOptions(args), {
    candidate: 'R4-run42-abc123',
    out: '/tmp/output',
    sign: 'ad-hoc',
  });
  assert.throws(() => parsePackageOptions(args.slice(0, -2)));
  assert.throws(() => parsePackageOptions(['--sign', 'ad-hoc']));
  assert.throws(() => parsePackageOptions(['--out', '/tmp/output']));
});

test('candidate defaults to its private namespace and only accepts an explicit profile with its name', async () => {
  const { productName } = packageIdentity('R4-run42-abc123');
  const { outputFiles: [compiled] } = await build({
    stdin: { contents: "export * from './src/pi/profile-location';", resolveDir: process.cwd() },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    define: { __FRIEND_PRODUCT_NAME__: JSON.stringify(productName) },
  });
  const profile = await import('data:text/javascript;base64,' + Buffer.from(compiled.contents).toString('base64'));
  assert.equal(profile.profileDirectory('/support'), '/support/' + productName);
  assert.equal(profile.profileDirectory('/support', '/support/Friend'), '/support/' + productName);
  assert.equal(profile.profileDirectory('/support', '/fixture/' + productName), '/fixture/' + productName);
  assert.equal(profile.computerUseBundleName, productName + ' Computer Use.app');
});
