import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { privateWorkModel, runPrivateWorkWorker, verifyPrivateWorkReply } from './companion-work';
import { boundedText, containsModelCredential } from './companion-work-artifact';
import type { PiHost } from './host';
import { nativeModel } from './model-config';
import { normalizeModelProxy } from './model-proxy-url';
import { sessionMode } from './session-thinking';

type RunInput = { directory: string; system: string; prompt: string; signal: AbortSignal; check: () => void };
type BoundWorker = { profileId: string; run(input: RunInput): Promise<{ text: string; usage?: number }> };

const running = new Set<string>();
const unavailable = 'Bot 模型不可用，请重新选择。';
const changed = 'Bot 模型连接已变化，请重新选择。';
const interrupted = 'Bot 执行已停止。';
const invalidDirectory = 'Bot 工作目录不可用。';

function privateDirectory(root: string, directory: string) {
  const part = relative(realpathSync.native(root), directory);
  if (!isAbsolute(directory) || resolve(directory) !== directory || !part ||
      isAbsolute(part) || part === '..' || part.startsWith('..' + sep) || running.has(directory))
    throw Error(invalidDirectory);
  const read = () => {
    const entry = lstatSync(directory);
    if (!entry.isDirectory() || realpathSync.native(directory) !== directory) throw Error(invalidDirectory);
    return entry;
  };
  const original = read();
  if (readdirSync(directory).length) throw Error(invalidDirectory);
  return () => {
    const current = read();
    if (current.dev !== original.dev || current.ino !== original.ino) throw Error(invalidDirectory);
  };
}

export class BotWorker {
  constructor(private readonly host: PiHost) {}

  bind(profileId?: string, thinkingChoice?: string): BoundWorker {
    let selected: ReturnType<typeof privateWorkModel>;
    try {
      selected = privateWorkModel(this.host, profileId);
    } catch {
      throw Error(unavailable);
    }
    const { id, accountId } = selected.profile;
    // The MiniMax CLI is interactive-only. The ChatGPT plan adapter strips the
    // output limit required by the private Work transport before sending.
    if (selected.config.mmx || selected.config.provider === 'friend-chatgpt')
      throw Error('该连接无法用于 Bot，请选择标准 API 模型。');
    const original = structuredClone(selected.config);
    let config: typeof original;
    let contextWindow: number;
    try {
      config = sessionMode(original, thinkingChoice);
      ({ contextWindow } = nativeModel(config).model);
      normalizeModelProxy(config.modelProxy ?? '');
    } catch {
      throw Error('Bot 模型配置不可用，请重新选择。');
    }
    const current = () => {
      try {
        const next = privateWorkModel(this.host, id);
        return next.profile.accountId === accountId && isDeepStrictEqual(next.config, original);
      } catch {
        return false;
      }
    };

    return {
      profileId: id,
      run: async ({ directory, system, prompt, signal: externalSignal, check: authorized }) => {
        const timeout = Math.min(config.timeoutMs ?? 90_000, 90_000);
        const deadline = AbortSignal.timeout(timeout);
        const signal = AbortSignal.any([externalSignal, deadline]);
        let failure: string | undefined;
        let status: number | undefined;
        let usage: number | undefined;
        const refuse = (message: string): never => {
          failure = message;
          throw Error(message);
        };
        try {
          signal.throwIfAborted();
          let verifyDirectory: () => void;
          try {
            verifyDirectory = privateDirectory(this.host.root, directory);
          } catch {
            return refuse(invalidDirectory);
          }
          let task: string;
          let instructions: string;
          try {
            task = boundedText(prompt, 120_000);
            instructions = boundedText(system, 60_000);
          } catch {
            return refuse('Bot 输入无效或过长。');
          }
          const serialized = JSON.stringify([instructions, task]);
          if (containsModelCredential(serialized, config) || containsModelCredential(config.model, config))
            refuse('Bot 输入包含模型连接凭据。');
          if (Buffer.byteLength(serialized) + 272 > contextWindow)
            refuse('Bot 输入超过模型可用额度。');

          const check = () => {
            signal.throwIfAborted();
            try {
              authorized();
            } catch {
              refuse('Bot 本轮权限已变化。');
            }
            if (!current()) refuse(changed);
            try {
              verifyDirectory();
            } catch {
              refuse(invalidDirectory);
            }
            signal.throwIfAborted();
          };
          running.add(directory);
          try {
            check();
            const reply = await runPrivateWorkWorker(this.host.workerPath, {
              directory, config, task, prompt: task, system: instructions, timeout, verifiedUsage: true,
            }, signal, check, (used, measured) => {
              if (measured) usage = used;
            }, (code) => { status = code; });
            check();
            verifyPrivateWorkReply(directory, reply);
            return { text: reply.text, ...(usage !== undefined && { usage }) };
          } finally {
            running.delete(directory);
          }
        } catch {
          if (externalSignal.aborted) throw Error(interrupted);
          if (deadline.aborted) throw Error('Bot 模型响应超时，请重试。');
          if (failure) throw Error(failure);
          if (status === 401 || status === 403) throw Error('Bot 模型授权不可用，请检查连接。');
          if (status === 429) throw Error('Bot 模型暂时受限，请稍后重试。');
          throw Error('Bot 模型未返回可用内容，请重试。');
        } finally {
          // Only the original account may receive the receipt. If it changed,
          // even an HTTP 401 from this run must not expire its replacement.
          try {
            if (status !== undefined && current()) this.host.config.reportAccountUsage?.(id, status, usage);
          } catch {
            // Accounting cannot change the work result.
          }
        }
      },
    };
  }
}
