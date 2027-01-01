import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { ComputerStopUnknown, launchComputer, splitWatchReply } from './computer-launch';
import { computerUseBundleName } from './profile-location';
import { join } from 'node:path';
import type { VoiceAction } from './doro-mac-types';

type Payload = Record<string, unknown>;
const base =
  typeof __dirname === 'string' && __filename.endsWith('.cjs') ? __dirname : join(process.cwd(), 'dist-pi');
function helper(name: 'voice' | 'window', args: string[]) {
  if (process.platform !== 'darwin') throw Error('这项能力需要 macOS。');
  return spawn(join(base, 'doro-' + name), args, {
    shell: false,
    stdio: 'pipe',
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8', TMPDIR: process.env.TMPDIR },
  });
}
function reply(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  limit: number,
  maxBytes = 256 * 1024,
  onReady?: () => void,
  cooperative = false,
  confirmStopped = false,
) {
  return new Promise<Payload>((ok, fail) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const done = (result?: Payload, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (!result) {
        if (cooperative && child.exitCode === null) {
          // Let native code release an already pressed button before terminating.
          child.stdin.end();
          const reap = setTimeout(() => {
            child.kill('SIGKILL');
            if (confirmStopped) fail(new ComputerStopUnknown());
          }, 1500);
          reap.unref();
          child.once('close', code => {
            clearTimeout(reap);
            if (confirmStopped) fail(code === 0 ? Error(reason || '本次操作已停止。') : new ComputerStopUnknown());
          });
          if (confirmStopped) return;
        } else child.kill('SIGKILL');
        fail(Error(reason || 'Mac 操作未完成，请检查应用和系统权限。'));
      } else ok(result);
    };
    const abort = () => done(undefined, '本次操作已取消。');
    const timer = setTimeout(() => done(undefined, '操作超时，请先核对当前窗口。'), limit);
    child.stderr.resume();
    child.stdin.on('error', () => {
      /* exit handles closed pipe */
    });
    child.on('error', () => done());
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) done(undefined, '窗口信息过长，请缩小范围。');
      else if (onReady) {
        parts.push(chunk);
        const data = Buffer.concat(parts).toString('utf8');
        const rest = splitWatchReply(data, onReady);
        if (rest !== data) parts.splice(0, parts.length, Buffer.from(rest));
      } else parts.push(chunk);
    });
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) return done();
      try {
        const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!result || typeof result !== 'object' || Array.isArray(result)) return done();
        if (typeof result.error === 'string') return done(undefined, result.error.slice(0, 150));
        done(result);
      } catch {
        done();
      }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function nativeWindow(
  action:
    | 'status'
    | 'access'
    | 'inspect'
    | 'press'
    | 'setText'
    | 'apps'
    | 'companionSenseApps'
    | 'companionSenseStatus'
    | 'companionSenseCapture'
    | 'companionSenseWindows'
    | 'chatBadges'
    | 'wechatRead'
    | 'feishuRead'
    | 'chatWindows'
    | 'focus'
    | 'input'
    | 'watchInput'
    | 'waitForIdle'
    | 'freefallTarget'
    | 'ticketProbe'
    | 'ticketOpen'
    | 'noteInspect'
    | 'noteAppend'
    | 'startForeground'
    | 'foregroundInput'
    | 'inputAccess'
    | 'screenAccess'
    | 'screenshot',
  args: Payload,
  signal: AbortSignal,
  onReady?: () => void,
) {
  signal.throwIfAborted();
  const timeout = action === 'watchInput' || action === 'waitForIdle' ? 310000 :
    ['access', 'inputAccess', 'screenAccess'].includes(action) ? 20000 : 12000;
  const request = action === 'input' || action === 'foregroundInput' ? { ...args, action, inputAction: args.action } : { ...args, action };
  if (process.versions.electron && !process.defaultApp) {
    return launchComputer(
      join(base, computerUseBundleName),
      request,
      signal,
      timeout + 5000,
      onReady,
    );
  }
  const cooperative = ['foregroundInput', 'startForeground', 'noteAppend', 'screenshot', 'ticketOpen'].includes(action);
  const child = helper('window', []);
  const result = reply(
    child,
    signal,
    timeout,
    action === 'screenshot' ? 2100000 : undefined,
    onReady,
    cooperative,
    action === 'ticketOpen',
  );
  const line = JSON.stringify(request) + '\n';
  if (cooperative) child.stdin.write(line);
  else child.stdin.end(line);
  return result;
}

