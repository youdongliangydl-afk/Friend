import { build, version as esbuildVersion } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildNativeLaunch } from './pi-launch-build.mjs';
import { packageIdentity } from './pi-package-config.mjs';
import {
  copyMacPty,
  sdkPackage,
  sha256,
  sourceInputs,
  sourceDigest,
  workerProviderExternal,
  workerSdkExternal,
} from './pi-runtime.mjs';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist-pi');
const { values: { candidate, work } } = parseArgs({
  options: { candidate: { type: 'string' }, work: { type: 'string' } },
});
if ((candidate === undefined) !== (work === undefined)) throw new Error('--candidate and --work are required together.');
const { productName, bundleId } = packageIdentity(candidate);
const buildDestination = work ? resolve(work, 'dist-pi') : dist;
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

const PROVIDER_PACKAGE = '@earendil-works/pi-ai';
const PROVIDER_ENTRY = '@earendil-works/pi-ai/api/openai-completions';
const PROVIDER_IMPORTERS = new Set(['src/pi/worker.ts', 'src/pi/model-config.ts']);
const TYPEBOX_SPECIFIERS = ['typebox', 'typebox/value'];
// Only the worker uses the official ESM bundle shipped with the pinned Pi SDK.
// Keep its directory and provider/native assets intact. Check both package identities
// and entry paths before replacing any import.
async function verifiedEntry(name, path, version = pkg.dependencies[name]) {
  const directory = join(root, 'node_modules', name);
  const info = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (info.name !== name || info.version !== version) {
    throw new Error(`Expected ${name}@${version}. Run npm ci.`);
  }
  if (!path.startsWith(directory + sep) || (await realpath(path)) !== path || !(await stat(path)).isFile()) {
    throw new Error(`Unexpected ${name} entry: ${path}`);
  }
  return path;
}
await verifiedEntry(sdkPackage, fileURLToPath(import.meta.resolve(sdkPackage)));
await verifiedEntry(sdkPackage, resolve(dist, workerSdkExternal));
const providerInput = await verifiedEntry(
  PROVIDER_PACKAGE,
  fileURLToPath(import.meta.resolve(PROVIDER_ENTRY)),
);
// The provider's own bare `openai` import is a transitive dependency. Verify its root ESM
// path and the exact lockfile version, passing only that version to verifiedEntry.
const pinnedPackages = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages;
const openaiVersion = pinnedPackages?.['node_modules/openai']?.version;
if (typeof openaiVersion !== 'string' || !openaiVersion) {
  throw new Error('Missing pinned openai version in package-lock.json.');
}
const openaiEntry = await verifiedEntry(
  'openai',
  fileURLToPath(import.meta.resolve('openai')),
  openaiVersion,
);
const typeboxInputs = new Map();
for (const name of TYPEBOX_SPECIFIERS) {
  typeboxInputs.set(name, await verifiedEntry('typebox', fileURLToPath(import.meta.resolve(name))));
}
// Bundle only statically imported public utilities in the worker. Resolution
// and version checks are local to this build, never changes to installed files.
// Keep the official agent runtime and dynamically loaded providers separate.
const staticUtilities = new Map();
for (const specifier of [PROVIDER_PACKAGE, PROVIDER_PACKAGE + '/utils/transcript',
    PROVIDER_PACKAGE + '/api/simple-options', 'diff']) {
  staticUtilities.set(specifier, await verifiedEntry(
    specifier === 'diff' ? 'diff' : PROVIDER_PACKAGE, fileURLToPath(import.meta.resolve(specifier)),
  ));
}
// The public pi-ai entry re-exports its validator. Resolve the pinned
// side-effect-free schema package for that importer so unused exports can be
// tree-shaken rather than forcing an external validator load at process start.
const sdkValidation = await verifiedEntry(
  PROVIDER_PACKAGE, fileURLToPath(import.meta.resolve(PROVIDER_PACKAGE + '/utils/validation')),
);
const schemaName = '@earendil-works/pi-schema';
const schemaVersion = pinnedPackages?.['node_modules/' + schemaName]?.version;
if (typeof schemaVersion !== 'string' || !schemaVersion) throw new Error('Missing pinned Pi schema dependency.');
const schemaInputs = new Map();
for (const specifier of [schemaName, schemaName + '/formats']) {
  schemaInputs.set(specifier, await verifiedEntry(schemaName, fileURLToPath(import.meta.resolve(specifier)), schemaVersion));
}
const workerImports = {
  name: 'friend-worker-imports',
  setup(build) {
    // Only direct Friend imports use the fast SDK bundle. Never rewrite the
    // imports of bundled dependencies or mix two copies of the agent runtime.
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, ({ importer, kind }) => {
      if (kind !== 'import-statement' || !importer.startsWith(join(root, 'src/pi') + sep)) {
        throw new Error(`Unexpected Pi SDK import from ${importer}`);
      }
      return { path: workerSdkExternal, external: true };
    });
    build.onResolve({ filter: /^@earendil-works\/pi-ai\/api\/openai-completions$/ }, ({ importer, kind }) =>
      kind === 'dynamic-import' && importer && PROVIDER_IMPORTERS.has(relative(root, resolve(root, importer)))
        ? { path: workerProviderExternal, external: true }
        : null,
    );
    build.onResolve({ filter: /^(?:@earendil-works\/pi-ai(?:\/utils\/transcript|\/api\/simple-options)?|diff)$/ }, ({ path, importer, kind }) => {
      if (kind !== 'import-statement' || !importer.startsWith(join(root, 'src') + sep)) return;
      const entry = staticUtilities.get(path);
      if (entry) return { path: entry };
    });
    build.onResolve({ filter: /^@earendil-works\/pi-schema(?:\/formats)?$/ }, ({ path, importer, kind }) =>
      kind === 'import-statement' && importer === sdkValidation ? { path: schemaInputs.get(path) } : null,
    );
    build.onResolve({ filter: /^typebox(?:\/value)?$/ }, ({ path, importer }) =>
      importer.startsWith(join(root, 'src') + sep) ? { path: typeboxInputs.get(path) } : null,
    );
  },
};
const providerImports = {
  name: 'friend-openai-provider-imports',
  setup(build) {
    // Bundle only the verified provider entry's exact bare `openai` import from the verified
    // root ESM. Its relative imports bundle normally; other bare packages stay external.
    build.onResolve({ filter: /^openai$/ }, ({ importer }) =>
      importer && resolve(root, importer) === providerInput ? { path: openaiEntry } : null,
    );
  },
};
try {
  await access(join(root, 'build/icon.icns'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  if (process.platform !== 'darwin')
    throw new Error(
      'Friend icon is missing. Restore build/icon.icns or generate it on macOS using node scripts/make-icon.mjs.',
    );
  await import('./make-icon.mjs');
}

// Packaged apps already get an executable helper from copyRuntime. A development
// run may need its own output copy, which stays outside the package manifest.
if (process.platform === 'darwin') {
  const pty = join(root, 'node_modules', 'node-pty');
  const helper = await verifiedEntry(
    'node-pty',
    join(pty, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper'),
  );
  if (!work && !((await stat(helper)).mode & 0o100)) await copyMacPty(pty, join(dist, 'dev-pty'));
}
// Snapshot every potential source file before invoking esbuild. Later retain the full
// Pi source and scripts, plus the actual imported source files outside src/pi.
const before = await sourceInputs(root, [], true);
const shared = {
  absWorkingDir: root,
  bundle: true,
  logLevel: 'warning',
  legalComments: 'eof',
  metafile: true,
  write: false,
  outdir: dist,
};
const runtime = {
  ...shared,
  platform: 'node',
  target: 'node24',
  define: { __FRIEND_PRODUCT_NAME__: JSON.stringify(productName) },
};
const [desktop, worker, provider, renderer, html, pdfText] = await Promise.all([
  build({
    ...runtime,
    format: 'cjs',
    define: { ...runtime.define, 'import.meta.url': 'undefined' },
    external: ['electron', 'node-pty', '@earendil-works/pi-ai', 'pdfjs-dist'],
    entryPoints: { main: 'src/pi/main.ts', preload: 'src/pi/preload.ts' },
    outExtension: { '.js': '.cjs' },
    // Log only during isolated startup timing in the Electron main process, never in preload.
    banner: {
      js: "if (typeof process !== 'undefined' && process.type === 'browser' && process.env.FRIEND_ISOLATED_TEST === '1' && process.env.FRIEND_PI_TIMING === '1' && process.env.FRIEND_PI_DATA_DIR) console.log('FRIEND_STARTUP ' + JSON.stringify({ stage: 'bootstrap', at: Date.now() }));",
    },
  }),
  build({
    ...runtime,
    format: 'esm',
    packages: 'external', // Pi's SDK loads WASM, native bindings, assets and providers from its installed packages.
    plugins: [workerImports],
    entryPoints: {
      worker: 'src/pi/worker.ts',
      'capability-worker': 'src/pi/capability-worker.ts',
      'voice-worker': 'src/pi/voice-worker.ts',
    },
    outExtension: { '.js': '.mjs' },
  }),
  build({
    ...runtime,
    format: 'esm',
    packages: 'external', // Keep other provider and SDK packages external; only openai is bundled.
    plugins: [providerImports],
    entryPoints: { 'openai-completions': providerInput },
    outExtension: { '.js': '.mjs' },
  }),
  build({
    ...shared,
    platform: 'browser',
    format: 'esm',
    splitting: true,
    // Flat, short, hashed chunk names load over file:// under the existing CSP.
    chunkNames: 'c-[hash]',
    target: 'chrome138',
    entryPoints: { renderer: 'src/pi/renderer/main.tsx' },
    define: {
      'process.env.NODE_ENV': '"production"',
      __FRIEND_VERSION__: JSON.stringify(pkg.version),
      __PI_VERSION__: JSON.stringify(pkg.dependencies[sdkPackage]),
    },
    jsx: 'automatic',
    minify: true,
    loader: {
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
    },
  }),
  readFile(join(root, 'src/pi/renderer/index.html')),
  build({
    ...runtime,
    format: 'esm',
    packages: 'external', // PDF.js stays installed as a runtime package for the text helper.
    entryPoints: { 'pdf-text': 'src/pi/pdf-text-worker.ts', 'delivery-pdf-worker': 'src/pi/delivery-pdf-worker.mjs' },
    outExtension: { '.js': '.mjs' },
  }),
]);

const workerExternals = new Set(
  Object.values(worker.metafile.outputs).flatMap((bundle) =>
    bundle.imports.filter((item) => item.external).map((item) => item.path),
  ),
);
for (const [output, bundle] of Object.entries(worker.metafile.outputs)) {
  const usesSdk = bundle.imports.some((item) => item.external && item.path === workerSdkExternal);
  if (usesSdk !== (resolve(root, output) === join(dist, 'worker.mjs'))) {
    throw new Error(`Only the Pi session worker must import ${sdkPackage} via its native bundle`);
  }
}
if (workerExternals.has(PROVIDER_ENTRY)) {
  throw new Error(`Pi worker must not externalize raw ${PROVIDER_ENTRY}`);
}
for (const importer of PROVIDER_IMPORTERS) {
  const imports = worker.metafile.inputs[importer]?.imports ?? [];
  if (
    !imports.some(
      (item) =>
        item.external === true && item.kind === 'dynamic-import' && item.path === workerProviderExternal,
    )
  ) {
    throw new Error(`${importer} does not lazily import ${workerProviderExternal}`);
  }
  if (
    imports.some(
      (item) =>
        item.external === true && item.path === workerProviderExternal && item.kind !== 'dynamic-import',
    )
  ) {
    throw new Error(`${importer} must not statically import ${workerProviderExternal}`);
  }
}
for (const specifier of TYPEBOX_SPECIFIERS) {
  if (workerExternals.has(specifier)) {
    throw new Error(`Friend ${specifier} import was not bundled into the Pi worker`);
  }
}

const providerOutputs = Object.entries(provider.metafile.outputs);
const providerInputs = new Set(Object.keys(provider.metafile.inputs).map((input) => resolve(root, input)));
if (
  providerOutputs.length !== 1 ||
  resolve(root, providerOutputs[0][0]) !== join(dist, 'openai-completions.mjs') ||
  resolve(root, providerOutputs[0][1].entryPoint ?? '') !== providerInput ||
  !providerInputs.has(providerInput) ||
  !providerInputs.has(openaiEntry)
) {
  throw new Error('Pi openai-completions provider build is incomplete');
}

const outputs = new Map([
  ['index.html', html],
  ['friend.svg', await readFile(join(root, 'build/icon.svg'))],
]);
const modules = {};
const inputNames = new Set();
for (const result of [desktop, worker, provider, renderer, pdfText]) {
  for (const input of Object.keys(result.metafile.inputs)) inputNames.add(input);
  for (const file of result.outputFiles) outputs.set(relative(dist, resolve(root, file.path)), file.contents);
  for (const [output, bundle] of Object.entries(result.metafile.outputs)) {
    modules[output] = {
      inputs: Object.keys(bundle.inputs).sort(),
      external: [...new Set(bundle.imports.filter((item) => item.external).map((item) => item.path))].sort(),
    };
  }
}

// Renderer metafile paths may be absolute or relative to absWorkingDir; normalize both
// against the real output bytes so static-import closure accounting is exact.
const rendererOutputBytes = new Map(
  renderer.outputFiles.map((file) => [resolve(root, file.path), file.contents.length]),
);
const rendererOutputs = new Map(
  Object.entries(renderer.metafile.outputs).map(([output, bundle]) => {
    const path = resolve(root, output);
    return [
      path,
      {
        bytes: rendererOutputBytes.get(path) ?? bundle.bytes,
        imports: bundle.imports,
        entryPoint: bundle.entryPoint,
      },
    ];
  }),
);
const totalRendererJs = [...rendererOutputs].reduce(
  (sum, [path, bundle]) => sum + (path.endsWith('.js') ? bundle.bytes : 0),
  0,
);
const rendererEntry = [...rendererOutputs].find(
  ([, bundle]) =>
    bundle.entryPoint && resolve(root, bundle.entryPoint) === resolve(root, 'src/pi/renderer/main.tsx'),
);
if (!rendererEntry) throw new Error('Missing renderer entry output in esbuild metafile');
let initialRendererJs = 0;
const rendererSeen = new Set();
const rendererPending = [rendererEntry[0]];
while (rendererPending.length) {
  const path = rendererPending.pop();
  if (rendererSeen.has(path)) continue;
  rendererSeen.add(path);
  const bundle = rendererOutputs.get(path);
  if (path.endsWith('.js')) initialRendererJs += bundle.bytes;
  for (const item of bundle.imports) {
    if (item.external || item.kind === 'dynamic-import') continue;
    const target = [resolve(root, item.path), resolve(dirname(path), item.path)].find((candidate) =>
      rendererOutputs.has(candidate),
    );
    if (target && target.endsWith('.js')) rendererPending.push(target);
  }
}
console.log(
  `Friend: renderer first-screen static JS ${initialRendererJs} bytes, all renderer JS ${totalRendererJs} bytes`,
);
const bundledInputs = [...inputNames].sort();
const sources = await sourceInputs(root, bundledInputs);
const actual = new Set(bundledInputs.map((input) => relative(root, resolve(root, input))));
const previousSources = Object.fromEntries(
  Object.entries(before).filter(
    ([name]) => !name.startsWith('src/') || name.startsWith('src/pi/') || actual.has(name),
  ),
);
const sourceSha256 = sourceDigest(sources);
if (sourceDigest(previousSources) !== sourceSha256) {
  throw new Error(
    'Pi source files changed during build or are outside the expected source directories. Please retry.',
  );
}
for (const name of [
  'main.cjs',
  'preload.cjs',
  'worker.mjs',
  'openai-completions.mjs',
  'renderer.js',
  'renderer.css',
  'index.html',
  'pdf-text.mjs',
]) {
  if (!outputs.has(name)) throw new Error('Missing Pi build output: ' + name);
}
let commit = null;
let dirty = null;
try {
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  commit = git(['rev-parse', '--verify', 'HEAD']);
  dirty = Boolean(git(['status', '--porcelain']));
} catch {
  // Building an unpacked source archive is supported.
}
const lockSha256 = sources['package-lock.json'];
// Native bridges ship with the signed app. They never invoke a compiler at runtime.
if (process.platform === 'darwin') {
  outputs.set('Freefall-LICENSE.txt', await readFile(join(root, 'src/pi/native/Freefall/LICENSE.txt')));
  const nativeTemp = await mkdtemp(join(tmpdir(), 'friend-native-'));
  try {
    outputs.set('launch.node', await buildNativeLaunch(root, nativeTemp, html));
    for (const target of ['Window', 'Voice','Ocr']) {
      const name = 'doro-' + target.toLowerCase();
      const binary = join(nativeTemp, name);
      const plist = join(nativeTemp, name + '.plist');
      await writeFile(
        plist,
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
          '<key>CFBundleIdentifier</key><string>' + bundleId + '.' +
          name +
          '</string>' +
          '<key>CFBundleName</key><string>' + productName + '</string>' +
          '<key>NSMicrophoneUsageDescription</key><string>在你开始语音输入后采集麦克风声音。</string>' +
          '</dict></plist>',
      );
      execFileSync(
        '/usr/bin/swiftc',
        [
          '-target',
          (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macosx14.0',
          '-swift-version',
          '5',
          ...(work ? ['-module-cache-path', join(nativeTemp, 'modules')] : []),
          '-parse-as-library',
          // Swift can embed source locations in runtime diagnostics.
          // Use checkout-relative sources while keeping linker inputs absolute.
          join('src/pi/native', target + '.swift'),
          ...(target !== 'Voice' ? ['src/pi/native/Recognize.swift'] : []),
          ...(target === 'Window'
            ? [
                'src/pi/native/Applications.swift',
                'src/pi/native/Messenger.swift',
                'src/pi/native/Computer.swift',
                'src/pi/native/Bridge.swift',
                'src/pi/native/Foreground.swift',
                'src/pi/native/CompanionSense.swift',
                'src/pi/native/Freefall/InputTap.swift',
                'src/pi/native/Freefall/Keys.swift',
                'src/pi/native/Freefall/Commands.swift',
                'src/pi/native/Freefall/Mapping.swift',
                'src/pi/native/Freefall/EventPlan.swift',
                'src/pi/native/Freefall/EventPoster.swift',
                'src/pi/native/Freefall/Drive.swift',
              ]
            : []),
          '-Xlinker',
          '-sectcreate',
          '-Xlinker',
          '__TEXT',
          '-Xlinker',
          '__info_plist',
          '-Xlinker',
          plist,
          '-o',
          binary,
        ],
        { cwd: root, stdio: 'inherit' },
      );
      const native = await readFile(binary);
      if (native.includes(Buffer.from(root + sep))) throw Error('Native build contains a local checkout path: ' + name);
      outputs.set(name, native);
    }
  } finally {
    await rm(nativeTemp, { recursive: true, force: true });
  }
}
const files = Object.fromEntries([...outputs].map(([name, bytes]) => [name, sha256(bytes)]));
const manifest = {
  productName,
  ...(candidate !== undefined ? { bundleId } : {}),
  commit,
  dirty,
  esbuildVersion,
  sourceSha256,
  lockSha256,
  sources,
  bundledInputs,
  files,
  modules,
};

// Keep the existing build usable until all new bundles have been compiled.
// The package step verifies every hash against the manifest published last.
await mkdir(buildDestination, { recursive: true });
async function publish(name, bytes) {
  const destination = join(buildDestination, name);
  const temp = destination + '.tmp-' + process.pid;
  await mkdir(dirname(destination), { recursive: true });
  try {
    await writeFile(temp, bytes);
    if (name === 'doro-voice' || name === 'doro-window' || name === 'doro-ocr') await chmod(temp, 0o755);
    await rename(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}
await Promise.all([...outputs].map(([name, bytes]) => publish(name, bytes)));
await publish('build-info.json', JSON.stringify(manifest, null, 2));
console.log(`Friend: built dist-pi (source SHA-256 ${sourceSha256})`);
