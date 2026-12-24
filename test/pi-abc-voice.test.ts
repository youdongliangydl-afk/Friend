import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installVoiceAssets,
  installVoiceAssetsInto,
  voiceAssetsInstalled,
  voiceAssetsReady,
  type VoiceAssetKey,
  type VoiceAssetSet,
} from '../src/pi/voice-assets';

const keys: VoiceAssetKey[] = ['model', 'tokens', 'vad'];
const rootAt = (home: string) =>
  join(home, 'Library', 'Application Support', 'Friend', 'Speech', 'SenseVoice-20240717');

function versionSpecs(version: string) {
  const files: Record<VoiceAssetKey, string> = {
    model: `model-content-${version}`,
    tokens: `tokens-content-${version}`,
    vad: `vad-content-${version}`,
  };
  const make = (file: string, content: string) => ({
    file,
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  });
  const specs: VoiceAssetSet = {
    model: make('sensevoice-onnx/model.int8.onnx', files.model),
    tokens: make('sensevoice-onnx/tokens.txt', files.tokens),
    vad: make('silero/silero_vad.onnx', files.vad),
  };
  return { specs, files };
}

async function writeFiles(
  dir: string,
  specs: VoiceAssetSet,
  files: Record<VoiceAssetKey, string>,
  layout: 'flat' | 'dsh',
  prefix = '',
) {
  await mkdir(dir, { recursive: true });
  for (const key of keys) {
    const rel = layout === 'flat' ? basename(specs[key].file) : join(prefix, specs[key].file);
    const path = join(dir, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, files[key]);
  }
}