// The microphone helper only writes audio at stop, never during permission requests.
function collectPCM(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0,
      reason = '',
      settled = false;
    function done(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (error) {
        child.kill('SIGKILL');
        reject(error);
      } else resolve(Buffer.concat(chunks));
    }
    function cancel() {
      done(Error('语音输入已取消。'));
    }
    const timer = setTimeout(() => done(Error('录音超时，请重新开始。')), 380000);
    child.stdin.on('error', () => {});
    child.stderr.on('data', (part) => {
      if (reason.length < 250) reason += String(part);
    });
    child.on('error', () => done(Error('无法启动本机麦克风。')));
    child.stdout.on('data', (part: Buffer) => {
      size += part.length;
      if (size > 300 * 32000) done(Error('录音超过 5 分钟。'));
      else chunks.push(part);
    });
    child.once('close', (code) => {
      if (code !== 0 || !size || size % 2)
        done(Error(reason.trim().split('\n').at(-1)?.slice(0, 120) || '录音未完成，请检查麦克风权限。'));
      else done();
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export function openContinuousVoice() {
  return helper('voice', ['continuous']);
}

export function openVoiceDecoder(continuous = false) {
  return spawn(process.execPath, [join(base, 'voice-worker.mjs'), ...(continuous ? ['--continuous'] : [])], {
    stdio: 'pipe',
    shell: false,
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      HOME: process.env.HOME,
      PATH: '/usr/bin:/bin',
      TMPDIR: process.env.TMPDIR,
    },
  });
}

export async function recognizeVoice(pcm: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!pcm.length || pcm.length % 2 || pcm.length > 9600000) throw Error('录音格式或时长无效。');
  const decoder = openVoiceDecoder();
  const result = reply(decoder, signal, 120000);
  decoder.stdin.end(pcm);
  return result;
}
export class DoroVoiceService {
  get active() { return !!this.live; }
  private live?: {
    owner: string;
    token: string;
    child: ChildProcessWithoutNullStreams;
    abort: AbortController;
  };
  cancel() {
    const session = this.live;
    this.live = undefined;
    session?.abort.abort();
  }
  async change(arg: VoiceAction, current: () => boolean): Promise<{ text?: string }> {
    if (!arg || typeof arg.token !== 'string' || !/^[0-9a-f-]{36}$/i.test(arg.token) || !arg.ownerId)
      throw Error('语音请求无效。');
    const active = this.live;
    if (arg.action === 'stop' || arg.action === 'cancel') {
      if (!active || active.owner !== arg.ownerId || active.token !== arg.token) return {};
      if (arg.action === 'cancel') this.cancel();
      else if (!active.child.stdin.writableEnded) active.child.stdin.write('stop\n');
      return {};
    }
    if (arg.action !== 'start' || !current()) throw Error('请在个人助理中发起语音输入。');
    if (active) throw Error('已有语音输入正在处理。');
    const abort = new AbortController(),
      child = helper('voice', ['record']);
    const job = { owner: arg.ownerId, token: arg.token, child, abort };
    this.live = job;
    try {
      const buffer = await collectPCM(child, abort.signal);
      if (this.live !== job || !current()) return {};
      const data = await recognizeVoice(buffer, abort.signal);
      if (this.live !== job || !current()) return {};
      if (typeof data.text !== 'string' || !data.text.trim()) throw Error('没有听清，请再说一次。');
      return { text: data.text.trim().slice(0, 16000) };
    } finally {
      if (this.live === job) this.live = undefined;
    }
  }
}
