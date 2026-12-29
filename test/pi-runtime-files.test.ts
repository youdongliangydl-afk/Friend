import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';

type ExternalBuild = {
  modules: Record<string, { external: string[] }>;
  files?: Record<string, unknown>;
};
const { copyMacPty, copyRuntime, externalPackages, workerSdkExternal, workerProviderExternal } = (await import(
  '../scripts/pi-runtime.mjs' as string
)) as {
  copyMacPty: (source: string, output: string) => Promise<void>;
  copyRuntime: (root: string, staging: string, closure: Map<string, unknown>) => Promise<void>;
  externalPackages: (build: ExternalBuild) => string[];
  workerSdkExternal: string;
  workerProviderExternal: string;
};

const externalBuild = (modules: Record<string, string[]>, files?: Record<string, unknown>) =>
  ({
    modules: Object.fromEntries(Object.entries(modules).map(([name, external]) => [name, { external }])),
    ...(files ? { files } : {}),
  }) satisfies ExternalBuild;
const providerFiles = { 'openai-completions.mjs': { size: 1 } };

async function fixture(files: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'friend-pi-runtime-files-'));
  const root = join(directory, 'root');
  const staging = join(directory, 'staging');
  await mkdir(staging, { recursive: true });
  for (const file of files) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `content of ${file}\n`);
  }
  return { directory, root, staging };
}

