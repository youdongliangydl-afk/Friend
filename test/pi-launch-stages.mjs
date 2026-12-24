// Measures main-process first-launch stages of a packaged Friend app.
// Usage: node test/pi-launch-stages.mjs /abs/path/to/FriendExecutable
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const stages = ['bootstrap', 'main', 'ready', 'window', 'created', 'show', 'dom', 'loaded'];
const prefix = 'FRIEND_STARTUP ';
const collectTimeout = 60_000;
const stopTimeout = 5_000;

function isolatedDirs() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-pi-launch-')));
  const dirs = {
    root,
    home: join(root, 'home'),
    data: join(root, 'data'),
    userData: join(root, 'chromium'),
    workspace: join(root, 'workspace'),
    xdgConfig: join(root, 'config'),
    xdgData: join(root, 'xdg-data'),
    piDir: join(root, 'pi'),
  };
  for (const [key, path] of Object.entries(dirs)) if (key !== 'root') mkdirSync(path);
  return dirs;
}

function isolatedEnv(dirs) {
  return {
    HOME: dirs.home,
    SHELL: '/bin/sh',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    TMPDIR: dirs.root,
    USER: 'friend-pi-test',
    LOGNAME: 'friend-pi-test',
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_DATA_HOME: dirs.xdgData,
    PI_CODING_AGENT_DIR: dirs.piDir,
    FRIEND_PI_DATA_DIR: dirs.data,
    FRIEND_DATA_DIR: dirs.data,
    FRIEND_ISOLATED_TEST: '1',
    FRIEND_PI_TIMING: '1',
  };
}

async function waitForStages(child, startedAt) {
  const msByStage = {};
  const input = createInterface({ input: child.stdout });
  const timer = setTimeout(() => input.close(), collectTimeout);
  try {
    for await (const line of input) {
      if (!line.startsWith(prefix)) continue;
      const { stage, at } = JSON.parse(line.slice(prefix.length));
      if (!stages.includes(stage) || !Number.isSafeInteger(at) || Object.hasOwn(msByStage, stage)) continue;
      msByStage[stage] = at - startedAt;
      if (Object.keys(msByStage).length === stages.length) return msByStage;
    }
    throw Error('启动事件缺失或超时');
  } finally {
    clearTimeout(timer);
    input.close();
  }
}
async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const finished = once(child, 'exit', { signal: AbortSignal.timeout(stopTimeout * 2) });
  const timer = setTimeout(() => child.kill('SIGKILL'), stopTimeout);
  try {
    child.kill('SIGTERM');
    await finished;
  } finally {
    clearTimeout(timer);
  }
}

function ordered(msByStage) {
  for (const stage of stages) {
    if (!Number.isFinite(msByStage[stage]) || msByStage[stage] < 0) throw Error(`缺少启动事件: ${stage}`);
  }
  const require = (before, after) => {
    if (msByStage[before] > msByStage[after]) throw Error(`启动顺序无效: ${before} > ${after}`);
  };
  require('bootstrap', 'main');
  require('main', 'ready');
  require('ready', 'window');
  require('window', 'created');
  require('created', 'show');
  require('created', 'dom');
  require('dom', 'loaded');
}

function safeReason(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string')
    return `无法启动进程: ${error.code}`;
  const message = error instanceof Error ? error.message : '启动失败';
  return /[/\\]/.test(message) ? '启动失败' : message;
}

async function launchOnce(executable) {
  const dirs = isolatedDirs();
  let child;
  try {
    const args = [
      '--use-mock-keychain',
      '--disable-background-networking',
      '--proxy-server=http://127.0.0.1:9',
      `--user-data-dir=${dirs.userData}`,
    ];
    const startedAt = Date.now();
    child = spawn(executable, args, {
      cwd: dirs.workspace,
      env: isolatedEnv(dirs),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await once(child, 'spawn');
    const msByStage = await waitForStages(child, startedAt);
    await stopChild(child);
    ordered(msByStage);
    return { msByStage, passed: true };
  } catch (error) {
    try {
      await stopChild(child);
    } catch {
      /* The spawned pid is the only process this script may signal. */
    }
    return { passed: false, error: safeReason(error) };
  } finally {
    rmSync(dirs.root, { recursive: true, force: true });
  }
}

async function main() {
  const executable = process.argv[2];
  if (!executable || !isAbsolute(executable)) throw Error('请提供安装包可执行文件的绝对路径');
  if (!process.env.FRIEND_PI_TEST_OUTPUT) throw Error('缺少 FRIEND_PI_TEST_OUTPUT');
  const outputDir = join(process.env.FRIEND_PI_TEST_OUTPUT, 'launch-stages');
  const { sourceSha256 } = JSON.parse(
    readFileSync(join(dirname(executable), '../Resources/app/dist-pi/build-info.json'), 'utf8'),
  );
  const samples = [];
  for (let index = 0; index < 2; index++) samples.push(await launchOnce(executable));
  const passed = samples.every((sample) => sample.passed);
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(
    join(outputDir, 'result.json'),
    JSON.stringify({ passed, sourceSha256, samples }, null, 2) + '\n',
  );
  if (!passed) {
    console.error('launch stages failed');
    process.exitCode = 1;
  }
}

await main();
