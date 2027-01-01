import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

export type CheckSource = () => void;

export function sourceRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function sourceDigest(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** One bounded subprocess with fixed code or individually validated arguments. */
export function callSourceProcess(
  executable: string,
  args: string[],
  signal: AbortSignal,
  options: {
    input?: string; timeout: number; maxBuffer: number; failure: string;
    parseRejection?: (value: unknown) => unknown;
  },
): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      shell: false,
      cwd: homedir(),
      env: {
        HOME: homedir(),
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
      signal,
      timeout: options.timeout,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxBuffer,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (signal.aborted) return reject(signal.reason);
      if (!error) {
        try { return resolve(JSON.parse(stdout)); }
        catch { /* Raw output can contain private data. */ }
      } else if (options.parseRejection && typeof error.code === 'number' && error.code > 0 &&
          !error.killed && !error.signal && !stdout.trim()) {
        try {
          const rejection = options.parseRejection(JSON.parse(stderr));
          if (rejection !== undefined) return resolve(rejection);
        } catch { /* Ambiguous provider status follows the original failure path. */ }
      }
      reject(Error(options.failure));
    });
    child.stdin?.on('error', () => { /* The process callback handles early exit. */ });
    child.stdin?.end(options.input);
  });
}

const sensitiveText = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];

/** Normalize the bounded text sent to the model and redact common credential forms. */
export function sourceText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  let text = value.slice(0, Math.max(32_768, limit * 4))
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
  for (const pattern of sensitiveText) text = text.replace(pattern, '[已脱敏]');
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [已脱敏]')
    .replace(/\b(api[\s_-]?key|(?:access|refresh)[\s_-]?token|password|passwd|pwd|secret|token|[a-z][a-z0-9_]*_(?:password|key|secret|token))(["']?\s*[:=：]\s*)["']?[^\s"'`,;]{4,}/gi, '$1$2[已脱敏]')
    .replace(/(密码|口令|验证码)(\s*[:=：]\s*)["']?[^\s"'，。；、]{4,}/g, '$1$2[已脱敏]')
    .trim();
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + '…';
}

export function sourceTime(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const raw = String(value);
  const numeric = /^\d{10,13}$/.test(raw);
  const at = numeric ? Number(raw) * (raw.length === 10 ? 1000 : 1) :
    typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at > 0 ? at : undefined;
}