async function stagedFiles(staging: string) {
  return (await readdir(staging, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(staging, join(entry.parentPath, entry.name)).split('\\').join('/'))
    .sort();
}

const mockClosure = (locations: string[]) =>
  new Map(locations.map((location) => [location, { name: location, version: '1.0.0' }]));

test('a missing macOS helper execute bit is repaired only in the output copy', async () => {
  const native = 'prebuilds/darwin-' + process.arch;
  const helper = native + '/spawn-helper';
  const files = ['package.json', 'LICENSE', 'lib/index.js', helper, native + '/pty.node'];
  const data = await fixture(files);
  try {
    const original = join(data.root, helper);
    const copy = join(data.staging, helper);
    const mode = (await stat(original)).mode;
    assert.equal(mode & 0o111, 0);
    await copyMacPty(data.root, data.staging);
    assert.equal((await stat(original)).mode, mode);
    assert.equal((await stat(copy)).mode & 0o777, 0o755);
    assert.deepEqual(await readFile(copy), await readFile(original));
    assert.deepEqual(await stagedFiles(data.staging), files.sort());
  } finally {
    await rm(data.directory, { recursive: true, force: true });
  }
});

test('copyRuntime prunes only declaration files and maps for ordinary packages', async () => {
  const plain = 'node_modules/plain';
  const inner = `${plain}/node_modules/inner`;
  const files = [
    `${plain}/package.json`,
    `${plain}/LICENSE`,
    `${plain}/index.js`,
    `${plain}/index.ts`,
    `${plain}/index.d.ts`,
    `${plain}/index.d.cts`,
    `${plain}/index.d.mts`,
    `${plain}/index.js.map`,
    `${plain}/index.mjs.map`,
    `${plain}/index.cjs.map`,
    `${plain}/index.d.ts.map`,
    `${plain}/index.d.cts.map`,
    `${plain}/index.d.mts.map`,
    // Near-miss names must be preserved.
    `${plain}/index.ts.map`,
    `${plain}/index.d.tsx`,
    `${plain}/index.d.map`,
    `${plain}/index.js.map.txt`,
    `${plain}/index.d.mts.bak`,
    `${plain}/addon.node`,
    `${plain}/index.wasm`,
    `${plain}/nested/deep.d.cts`,
    `${plain}/nested/keep.mjs`,
    // Unlisted nested dependency must not be copied by the outer package.
    `${plain}/node_modules/unlisted/index.js`,
    `${inner}/package.json`,
    `${inner}/index.js`,
    `${inner}/index.d.ts`,
  ];
  const data = await fixture(files);
  try {
    await copyRuntime(data.root, data.staging, mockClosure([plain, inner]));
    assert.deepEqual(
      await stagedFiles(data.staging),
      [
        `${plain}/LICENSE`,
        `${plain}/addon.node`,
        `${plain}/index.d.map`,
        `${plain}/index.d.mts.bak`,
        `${plain}/index.d.tsx`,
        `${plain}/index.js`,
        `${plain}/index.js.map.txt`,
        `${plain}/index.ts`,
        `${plain}/index.ts.map`,
        `${plain}/index.wasm`,
        `${plain}/nested/keep.mjs`,
        `${inner}/index.js`,
        `${inner}/package.json`,
        `${plain}/package.json`,
      ].sort(),
    );
  } finally {
    await rm(data.directory, { recursive: true, force: true });
  }
});

test('copyRuntime keeps @earendil-works packages and nested packages under them intact', async () => {
  const sdk = 'node_modules/@earendil-works/pi-coding-agent';
  const nested = `${sdk}/node_modules/helper`;
  const wrapper = 'node_modules/wrapper';
  const scopedNested = `${wrapper}/node_modules/@earendil-works/extra`;
  const files = [
    `${sdk}/package.json`,
    `${sdk}/LICENSE`,
    `${sdk}/dist/bundle/index.js`,
    `${sdk}/dist/bundle/index.d.ts`,
    `${sdk}/dist/bundle/index.js.map`,
    `${sdk}/dist/bundle/index.d.mts.map`,
    `${nested}/package.json`,
    `${nested}/helper.js`,
    `${nested}/helper.d.ts`,
    `${nested}/helper.js.map`,
    `${wrapper}/package.json`,
    `${wrapper}/wrapper.js`,
    `${wrapper}/wrapper.d.ts`,
    `${wrapper}/wrapper.js.map`,
    `${scopedNested}/package.json`,
    `${scopedNested}/main.js`,
    `${scopedNested}/types.d.ts`,
    `${scopedNested}/main.js.map`,
  ];
  const data = await fixture(files);
  try {
    await copyRuntime(data.root, data.staging, mockClosure([sdk, nested, wrapper, scopedNested]));
    assert.deepEqual(
      await stagedFiles(data.staging),
      files
        .filter(
          (file) =>
            !file.startsWith(wrapper) || file.startsWith(scopedNested) || !/\.(?:d\.ts|js\.map)$/.test(file),
        )
        .sort(),
    );
  } finally {
    await rm(data.directory, { recursive: true, force: true });
  }
});

test('copyRuntime keeps bowser unchanged', async () => {
  const bowser = 'node_modules/bowser';
  const files = [
    `${bowser}/package.json`,
    `${bowser}/LICENSE`,
    `${bowser}/bowser.js`,
    `${bowser}/bowser.d.ts`,
    `${bowser}/bowser.js.map`,
    `${bowser}/bowser.d.mts.map`,
    `${bowser}/es5.js`,
  ];
  const data = await fixture(files);
  try {
    await copyRuntime(data.root, data.staging, mockClosure([bowser]));
    assert.deepEqual(await stagedFiles(data.staging), [...files].sort());
  } finally {
    await rm(data.directory, { recursive: true, force: true });
  }
});

test('externalPackages allows worker Pi externals and attributes ordinary packages', () => {
  const result = externalPackages(
    externalBuild(
      {
        'dist-pi/worker.mjs': [
          'node:fs',
          'fs/promises',
          'electron',
          'electron/main',
          workerSdkExternal,
          workerProviderExternal,
          'partial-json',
          '@scope/pkg/subpath',
        ],
        'dist-pi/other.mjs': ['node:path', 'partial-json'],
        'src/renderer.tsx': ['./openai-completions.mjs'],
      },
      providerFiles,
    ),
  );
  assert.deepEqual(result, ['@earendil-works/pi-coding-agent', '@scope/pkg', 'partial-json', 'typebox']);
});

test('externalPackages rejects misplaced or unbacked external Pi imports', () => {
  const providerError = /Unexpected external Pi provider import/;
  const importError = /Unexpected external Pi import/;
  const cases: [ExternalBuild, RegExp][] = [
    [externalBuild({ 'dist-pi/worker.mjs': [workerProviderExternal] }), providerError],
    [externalBuild({ 'dist-pi/worker.mjs': [workerProviderExternal] }, { 'other.mjs': {} }), providerError],
    [externalBuild({ 'dist-pi/other.mjs': [workerProviderExternal] }, providerFiles), providerError],
    [externalBuild({ 'dist-pi/other.mjs': [workerSdkExternal] }), importError],
    [externalBuild({ 'dist-pi/worker.mjs': ['./openai-completions.js'] }), importError],
    [externalBuild({ 'dist-pi/worker.mjs': ['./providers/openai-completions.mjs'] }), importError],
    [externalBuild({ 'dist-pi/worker.mjs': ['/abs/provider.mjs'] }), importError],
    [externalBuild({ 'dist-pi/worker.mjs': ['#internal'] }), importError],
  ];
  for (const [build, message] of cases) {
    assert.throws(() => externalPackages(build), message);
  }
});
