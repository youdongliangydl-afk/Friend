import { isBuiltin } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Pi 1.11.0 publishes its fast ESM bundle without an exports subpath.
// Keep the single layout dependency here. Friend source imports the public API.
export const sdkPackage = '@earendil-works/pi-coding-agent';
export const workerSdkExternal = '../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js';
// The worker lazily loads the separately built openai-completions provider bundle beside it.
export const workerProviderExternal = './openai-completions.mjs';
const workerProviderFile = 'openai-completions.mjs';

const buildFiles = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'build/icon.svg',
  'build/icon.icns',
];

async function filesIn(root, directory) {
  return (await readdir(join(root, directory), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !path.split('/').some((part) => part.startsWith('.')));
}

export async function sourceInputs(root, bundledInputs, allSource = false) {
  const directories = [allSource ? 'src' : 'src/pi', 'scripts'];
  const names = new Set([
    ...buildFiles,
    ...(await Promise.all(directories.map((directory) => filesIn(root, directory)))).flat(),
  ]);
  for (const input of bundledInputs) {
    const path = relative(root, resolve(root, input));
    if (isAbsolute(path) || path === '..' || path.startsWith('../'))
      throw new Error('Build input outside Friend source: ' + input);
    if (!path.startsWith('node_modules/')) names.add(path);
  }
  const hashes = await Promise.all(
    [...names].sort().map(async (name) => [name, sha256(await readFile(join(root, name)))]),
  );
  return Object.fromEntries(hashes);
}

export function sourceDigest(inputs) {
  return sha256(JSON.stringify(Object.entries(inputs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

export async function verifySource(root, manifest) {
  if (
    !manifest.sourceSha256 ||
    !Array.isArray(manifest.bundledInputs) ||
    !manifest.sources ||
    sourceDigest(manifest.sources) !== manifest.sourceSha256 ||
    manifest.sources['package-lock.json'] !== manifest.lockSha256
  ) {
    throw new Error('Missing or invalid Pi source manifest. Run node scripts/pi-build.mjs.');
  }
  const current = await sourceInputs(root, manifest.bundledInputs);
  if (sourceDigest(current) !== manifest.sourceSha256) {
    const changed = [...new Set([...Object.keys(current), ...Object.keys(manifest.sources)])].filter(
      (name) => current[name] !== manifest.sources[name],
    );
    throw new Error(
      'Pi source changed since build: ' + changed.slice(0, 8).join(', ') + '. Rebuild before packaging.',
    );
  }
}

export function externalPackages(build) {
  const names = new Set();
  for (const [name, output] of Object.entries(build.modules)) {
    // Renderer imports are bundled; only Node/Electron outputs can require installed packages.
    if (!/\.(?:cjs|mjs)$/.test(name)) continue;
    if (name.endsWith('/voice-worker.mjs')) names.add('sherpa-onnx-node'); // Node-API module loaded with createRequire
    for (const specifier of output.external) {
      if (isBuiltin(specifier) || specifier === 'electron' || specifier.startsWith('electron/')) continue;
      if (specifier === workerSdkExternal) {
        // Only the worker's exact Pi bundle alias may be a relative external; map it back
        // to the package name so runtimeClosure still copies the official package.
        if (name !== 'dist-pi/worker.mjs') {
          throw new Error('Unexpected external Pi import: ' + specifier);
        }
        names.add(sdkPackage);
        continue;
      }
      if (specifier === workerProviderExternal) {
        // Only the worker's lazy load of the separately built provider may use this exact
        // relative external, and only when the checked bundle exists in the manifest.
        if (
          name !== 'dist-pi/worker.mjs' ||
          !build.files ||
          !Object.hasOwn(build.files, workerProviderFile)
        ) {
          throw new Error('Unexpected external Pi provider import: ' + specifier);
        }
        continue;
      }
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
        throw new Error('Unexpected external Pi import: ' + specifier);
      }
      const segments = specifier.split('/');
      names.add(segments.slice(0, specifier.startsWith('@') ? 2 : 1).join('/'));
    }
  }
  // Pi's external providers may still load typebox at runtime.
  names.add('typebox');
  return [...names].sort();
}

// Search the physical package locations npm uses for imports, including versioned
// nested installs. Resolve package.json directly so export-map restrictions are irrelevant.
function resolveDependency(root, importer, name) {
  let directory = importer;
  while (true) {
    if (basename(directory) !== 'node_modules') {
      const candidate = join(directory, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
    if (directory === root) return undefined;
    directory = dirname(directory);
  }
}

export async function runtimeClosure(root, names) {
  root = resolve(root);
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')).packages;
  const closure = new Map();
  async function visit(importer, name, optional = false) {
    const directory = resolveDependency(root, importer, name);
    if (!directory) {
      if (optional) return;
      throw new Error(`Missing Pi runtime dependency ${name} imported by ${relative(root, importer) || '.'}`);
    }
    const location = relative(root, directory);
    if (closure.has(location)) return;
    const info = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    if (!lock?.[location] || info.version !== lock[location].version) {
      throw new Error(`Runtime package ${location} does not match package-lock.json. Run npm ci.`);
    }
    closure.set(location, info);
    const dependencies = { ...info.peerDependencies, ...info.dependencies, ...info.optionalDependencies };
    for (const dependency of Object.keys(dependencies)) {
      const optional =
        Object.hasOwn(info.optionalDependencies ?? {}, dependency) ||
        (!Object.hasOwn(info.dependencies ?? {}, dependency) &&
          info.peerDependenciesMeta?.[dependency]?.optional);
      await visit(directory, dependency, optional);
    }
  }
  for (const name of names) await visit(root, name);
  return closure;
}

// Type-only declarations and their source maps are dead weight for Node/Electron.
// Real JavaScript/TypeScript code and unrelated maps (e.g. *.ts.map) must stay.
const prunedRuntimeFiles = [/\.d\.[cm]?ts$/, /\.(?:[cm]?js|d\.[cm]?ts)\.map$/];

function runtimePackageName(location) {
  const parts = location.split('/');
  return parts.slice(parts.lastIndexOf('node_modules') + 1).join('/');
}

function pruneRuntimePackage(location) {
  // The Pi SDK ships its own generated bundle and nested packages; keep it verbatim.
  if (location.includes('node_modules/@earendil-works/')) return false;
  const name = runtimePackageName(location);
  if (name === 'bowser' || name === 'node-pty' || name.startsWith('@earendil-works/')) return false;
  return true;
}

// node-pty finds its helper beside the native binding. Fix the executable bit
// on an output copy only, even when npm unpacked a non-executable helper.
export async function copyMacPty(source, target) {
  await mkdir(target, { recursive: true });
  const nativeTarget = 'darwin-' + process.arch;
  for (const name of ['package.json', 'LICENSE', 'lib', join('prebuilds', nativeTarget)]) {
    await cp(join(source, name), join(target, name), { recursive: true, dereference: true });
  }
  await chmod(join(target, 'prebuilds', nativeTarget, 'spawn-helper'), 0o755);
}

export async function copyRuntime(root, staging, closure) {
  for (const location of closure.keys()) {
    const source = join(root, location);
    const target = join(staging, location);
    if (location === 'node_modules/node-pty' && process.platform === 'darwin') {
      // The macOS prebuilt addon is N-API compatible with the Electron runtime.
      // Exclude other architectures and node-gyp sources from the application.
      await copyMacPty(source, target);
    } else {
      const prune = pruneRuntimePackage(location);
      await cp(source, target, {
        recursive: true,
        dereference: true,
        filter: (path) =>
          path !== join(source, 'node_modules') &&
          !(prune && prunedRuntimeFiles.some((pattern) => pattern.test(path))),
      });
    }
  }
}

export async function copyLicenses(root, staging, build, closure) {
  const licenses = join(staging, 'licenses');
  await mkdir(licenses, { recursive: true });
  const packageDirs = new Set(['node_modules/electron', ...closure.keys()]);
  for (const output of Object.values(build.modules)) {
    for (const input of output.inputs) {
      const matches = [...input.matchAll(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+/g)];
      const last = matches.at(-1);
      if (last) packageDirs.add(input.slice(0, last.index + last[0].length));
    }
  }
  for (const location of packageDirs) {
    const directory = join(root, location);
    const info = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    const notices = (await readdir(directory)).filter((name) =>
      /^(?:licen[sc]es?|copying|notice)(?:[.\-_]|$)/i.test(name),
    );
    const prefix = `${info.name.replaceAll('/', '-')}-${info.version}-`;
    if (notices.length) {
      for (const name of notices)
        await cp(join(directory, name), join(licenses, prefix + name), { recursive: true });
    } else {
      const declared = typeof info.license === 'string' ? info.license : info.license?.type;
      if (!declared) throw new Error('Missing license for ' + info.name);
      const repository = typeof info.repository === 'string' ? info.repository : (info.repository?.url ?? '');
      await writeFile(
        join(licenses, prefix + 'LICENSE.txt'),
        `${info.name} ${info.version}\nLicense: ${declared}\n${repository ? 'Repository: ' + repository + '\n' : ''}`,
      );
    }
  }
}
