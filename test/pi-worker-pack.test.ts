import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist-pi');
const sdkName = '@earendil-works/pi-coding-agent';
const sdkAlias = `../node_modules/${sdkName}/dist/bundle/index.js`;
const providerEntry = '@earendil-works/pi-ai/api/openai-completions';
const providerAlias = './openai-completions.mjs';
const sdkBundle = join(root, 'node_modules', ...sdkName.split('/'), 'dist', 'bundle', 'index.js');
const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const isRelative = (specifier: string) => specifier.startsWith('.') || specifier.startsWith('/');

test('the worker SDK bundle mirrors the public SDK export surface', async () => {
  const [sdk, bundled] = await Promise.all([import(sdkName), import(sdkBundle)]);
  const surface = (module: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(module).map(([name, value]) => [name, typeof value]));
  assert.deepEqual(surface(bundled), surface(sdk));
  assert.equal(bundled.CURRENT_SESSION_VERSION, sdk.CURRENT_SESSION_VERSION);
});

test('Pi worker pack references only the official SDK bundle', async () => {
  const [build, pkg, sdkPkg, typeboxPkg] = await Promise.all([
    readJson(join(dist, 'build-info.json')),
    readJson(join(root, 'package.json')),
    readJson(join(root, 'node_modules', ...sdkName.split('/'), 'package.json')),
    readJson(join(root, 'node_modules', 'typebox', 'package.json')),
  ]);
  assert.equal(sdkPkg.name, sdkName);
  assert.equal(sdkPkg.version, pkg.dependencies[sdkName]);
  assert.equal(typeboxPkg.name, 'typebox');
  assert.equal(typeboxPkg.version, pkg.dependencies.typebox);
  assert.ok((await readFile(sdkBundle, 'utf8')).length > 0, 'SDK native bundle must exist');

  assert.ok(build.modules['dist-pi/worker.mjs'], 'worker.mjs missing from build manifest');
  for (const [name, mod] of Object.entries<any>(build.modules)) {
    for (const specifier of mod.external ?? []) {
      if (!isRelative(specifier)) continue;
      assert.equal(name, 'dist-pi/worker.mjs', `relative external in ${name}: ${specifier}`);
      assert.ok(
        specifier === sdkAlias || specifier === providerAlias,
        `unexpected relative external in ${name}: ${specifier}`,
      );
    }
    if (name === 'dist-pi/worker.mjs') continue;
    for (const ref of [...(mod.external ?? []), ...(mod.inputs ?? [])])
      assert.ok(!String(ref).includes('dist/bundle/index.js'), `${name} references SDK bundle: ${ref}`);
  }
  const workerMod = build.modules['dist-pi/worker.mjs'];
  assert.ok(workerMod.external?.includes(sdkAlias), 'worker must import SDK via its native bundle');
  assert.ok(workerMod.external?.includes(providerAlias), 'worker must lazily load the provider bundle');
  assert.ok(
    !workerMod.external?.includes(providerEntry),
    'worker must not externalize the raw provider entry',
  );
  assert.ok(!workerMod.external?.some((s: string) => /^typebox(?:\/value)?$/.test(s)));

  const workerCode = await readFile(join(dist, 'worker.mjs'), 'utf8');
  assert.ok(workerMod.external?.includes('undici'), 'web and proxy transports must ship with the worker');
  assert.doesNotMatch(workerCode, /(?:from|import)\s*['"]undici['"]/, 'direct model sessions must not eagerly load Undici');
  assert.match(workerCode, /else if \(preloading\) \{[^]*?void import\(['"]undici['"]\)/,
    'preload the HTTP stack before a proxied first prompt, without receiving settings');
  assert.ok(workerCode.includes(sdkAlias), 'worker.mjs must import the relative SDK bundle');
  assert.equal(
    [...workerCode.matchAll(/import\(\s*['"]\.\/openai-completions\.mjs['"]\s*\)/g)].length,
    2,
    'worker.mjs must dynamically import the provider bundle twice',
  );
  assert.ok(
    !/(?:from|import)\s*['"]\.\/openai-completions\.mjs['"]/.test(workerCode),
    'provider bundle must only be loaded dynamically',
  );
  assert.ok(!/(?:from|import)\s*\(?\s*['"]@earendil-works\/pi-coding-agent['"]/.test(workerCode));
  assert.ok(
    !/(?:from|import)\s*\(?\s*['"]typebox(?:\/value)?['"]/.test(workerCode),
    'bare typebox import in worker',
  );
  assert.ok(
    workerMod.inputs.some((input: string) => input.includes('node_modules/typebox/')),
    'typebox missing from worker esbuild inputs',
  );

  const providerMod = build.modules['dist-pi/openai-completions.mjs'];
  assert.ok(providerMod, 'provider chunk missing from build manifest');
  const providerBytes = await readFile(join(dist, 'openai-completions.mjs'));
  assert.equal(
    build.files['openai-completions.mjs'],
    createHash('sha256').update(providerBytes).digest('hex'),
    'provider chunk hash must match dist-pi/openai-completions.mjs on disk',
  );
  assert.ok(
    providerMod.inputs.includes('node_modules/openai/index.mjs'),
    'provider chunk must bundle the verified openai ESM entry',
  );
  assert.ok(
    providerMod.inputs.includes('node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js'),
    'provider chunk must bundle the verified pi-ai provider entry',
  );
  assert.ok(!providerMod.external?.includes('openai'), 'provider chunk must not externalize openai');
  for (const ref of [...(providerMod.external ?? []), ...providerMod.inputs])
    assert.ok(
      !String(ref).includes('pi-coding-agent/dist/bundle'),
      `provider chunk must not load the native coding-agent bundle: ${ref}`,
    );

  const sessionSource = await readFile(join(root, 'src/pi/engine-session.ts'), 'utf8');
  const runtimeNames = new Set<string>();
  for (const [, clause] of sessionSource.matchAll(
    /import\s+(?!type\b)\{([^}]+)\}\s*from\s*['"]@earendil-works\/pi-coding-agent['"]/g,
  ))
    for (const part of clause.split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0];
      if (name && !name.startsWith('type ')) runtimeNames.add(name);
    }
  assert.ok(runtimeNames.size > 0, 'expected runtime SDK imports in engine-session.ts');
  const bundle = await import(sdkBundle);
  for (const name of runtimeNames)
    assert.ok(Object.hasOwn(bundle, name), `SDK bundle missing runtime export: ${name}`);
});

test('static utility build preserves native runtime and provider isolation', async () => {
  const build = await readJson(join(dist, 'build-info.json'));
  const worker = build.modules['dist-pi/worker.mjs'];
  assert(worker.external.includes(sdkAlias));
  assert(worker.external.includes(providerAlias));
  for (const name of ['diff','@earendil-works/pi-ai','@earendil-works/pi-ai/utils/transcript',
    '@earendil-works/pi-ai/api/simple-options','@earendil-works/pi-schema','@earendil-works/pi-schema/formats'])
    assert(!worker.external.includes(name),name);
  assert(worker.inputs.some((s: string) => s.startsWith('node_modules/diff/')));
  assert(worker.inputs.some((s: string) => s.endsWith('/pi-ai/dist/utils/transcript.js')));
  assert(!worker.inputs.some((s:string) => s.includes('/pi-coding-agent/')));
  for (const route of ['anthropic-messages','google-generative-ai','openai-responses'])
    assert(worker.external.includes('@earendil-works/pi-ai/api/'+route));
});
