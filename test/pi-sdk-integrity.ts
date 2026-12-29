// Read-only. The npm lock pins archives. These checks cover their installed files too.
// To review a Pi upgrade, compare --inventory from two independent clean npm ci trees
// against the unpacked packages from the new lock. Never refresh from a build's output.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, readSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const installed: Record<string, string> = {
  'pi-agent-core': 'df78b0b6db31330f16ad5d6c82da7952b3212f8fea2bf9098109781a9be9dfbe',
  'pi-ai': 'ac5f2d451a143b83f60f93ac1347f696d977fc163aa438d3e67bbfc70a73750a',
  'pi-codemode': '92ca19ee34a7201d91b0fd0eccd6a12bdd951d71337143d066866c72bac2f909',
  'pi-coding-agent': '971bf316c47c4e1c221518d91c7dcb0a67bacf40250fff9aa1e5ea278dc749ce',
  'pi-mcp': 'c31db0f458c44e64e950ae83a5b103a51ba80fa1dacadfe853f2e432382ecfc5',
  'pi-schema': '13e131f84b0aaefea4fe02542adcc5fbb3c8c8fa531d05573dd1445d2a55f953',
  'pi-telemetry': 'c364f731f780af66b8ef1d6ac25d59d2937a1268ece4841eee62870f7b54eb7f',
  'pi-tui': '8f1176702b02d4104e31dee1a7dbfc06c7121b9bbf3ff20150ed76b5f795c368',
};

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

// SDK archives don't own npm's nested dependency layout, file modes or timestamps.
// For a same-tree before/after check instead include modes, directories and symlinks.
export function fingerprint(directory: string, scope: 'sdk' | 'dependencies') {
  const digest = createHash('sha256');
  const paths: string[] = [];
  function visit(parent: string) {
    for (const entry of readdirSync(join(directory, parent), { withFileTypes: true })) {
      if (scope === 'sdk' && !parent && entry.name === 'node_modules') continue;
      const path = parent + '/' + entry.name;
      if (entry.isDirectory()) visit(path);
      else if (scope === 'sdk' && !entry.isFile()) throw Error('Unexpected SDK file type: ' + path);
      if (scope === 'dependencies' || entry.isFile()) paths.push(path);
    }
  }
  visit('');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const path of paths.sort()) {
    const file = join(directory, path);
    digest.update(path).update('\0');
    if (scope === 'dependencies') {
      const stat = lstatSync(file);
      digest.update(String(stat.mode)).update('\0');
      if (stat.isDirectory()) continue;
      if (stat.isSymbolicLink()) {
        digest.update(readlinkSync(file)).update('\0');
        continue;
      }
      if (!stat.isFile()) throw Error('Unexpected dependency file type: ' + path);
    }
    const content = createHash('sha256');
    const fd = openSync(file, 'r');
    try {
      for (;;) {
        const bytes = readSync(fd, buffer);
        if (!bytes) break;
        content.update(buffer.subarray(0, bytes));
      }
    } finally {
      closeSync(fd);
    }
    digest.update(content.digest());
  }
  return { entries: paths.length, sha256: digest.digest('hex') };
}

export function integrity(root: string) {
  const pkg = readJson(join(root, 'package.json'));
  const lock = readJson(join(root, 'package-lock.json')).packages;
  const patches: string[] = [];
  const sdk: Record<string, ReturnType<typeof fingerprint>> = {};
  const changed: string[] = [];
  const archives: [string, string][] = [];
  for (const name of ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent']) {
    if (pkg.dependencies[name] !== '1.11.0' || lock[''].dependencies[name] !== pkg.dependencies[name])
      changed.push(name + ' (direct dependency)');
  }
  for (const [name, command] of Object.entries<string>(pkg.scripts)) {
    if (/^(?:preinstall|install|postinstall|prepare)$/.test(name) || /\b(?:patch-package|git\s+apply|patch)\b/.test(command))
      patches.push('package.json scripts.' + name);
  }
  for (const dir of ['patches', '.yarn/patches']) {
    if (existsSync(join(root, dir))) {
      for (const file of readdirSync(join(root, dir))) patches.push(dir + '/' + file);
    }
  }
  if (pkg.pnpm?.patchedDependencies || pkg.patchedDependencies) patches.push('patchedDependencies');
  for (const path of Object.keys(lock).sort()) {
    if (!/(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path)) continue;
    const name = basename(path);
    const id = '@earendil-works/' + name;
    const pin = lock[path];
    archives.push([name, pin.integrity]);
    const directory = join(root, path);
    if (!lstatSync(directory).isDirectory()) throw Error('Expected SDK directory: ' + path);
    const info = readJson(join(directory, 'package.json'));
    const direct = pkg.dependencies[id];
    if (pin.version !== '1.11.0' || pin.version !== info.version || id !== info.name ||
      pin.resolved !== 'https://registry.npmjs.org/' + id + '/-/' + name + '-' + pin.version + '.tgz' ||
      !pin.integrity?.startsWith('sha512-') || (direct && direct !== pin.version))
      changed.push(path + ' (identity or lock)');
    sdk[path] = fingerprint(directory, 'sdk');
    if (sdk[path].sha256 !== installed[name]) changed.push(path + ' (contents)');
  }
  for (const name of Object.keys(installed)) {
    if (!Object.keys(sdk).some(path => basename(path) === name)) changed.push(name + ' (absent)');
  }
  // Pin only the reviewed npm archive identities, independently of package placement.
  const pins = createHash('sha256').update(JSON.stringify(archives.sort())).digest('hex');
  if (pins !== '57cc6c97322767ad61611fdfcc6d3a281fad1072edaef86a3d97a6bd3cb87518')
    changed.push('Pi archive integrity in package-lock.json');
  return { patches, sdk, changed };
}

if (process.argv[1] === import.meta.filename) {
  const root = resolve(import.meta.dirname, '..');
  // Redirect stdout outside the checkout and compare before/after the build with cmp.
  const report = process.argv[2] === '--dependencies'
    ? fingerprint(join(root, 'node_modules'), 'dependencies')
    : integrity(root);
  console.log(JSON.stringify(report, null, 2));
}
