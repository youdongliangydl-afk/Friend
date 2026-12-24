import { profileDirectory } from './profile-location';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type VoiceAssetKey = 'model' | 'tokens' | 'vad';
export interface VoiceAssetSpec {
  file: string;
  size: number;
  sha256: string;
}
export type VoiceAssetSet = Record<VoiceAssetKey, VoiceAssetSpec>;

const assets: VoiceAssetSet = {
  model: {
    file: 'sensevoice-onnx/model.int8.onnx',
    size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  },
  tokens: {
    file: 'sensevoice-onnx/tokens.txt',
    size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  },
  vad: {
    file: 'silero/silero_vad.onnx',
    size: 1807522,
    sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
  },
};
const keys: VoiceAssetKey[] = ['model', 'tokens', 'vad'];

const friendRoot = () =>
  join(profileDirectory(join(homedir(), 'Library', 'Application Support')), 'Speech', 'SenseVoice-20240717');
const dshRoot = () => join(homedir(), '.dsh', 'speech-to-text', 'sensevoice', 'models');

// A selected directory may be flat (model.int8.onnx, tokens.txt, silero_vad.onnx)
// or any DSH folder level around the pinned sensevoice-onnx / silero layout.
const layouts: Array<(spec: VoiceAssetSpec) => string> = [
  (spec) => basename(spec.file),
  (spec) => spec.file,
  (spec) => join('models', spec.file),
  (spec) => join('sensevoice', 'models', spec.file),
  (spec) => join('speech-to-text', 'sensevoice', 'models', spec.file),
];

async function lstatMaybe(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

function within(base: string, path: string) {
  const rel = relative(base, path);
  return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

async function matches(path: string, spec: VoiceAssetSpec) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== spec.size) return false;
    const h = createHash('sha256');
    for await (const part of createReadStream(path)) h.update(part);
    return h.digest('hex') === spec.sha256;
  } catch {
    return false;
  }
}

async function safeFileUnder(base: string, path: string): Promise<'ok' | 'missing'> {
  if (!within(base, path)) throw Error('语音资源路径越界。');
  let current = base;
  const parts = relative(base, path).split(sep);
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i]);
    const stat = await lstatMaybe(current);
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) throw Error('语音资源路径不支持符号链接。');
    const last = i === parts.length - 1;
    if (last ? !stat.isFile() : !stat.isDirectory()) throw Error('语音资源路径格式无效。');
  }
  return 'ok';
}

async function safeDirectory(path: string): Promise<boolean> {
  const base = homedir();
  if (!within(base, path)) return false;
  const homeStat = await lstatMaybe(base);
  if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) return false;
  let current = base;
  for (const part of relative(base, path).split(sep)) {
    current = join(current, part);
    const stat = await lstatMaybe(current);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

async function ensureSafeDirectory(path: string) {
  const base = homedir();
  if (!within(base, path)) throw Error('语音资源路径越界。');
  const homeStat = await lstatMaybe(base);
  if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory())
    throw Error('语音资源安装目录无效。');
  let current = base;
  for (const part of relative(base, path).split(sep)) {
    current = join(current, part);
    let stat = await lstatMaybe(current);
    if (!stat) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      stat = await lstat(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('语音资源安装目录包含符号链接或无效路径。');
  }
}

async function locateSources(directory: string, specs: VoiceAssetSet) {
  if (typeof directory !== 'string' || !directory) throw Error('请选择有效的语音模型目录。');
  const base = resolve(directory);
  const baseStat = await lstatMaybe(base);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory())
    throw Error('请选择有效的语音模型目录。');
  for (const layout of layouts) {
    const sources = keys.map((key) => ({
      spec: specs[key],
      path: join(base, layout(specs[key])),
    }));
    let complete = true;
    for (const source of sources) {
      if (!within(base, source.path) || !(await lstatMaybe(source.path))) {
        complete = false;
        break;
      }
    }
    if (complete) return { base, sources };
  }
  throw Error('缺少本机 SenseVoice 模型或资源校验失败，请安装语音模型。');
}

/** 从用户选择的目录校验并原子安装指定资源集。 */
export async function installVoiceAssetsInto(
  directory: string,
  specs: VoiceAssetSet,
  root: string,
): Promise<void> {
  const { base, sources } = await locateSources(directory, specs);
  await Promise.all(
    sources.map(async ({ spec, path }) => {
      if ((await safeFileUnder(base, path)) !== 'ok')
        throw Error('缺少本机 SenseVoice 模型或资源校验失败，请安装语音模型。');
      if (!(await matches(path, spec))) throw Error('语音资源校验失败，请重新选择完整的模型目录。');
    }),
  );

  await ensureSafeDirectory(root);
  const plan = sources.map(({ spec, path }) => {
    const target = join(root, spec.file);
    if (!within(root, target)) throw Error('语音资源路径越界。');
    return { spec, path, target };
  });
  for (const { spec, target } of plan) {
    await ensureSafeDirectory(join(root, dirname(spec.file)));
    const stat = await lstatMaybe(target);
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw Error('语音资源安装路径无效。');
  }

  const staging = join(root, '.staging-' + randomUUID());
  await mkdir(staging, { mode: 0o700 });
  try {
    const staged = plan.map((item) => ({ ...item, staged: join(staging, item.spec.file) }));
    for (const item of staged) {
      await mkdir(dirname(item.staged), { recursive: true, mode: 0o700 });
      await copyFile(item.path, item.staged);
      if (!(await matches(item.staged, item.spec))) throw Error('语音资源校验失败。');
    }
    for (const item of staged) await rename(item.staged, item.target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** 检查指定目录中是否完整安装了校验通过的资源集。 */
export async function voiceAssetsInstalled(root: string, specs: VoiceAssetSet): Promise<boolean> {
  try {
    if (!(await safeDirectory(root))) return false;
    for (const key of keys) {
      const spec = specs[key];
      const target = join(root, spec.file);
      if (!within(root, target)) return false;
      if ((await safeFileUnder(root, target)) !== 'ok') return false;
      if (!(await matches(target, spec))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function installVoiceAssets(directory: string): Promise<void> {
  await installVoiceAssetsInto(directory, assets, friendRoot());
}

export async function voiceAssetsReady(): Promise<boolean> {
  return voiceAssetsInstalled(friendRoot(), assets);
}

async function validAt(base: string, path: string, spec: VoiceAssetSpec) {
  try {
    if ((await safeFileUnder(base, path)) !== 'ok') return false;
    return await matches(path, spec);
  } catch {
    return false;
  }
}

export async function getVoiceAssets() {
  const root = friendRoot();
  const install = async (spec: VoiceAssetSpec) => {
    const target = join(root, spec.file);
    if (await validAt(root, target, spec)) return target;
    // Import only the three pinned public model resources, never account or session data.
    const cached = join(dshRoot(), spec.file);
    if (!(await validAt(homedir(), cached, spec)))
      throw Error('缺少本机 SenseVoice 模型或资源校验失败，请安装语音模型。');
    await ensureSafeDirectory(join(root, dirname(spec.file)));
    const staging = target + '.' + randomUUID();
    try {
      await copyFile(cached, staging);
      if (!(await matches(staging, spec))) throw Error('语音资源校验失败');
      await rename(staging, target);
    } finally {
      await rm(staging, { force: true });
    }
    return target;
  };
  const [model, tokens, vad] = await Promise.all([
    install(assets.model),
    install(assets.tokens),
    install(assets.vad),
  ]);
  return { model, tokens, vad };
}
