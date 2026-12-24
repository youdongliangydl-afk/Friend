import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  copyLicenses,
  copyRuntime,
  externalPackages,
  runtimeClosure,
  sha256,
  verifySource,
} from './pi-runtime.mjs';
import { signBundle } from './pi-sign.mjs';

if (process.platform !== 'darwin') throw new Error('Friend currently packages for macOS.');
const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist-pi');
const out = join(root, 'out-pi');
const product = 'Friend';
const bundleId = 'dev.friend.desktop.pi';
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const build = JSON.parse(await readFile(join(dist, 'build-info.json'), 'utf8'));
await verifySource(root, build);
const closure = await runtimeClosure(root, externalPackages(build));
console.log(`Friend: packaging ${closure.size} runtime packages (source SHA-256 ${build.sourceSha256})`);
const staging = await mkdtemp(join(tmpdir(), 'friend-pi-package-'));
await mkdir(out, { recursive: true });
const output = await mkdtemp(join(out, '.candidate-'));
try {
  for (const name of [
    'main.cjs',
    'preload.cjs',
    'worker.mjs',
    'capability-worker.mjs',
    'voice-worker.mjs',
    'doro-window',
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
  const entry = 'Friend Computer Use.app';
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
    <key>CFBundleIdentifier</key><string>dev.friend.desktop.pi.computer-use</string>
    <key>CFBundleExecutable</key><string>FriendComputerUse</string>
    <key>CFBundleName</key><string>Friend Computer Use</string>
    <key>CFBundleDisplayName</key><string>Friend Computer Use</string>
    <key>CFBundleIconFile</key><string>ComputerUse.icns</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundleShortVersionString</key><string>${manifest.version}</string>
    <key>LSUIElement</key><true/>
    <key>LSMinimumSystemVersion</key><string>14.0</string>
    </dict></plist>`,
  );
  await signBundle(app, true);
  delete build.files['doro-window'];
  for (const file of [
    'MacOS/FriendComputerUse',
    'Resources/ComputerUse.icns',
    'Info.plist',
    '_CodeSignature/CodeResources',
  ]) {
    build.files[entry + '/Contents/' + file] = sha256(await readFile(join(contents, file)));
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
        name: manifest.name,
        productName: product,
        version: manifest.version,
        main: 'dist-pi/main.cjs',
        type: 'module',
      },
      null,
      2,
    ),
  );
  const bundles = await packager({
    dir: staging,
    out: output,
    name: product,
    executableName: product,
    platform: 'darwin',
    arch: process.arch,
    appBundleId: bundleId,
    electronVersion: manifest.devDependencies.electron,
    appVersion: manifest.version,
    appCategoryType: 'public.app-category.developer-tools',
    icon: join(root, 'build/icon.icns'),
    asar: false,
    prune: false,
    overwrite: true,
  });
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
      NSAppleEventsUsageDescription: '根据你在 Doro 的设置读取邮件摘要、系统日历或打开未发送的邮件草稿。',
    }))
      execFileSync('/usr/bin/plutil', [
        '-replace',
        key,
        '-string',
        description,
        join(path, 'Contents', 'Info.plist'),
      ]);
    await signBundle(path);
    const computer = join(resources, 'dist-pi', entry);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', computer]);
    for (const [name, digest] of Object.entries(build.files)) {
      if (sha256(await readFile(join(resources, 'dist-pi', name))) !== digest)
        throw Error('签名后文件变化 ' + name);
    }
    const destination = join(out, basename(directory));
    // Only replace a previous Pi package after the new candidate has passed signature verification.
    const backup = join(output, 'previous');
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
  await Promise.all([
    rm(staging, { recursive: true, force: true }),
    rm(output, { recursive: true, force: true }),
  ]);
}
