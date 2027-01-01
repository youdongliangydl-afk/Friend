import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { packageIdentity, parsePackageOptions } from './pi-package-config.mjs';
import {
  copyLicenses,
  copyRuntime,
  externalPackages,
  runtimeClosure,
  sha256,
  verifySource,
} from './pi-runtime.mjs';
import { signAdHoc, signBundle } from './pi-sign.mjs';

if (process.platform !== 'darwin') throw new Error('Friend currently packages for macOS.');
const root = resolve(import.meta.dirname, '..');
const options = parsePackageOptions(process.argv.slice(2));
const candidate = options.candidate !== undefined;
const { productName: product, bundleId } = packageIdentity(options.candidate);
const out = options.out ? resolve(options.out) : join(root, 'out-pi');
const computerName = product + ' Computer Use';
const computerId = bundleId + '.computer-use';
const entry = computerName + '.app';
const candidateDestination = join(out, `${product}-darwin-${process.arch}`);
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (candidate) {
  try {
    await lstat(candidateDestination);
    throw new Error('Candidate already exists: ' + candidateDestination);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
await mkdir(out, { recursive: true });
const work = await mkdtemp(join(out, '.package-'));
const staging = join(work, 'app-stage');
const output = join(work, 'packager');
try {
  if (candidate) {
    const temp = join(work, 'tmp');
    await mkdir(temp);
    execFileSync(process.execPath, [
      join(root, 'scripts/pi-build.mjs'), '--candidate', options.candidate, '--work', work,
    ], {
      cwd: root,
      env: { ...process.env, TMPDIR: temp, GIT_OPTIONAL_LOCKS: '0' },
      stdio: 'inherit',
    });
    console.log(`${product}: candidate signing mode ${options.sign}`);
  }
  const signing = candidate ? { mode: options.sign, work } : {};
  const dist = join(candidate ? work : root, 'dist-pi');
  const build = JSON.parse(await readFile(join(dist, 'build-info.json'), 'utf8'));
  if (build.productName !== product || (candidate && build.bundleId !== bundleId)) {
    throw new Error('Pi build manifest does not match the requested package identity.');
  }
  await verifySource(root, build);
  const closure = await runtimeClosure(root, externalPackages(build));
  console.log(`${product}: packaging ${closure.size} runtime packages (source SHA-256 ${build.sourceSha256})`);
  for (const name of [
    'main.cjs',
    'preload.cjs',
    'worker.mjs',
    'capability-worker.mjs',
    'voice-worker.mjs',
    'delivery-pdf-worker.mjs',
    'launch.node',
    'doro-window',
    'Freefall-LICENSE.txt',
    'doro-voice',
    'doro-ocr',
    'openai-completions.mjs',
    'renderer.js',
    'renderer.css',
    'index.html',
    'friend.svg',
  ]) {
    if (!Object.hasOwn(build.files, name)) throw new Error('Missing Pi build file in manifest: ' + name);
  }
  for (const [name, hash] of Object.entries(build.files)) {
    const bytes = await readFile(join(dist, name));
    if (sha256(bytes) !== hash)
      throw new Error('Pi build file changed: ' + name + '. Rebuild before packaging.');
    const destination = join(staging, 'dist-pi', name);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes, {
      mode: name === 'doro-voice' || name === 'doro-window' || name === 'doro-ocr' ? 0o755 : 0o644,
    });
  }
  // LaunchServices gives computer control a distinct, stable permission identity.
  const distStage = join(staging, 'dist-pi'),
    app = join(distStage, entry),
    contents = join(app, 'Contents');
  await mkdir(join(contents, 'MacOS'), { recursive: true });
  await mkdir(join(contents, 'Resources'), { recursive: true });
  await rename(join(distStage, 'doro-window'), join(contents, 'MacOS', 'FriendComputerUse'));
  await cp(join(root, 'build/icon.icns'), join(contents, 'Resources', 'ComputerUse.icns'));
  await writeFile(
    join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${computerId}</string>
    <key>CFBundleExecutable</key><string>FriendComputerUse</string>
    <key>CFBundleName</key><string>${computerName}</string>
    <key>CFBundleDisplayName</key><string>${computerName}</string>
    <key>CFBundleIconFile</key><string>ComputerUse.icns</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundleShortVersionString</key><string>${manifest.version}</string>
    <key>LSUIElement</key><true/>
    <key>LSMinimumSystemVersion</key><string>14.0</string>
    </dict></plist>`,
  );
  await signBundle(app, { ...signing, computer: true, identifier: computerId });
  delete build.files['doro-window'];
  for (const file of [
    'MacOS/FriendComputerUse',
    'Resources/ComputerUse.icns',
    'Info.plist',
    '_CodeSignature/CodeResources',
  ]) {
    build.files[entry + '/Contents/' + file] = sha256(await readFile(join(contents, file)));
  }
  // Both the release and isolated candidates need a verifiable identity.
  build.bundleId = bundleId;
  build.signingMode = signing.mode ?? 'local-certificate';
  // Unlike Swift helpers, the addon has no embedded Info.plist. Seal it under
  // the actual bundle identity for both builds before freezing file hashes.
  for (const name of ['launch.node', ...(candidate ? ['doro-voice', 'doro-ocr'] : [])]) {
    const file = join(distStage, name);
    const identifier = bundleId + '.' + name;
    signAdHoc(file, identifier);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R', `=identifier "${identifier}"`, file]);
    build.files[name] = sha256(await readFile(file));
  }
  build.runtimePackages = Object.fromEntries(
    [...closure].map(([location, info]) => [location, info.version]),
  );
  await writeFile(join(staging, 'dist-pi', 'build-info.json'), JSON.stringify(build, null, 2));
  await copyRuntime(root, staging, closure);
  await copyLicenses(root, staging, build, closure);
  console.log('Friend: runtime files and licenses staged');
  await writeFile(
    join(staging, 'package.json'),
    JSON.stringify(
      {
        name: candidate ? product.toLowerCase() : manifest.name,
        productName: product,
        version: manifest.version,
        main: 'dist-pi/main.cjs',
        type: 'module',
      },
      null,
      2,
    ),
  );
  const electronVersion = manifest.devDependencies.electron;
  {
    // Reuse the npm-installed Electron without fetching or modifying the source distribution.
    const electron = join(root, 'node_modules', 'electron', 'dist');
    if ((await readFile(join(electron, 'version'), 'utf8')).trim() !== electronVersion) {
      throw new Error('Installed Electron must match the version pinned in package.json.');
    }
    execFileSync('/usr/bin/zip', [
      '-0qry', join(work, `electron-v${electronVersion}-darwin-${process.arch}.zip`),
      'Electron.app', 'LICENSE', 'LICENSES.chromium.html', 'version',
    ], { cwd: electron, stdio: 'inherit' });
  }
  const bundles = await packager({
    dir: staging,
    out: output,
    name: product,
    executableName: product,
    platform: 'darwin',
    arch: process.arch,
    appBundleId: bundleId,
    electronVersion,
    appVersion: manifest.version,
    appCategoryType: 'public.app-category.developer-tools',
    icon: join(root, 'build/icon.icns'),
    asar: false,
    prune: false,
    overwrite: true,
    electronZipDir: work,
    tmpdir: work,
  });
  if (bundles.length !== 1) throw new Error('Expected exactly one macOS package from Electron Packager.');
  for (const directory of bundles) {
    const path = join(directory, product + '.app');
    const resources = join(path, 'Contents', 'Resources', 'app');
    execFileSync('/usr/bin/plutil', [
      '-replace',
      'CFBundleDisplayName',
      '-string',
      product,
      join(path, 'Contents', 'Info.plist'),
    ]);
    await cp(join(directory, 'LICENSES.chromium.html'), join(resources, 'licenses', 'Chromium.html'));
    await verifySource(root, build);
    for (const [key, description] of Object.entries({
      NSMicrophoneUsageDescription: '在你主动选择语音输入时录音，停止或取消后关闭麦克风。',
      NSAppleEventsUsageDescription: '仅按你选择的邮箱范围读取邮件，拟定草稿，并在你逐次核对发件人、收件人和正文后发送。',
    }))
      execFileSync('/usr/bin/plutil', [
        '-replace',
        key,
        '-string',
        description,
        join(path, 'Contents', 'Info.plist'),
      ]);
    await signBundle(path, { ...signing, identifier: bundleId });
    const computer = join(resources, 'dist-pi', entry);
    execFileSync('/usr/bin/codesign', [
      '--verify', '--deep', '--strict', '-R', `=identifier "${computerId}"`, computer,
    ]);
    for (const [name, digest] of Object.entries(build.files)) {
      if (sha256(await readFile(join(resources, 'dist-pi', name))) !== digest)
        throw Error('签名后文件变化 ' + name);
    }
    const destination = join(out, basename(directory));
    if (candidate) {
      // Reserve the destination exclusively and make the verified app visible last.
      await mkdir(destination, { mode: 0o700 });
      try {
        for (const name of await readdir(directory)) {
          if (name !== basename(path)) await rename(join(directory, name), join(destination, name));
        }
        await rename(path, join(destination, basename(path)));
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
      console.log(join(destination, product + '.app'));
      continue;
    }
    // Only replace a previous Pi package after the new candidate has passed signature verification.
    const backup = join(work, 'previous');
    let replaced = false;
    try {
      try {
        await rename(destination, backup);
        replaced = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await rename(directory, destination);
    } catch (error) {
      if (replaced) await rename(backup, destination);
      throw error;
    }
    console.log(join(destination, product + '.app'));
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