describe('voice-assets', () => {
  let home: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    home = await mkdtemp(join(tmpdir(), 'friend-voice-test-'));
    process.env.HOME = home;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  async function installVersion(dir: string, version: string) {
    const plan = versionSpecs(version);
    await writeFiles(dir, plan.specs, plan.files, 'dsh');
    await installVoiceAssetsInto(dir, plan.specs, rootAt(home));
    return plan;
  }

  test('voiceAssetsReady 未安装时返回 false 且不写用户目录', async () => {
    assert.equal(await voiceAssetsReady(), false);
    await assert.rejects(lstat(join(home, 'Library')), { code: 'ENOENT' });
  });

  test('voiceAssetsReady 只检查 Friend 安装目录，不读取 DSH 缓存', async () => {
    const { specs, files } = versionSpecs('dsh-only');
    await writeFiles(join(home, '.dsh', 'speech-to-text', 'sensevoice', 'models'), specs, files, 'dsh');

    assert.equal(await voiceAssetsReady(), false);
    await assert.rejects(lstat(join(home, 'Library')), { code: 'ENOENT' });
  });

  test('installVoiceAssetsInto 安装校验通过的扁平目录', async () => {
    const { specs, files } = versionSpecs('flat');
    const source = join(home, 'flat');
    await writeFiles(source, specs, files, 'flat');
    const root = rootAt(home);

    await installVoiceAssetsInto(source, specs, root);

    for (const key of keys) {
      assert.equal(await readFile(join(root, specs[key].file), 'utf8'), files[key]);
    }
    assert.equal(await voiceAssetsInstalled(root, specs), true);
    assert.equal(
      (await readdir(root)).some((name) => name.startsWith('.staging-')),
      false,
    );
  });

  for (const [label, prefix] of [
    ['models 目录', ''],
    ['sensevoice 目录', 'models'],
    ['speech-to-text 目录', join('speech-to-text', 'sensevoice', 'models')],
  ])
    test('installVoiceAssetsInto 支持 DSH ' + label, async () => {
      const { specs, files } = versionSpecs('dsh');
      const source = join(home, 'dsh');
      await writeFiles(source, specs, files, 'dsh', prefix);
      const root = rootAt(home);

      await installVoiceAssetsInto(source, specs, root);

      assert.equal(await voiceAssetsInstalled(root, specs), true);
    });

  test('不完整目录不会损坏已安装的有效版本', async () => {
    const root = rootAt(home);
    const v1 = await installVersion(join(home, 'v1'), 'v1');
    const v2 = versionSpecs('v2');
    const source = join(home, 'incomplete');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'model.int8.onnx'), v2.files.model);
    await writeFile(join(source, 'tokens.txt'), v2.files.tokens);

    await assert.rejects(installVoiceAssetsInto(source, v2.specs, root), /缺少本机|语音资源/);
    assert.equal(await voiceAssetsInstalled(root, v1.specs), true);
    assert.equal(await readFile(join(root, v1.specs.model.file), 'utf8'), v1.files.model);
  });

  test('大小或签名不符时保留原有有效版本', async () => {
    const root = rootAt(home);
    const v1 = await installVersion(join(home, 'v1'), 'v1');
    const v2 = versionSpecs('v2');
    const source = join(home, 'bad-hash');
    await writeFiles(source, v2.specs, { ...v2.files, model: v2.files.model.replace(/.$/, 'X') }, 'flat');

    await assert.rejects(installVoiceAssetsInto(source, v2.specs, root), /语音资源校验失败/);
    assert.equal(await voiceAssetsInstalled(root, v1.specs), true);
  });

  test('有效新版本会原子替换旧版本且不残留暂存目录', async () => {
    const root = rootAt(home);
    const v1 = await installVersion(join(home, 'v1'), 'v1');
    const v2 = versionSpecs('v2');
    const source = join(home, 'v2');
    await writeFiles(source, v2.specs, v2.files, 'dsh');

    await installVoiceAssetsInto(source, v2.specs, root);

    assert.equal(await voiceAssetsInstalled(root, v2.specs), true);
    assert.equal(await voiceAssetsInstalled(root, v1.specs), false);
    for (const key of keys) {
      assert.equal(await readFile(join(root, v2.specs[key].file), 'utf8'), v2.files[key]);
    }
    assert.equal(
      (await readdir(root)).some((name) => name.startsWith('.staging-')),
      false,
    );
  });

  test('拒绝来源文件或中间目录为符号链接', async () => {
    const { specs, files } = versionSpecs('link');
    const outside = join(home, 'outside');
    await writeFiles(outside, specs, files, 'flat');
    const root = rootAt(home);

    const fileLink = join(home, 'file-link');
    await writeFiles(fileLink, specs, files, 'flat');
    await rm(join(fileLink, 'model.int8.onnx'));
    await symlink(join(outside, 'model.int8.onnx'), join(fileLink, 'model.int8.onnx'));
    await assert.rejects(installVoiceAssetsInto(fileLink, specs, root), /不支持符号链接/);

    const dirLink = join(home, 'dir-link');
    await mkdir(join(dirLink, 'silero'), { recursive: true });
    await writeFile(join(dirLink, 'silero', 'silero_vad.onnx'), files.vad);
    await symlink(outside, join(dirLink, 'sensevoice-onnx'));
    await assert.rejects(installVoiceAssetsInto(dirLink, specs, root), /不支持符号链接/);

    const selectedLink = join(home, 'selected-link');
    await symlink(outside, selectedLink);
    await assert.rejects(installVoiceAssetsInto(selectedLink, specs, root), /请选择有效/);
    assert.equal(await voiceAssetsInstalled(root, specs), false);
  });

  test('拒绝把资源安装到用户目录之外', async () => {
    const { specs, files } = versionSpecs('escape');
    const source = join(home, 'escape');
    await writeFiles(source, specs, files, 'flat');
    const outsideRoot = join(home, '..', `friend-voice-outside-${process.pid}-${Date.now()}`);

    await assert.rejects(installVoiceAssetsInto(source, specs, outsideRoot), /越界/);
    await assert.rejects(lstat(outsideRoot), { code: 'ENOENT' });
  });

  test('目标文件为符号链接时不视为已安装', async () => {
    const root = rootAt(home);
    const v1 = await installVersion(join(home, 'v1'), 'v1');
    const copy = join(home, 'model-copy');
    await writeFile(copy, v1.files.model);
    await rm(join(root, v1.specs.model.file));
    await symlink(copy, join(root, v1.specs.model.file));

    assert.equal(await voiceAssetsInstalled(root, v1.specs), false);
  });

  test('installVoiceAssets 按钉死的大小与签名校验所选目录', async () => {
    const source = join(home, 'fake');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'model.int8.onnx'), 'fake-model');
    await writeFile(join(source, 'tokens.txt'), 'fake-tokens');
    await writeFile(join(source, 'silero_vad.onnx'), 'fake-vad');

    await assert.rejects(installVoiceAssets(source), /语音资源校验失败/);
    assert.equal(await voiceAssetsReady(), false);
    await assert.rejects(lstat(rootAt(home)), { code: 'ENOENT' });
  });
});
