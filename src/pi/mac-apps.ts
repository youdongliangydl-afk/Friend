import { spawn } from 'node:child_process';

export type MacAppAction = 'mail_list' | 'mail_draft' | 'calendar_list';

export interface MacAppMailItem {
  subject: string;
  sender: string;
  date: string | null;
}

export interface MacAppCalendarEvent {
  title: string;
  start: string;
  end: string;
}

export interface MacAppCalendarResult {
  events: MacAppCalendarEvent[];
  incomplete: true;
  truncated: boolean;
  warning: string;
}

export interface MacAppDraftResult {
  opened: true;
  sent: false;
}

export interface MacAppChildProcess {
  stdin: {
    end(data: string): void;
    on(event: 'error', listener: (error: Error) => void): unknown;
  };
  stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  };
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface MacAppRunnerOptions {
  executable?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: { stdio: ['pipe', 'pipe', 'pipe'] },
  ) => MacAppChildProcess;
}

export const MAC_APP_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_MAIL_LIMIT = 20;
const MAX_CALENDAR_DAYS = 7;
const MAX_CALENDAR_EVENTS = 100;

// 静态 JXA 脚本：不接受任何用户代码；参数仅通过 stdin 的 JSON 传入。
// mail_list 只读收件箱摘要；calendar_list 只读区间内事件；mail_draft 只打开可见撰写窗口，绝不调用 send/save。
const JXA_SCRIPT = `(function () {
  ObjC.import('Foundation');

  function emit(result) {
    return JSON.stringify(result);
  }

  function readInput() {
    try {
      var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
      var text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
      if (!text || text.isNil()) return null;
      return JSON.parse(ObjC.unwrap(text));
    } catch (e) {
      return null;
    }
  }

  function toIso(value) {
    if (!value) return null;
    var date = value instanceof Date ? value : new Date(value);
    if (isNaN(date.getTime())) return null;
    return date.toISOString();
  }

  function mailList(input) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20) {
      return { ok: false, code: 'bad_input' };
    }
    var Mail = Application('Mail');
    var messages = Mail.inbox.messages;
    var total = Number(messages.length);
    if (!isFinite(total) || total < 0) total = 0;
    var count = Math.min(total, input.limit);
    var out = [];
    for (var i = 0; i < count; i++) {
      var message = messages[i];
      var subject = '';
      var sender = '';
      var sent = null;
      try {
        var rawSubject = message.subject();
        subject = rawSubject == null ? '' : String(rawSubject);
      } catch (e) { subject = ''; }
      try {
        var rawSender = message.sender();
        sender = rawSender == null ? '' : String(rawSender);
      } catch (e) { sender = ''; }
      try { sent = message.dateSent(); } catch (e) { sent = null; }
      out.push({ subject: subject, sender: sender, date: toIso(sent) });
    }
    return { ok: true, value: out };
  }

  function mailDraft(input) {
    if (typeof input.to !== 'string' || typeof input.subject !== 'string' || typeof input.body !== 'string') {
      return { ok: false, code: 'bad_input' };
    }
    var Mail = Application('Mail');
    var before = -1;
    try { before = Number(Mail.outgoingMessages.length); } catch (e) { before = -1; }
    var draft = Mail.OutgoingMessage({
      subject: input.subject,
      content: input.body,
      visible: true
    });
    Mail.outgoingMessages.push(draft);
    var attached = false;
    try {
      draft.toRecipients.push(Mail.ToRecipient({ address: input.to }));
      attached = true;
    } catch (e) { attached = false; }
    var confirmed = false;
    try { confirmed = Boolean(draft.exists()); } catch (e) { confirmed = false; }
    if (!confirmed && before >= 0) {
      try { confirmed = Number(Mail.outgoingMessages.length) > before; } catch (e) { confirmed = false; }
    }
    try { if (confirmed && draft.visible() === false) confirmed = false; } catch (e) {}
    if (!confirmed || !attached) return { ok: false, code: 'draft_failed' };
    return { ok: true, value: { opened: true, sent: false } };
  }

  function calendarList(input) {
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > 7) {
      return { ok: false, code: 'bad_input' };
    }
    var Calendar = Application('Calendar');
    var now = new Date();
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + input.days);
    var calendars = Calendar.calendars();
    var events = [];
    var truncated = false;
    for (var c = 0; c < calendars.length && !truncated; c++) {
      var calendar = calendars[c];
      var list = null;
      try {
        list = calendar.events.whose({ _and: [
          {startDate: { _greaterThan: new Date(start.getTime()-1000) }},
          {startDate: { _lessThan: end }}
        ] })();
      } catch (e) {
        return {ok:false,code:'calendar_failed'};
      }
      if (!list) return {ok:false,code:'calendar_failed'};
      for (var j = 0; j < list.length; j++) {
        var event = list[j];
        var eventStart = null;
        var eventEnd = null;
        try { eventStart = event.startDate(); } catch (e) { continue; }
        if (!eventStart) continue;
        var startMs = eventStart.getTime();
        if (!(startMs >= start.getTime() && startMs < end.getTime())) continue;
        try { eventEnd = event.endDate(); } catch (e) { eventEnd = eventStart; }
        var title = '';
        try {
          var rawTitle = event.summary();
          title = rawTitle == null ? '' : String(rawTitle);
        } catch (e) { title = ''; }
        if (events.length >= 100) { truncated = true; break; }
        events.push({ title: title, start: toIso(eventStart), end: toIso(eventEnd || eventStart) });
      }
    }
    events.sort(function (a, b) { return String(a.start).localeCompare(String(b.start)); });
    return { ok: true, value: { events: events, truncated: truncated } };
  }

  var input = readInput();
  if (!input || typeof input !== 'object' || typeof input.action !== 'string') {
    return emit({ ok: false, code: 'bad_input' });
  }
  var result;
  try {
    if (input.action === 'mail_list') result = mailList(input);
    else if (input.action === 'mail_draft') result = mailDraft(input);
    else if (input.action === 'calendar_list') result = calendarList(input);
    else result = { ok: false, code: 'bad_input' };
  } catch (e) {
    var code = input.action === 'mail_list' ? 'mail_failed'
      : input.action === 'mail_draft' ? 'draft_failed'
      : input.action === 'calendar_list' ? 'calendar_failed' : 'bad_input';
    result = { ok: false, code: code };
  }
  return emit(result);
})()`;

type MacAppPayload =
  | { action: 'mail_list'; limit: number }
  | { action: 'calendar_list'; days: number }
  | { action: 'mail_draft'; to: string; subject: string; body: string };

const EMAIL_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

function abortError(): Error {
  const error = new Error('操作已取消。');
  error.name = 'AbortError';
  return error;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(args: Record<string, unknown>, allowed: readonly string[]) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error('包含不支持的参数。');
  }
}

function validateRecipient(value: unknown): string {
  if (typeof value !== 'string' || value.length < 3 || value.length > 254)
    throw new Error('请输入一个有效的收件人邮箱地址。');
  const at = value.lastIndexOf('@');
  if (at < 1 || at > 64) throw new Error('请输入一个有效的收件人邮箱地址。');
  if (!EMAIL_PATTERN.test(value)) throw new Error('请输入一个有效的收件人邮箱地址。');
  return value;
}

function validateSubject(value: unknown): string {
  if (typeof value !== 'string') throw new Error('subject 必须是文本。');
  if (value.length > 300) throw new Error('subject 不能超过 300 个字符。');
  if (/[\u0000-\u001F\u007F]/.test(value)) throw new Error('subject 不能包含换行或控制字符。');
  return value;
}

function validateBody(value: unknown): string {
  if (typeof value !== 'string') throw new Error('body 必须是文本。');
  if (value.length > 50_000) throw new Error('body 不能超过 50000 个字符。');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value))
    throw new Error('body 包含不允许的控制字符。');
  return value;
}

function buildPayload(action: unknown, args: unknown): MacAppPayload {
  if (action !== 'mail_list' && action !== 'mail_draft' && action !== 'calendar_list')
    throw new Error('不支持的操作。');
  if (!isPlainRecord(args)) throw new Error('参数无效。');
  if (action === 'mail_list') {
    assertOnlyKeys(args, ['limit']);
    const limit = args.limit === undefined ? 10 : args.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_MAIL_LIMIT)
      throw new Error('limit 必须是 1 到 20 的整数。');
    return { action, limit };
  }
  if (action === 'calendar_list') {
    assertOnlyKeys(args, ['days']);
    const days = args.days === undefined ? 1 : args.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_CALENDAR_DAYS)
      throw new Error('days 必须是 1 到 7 的整数。');
    return { action, days };
  }
  assertOnlyKeys(args, ['to', 'subject', 'body']);
  return {
    action,
    to: validateRecipient(args.to),
    subject: validateSubject(args.subject),
    body: validateBody(args.body),
  };
}

function scriptErrorMessage(action: MacAppAction, code: string): string {
  if (code === 'bad_input') return '参数无效。';
  if (action === 'mail_list') return '无法读取邮件，请确认已在系统设置中允许访问 Apple Mail 后重试。';
  if (action === 'mail_draft')
    return '无法打开邮件草稿窗口，请确认已在系统设置中允许访问 Apple Mail 后重试。';
  return '无法读取日历，请确认已在系统设置中允许访问 Apple 日历后重试。';
}

function interpretMailList(value: unknown, limit: number): MacAppMailItem[] {
  if (!Array.isArray(value)) throw new Error('邮件返回格式异常，请稍后重试。');
  const items: MacAppMailItem[] = [];
  for (const raw of value.slice(0, limit)) {
    if (!isPlainRecord(raw) || typeof raw.subject !== 'string' || typeof raw.sender !== 'string')
      throw new Error('邮件返回格式异常，请稍后重试。');
    let date: string | null = null;
    if (typeof raw.date === 'string') {
      const time = Date.parse(raw.date);
      if (!Number.isFinite(time)) throw new Error('邮件返回格式异常，请稍后重试。');
      date = new Date(time).toISOString();
    } else if (raw.date !== null && raw.date !== undefined) {
      throw new Error('邮件返回格式异常，请稍后重试。');
    }
    items.push({ subject: raw.subject, sender: raw.sender, date });
  }
  return items;
}

function interpretCalendarList(value: unknown): MacAppCalendarResult {
  if (!isPlainRecord(value) || !Array.isArray(value.events) || typeof value.truncated !== 'boolean')
    throw new Error('日历返回格式异常，请稍后重试。');
  const events: MacAppCalendarEvent[] = [];
  let truncated = value.truncated;
  for (const raw of value.events) {
    if (
      !isPlainRecord(raw) ||
      typeof raw.title !== 'string' ||
      typeof raw.start !== 'string' ||
      typeof raw.end !== 'string'
    )
      throw new Error('日历返回格式异常，请稍后重试。');
    const start = Date.parse(raw.start);
    const end = Date.parse(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('日历返回格式异常，请稍后重试。');
    if (events.length >= MAX_CALENDAR_EVENTS) {
      truncated = true;
      break;
    }
    events.push({
      title: raw.title,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    });
  }
  return {
    events,
    incomplete: true,
    truncated,
    warning: '日历结果可能不完整：仅查询 Apple 日历，最多列出 100 个事件。',
  };
}

function interpretDraft(value: unknown): MacAppDraftResult {
  if (!isPlainRecord(value) || value.opened !== true || value.sent !== false)
    throw new Error('未能确认邮件草稿窗口已打开，请重试。');
  return { opened: true, sent: false };
}

function interpret(payload: MacAppPayload, parsed: unknown): unknown {
  if (!isPlainRecord(parsed)) throw new Error('系统应用返回格式异常，请稍后重试。');
  if (parsed.ok !== true) {
    const code = typeof parsed.code === 'string' ? parsed.code : '';
    throw new Error(scriptErrorMessage(payload.action, code));
  }
  if (payload.action === 'mail_list') return interpretMailList(parsed.value, payload.limit);
  if (payload.action === 'calendar_list') return interpretCalendarList(parsed.value);
  return interpretDraft(parsed.value);
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe'] },
): MacAppChildProcess {
  return spawn(command, args, { stdio: options.stdio, shell: false }) as unknown as MacAppChildProcess;
}

export function createMacAppRunner(options: MacAppRunnerOptions = {}) {
  const executable = options.executable ?? '/usr/bin/osascript';
  const timeoutMs = options.timeoutMs ?? MAC_APP_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const spawnProcess = options.spawnProcess ?? defaultSpawn;

  return async function run(
    action: MacAppAction,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!signal || signal.aborted) throw abortError();
    const payload = buildPayload(action, args);
    if (signal.aborted) throw abortError();

    let child: MacAppChildProcess;
    try {
      child = spawnProcess(executable, ['-l', 'JavaScript', '-e', JXA_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      throw new Error('无法运行系统应用接口，请稍后重试。');
    }

    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunks: Buffer[] = [];
      let bytes = 0;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const kill = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 子进程可能已经退出。
        }
      };
      const fail = (error: Error) => {
        finish(() => {
          kill();
          reject(error);
        });
      };
      const onAbort = () => fail(abortError());

      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => fail(new Error('操作超时，请稍后重试。')), timeoutMs);

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        bytes += buffer.length;
        if (bytes > maxOutputBytes) {
          fail(new Error('系统应用返回内容过大，已停止。'));
          return;
        }
        chunks.push(buffer);
      });
      const streamError = () => fail(new Error('读取系统应用响应失败，请稍后重试。'));
      child.stdout.on('error', streamError);
      if (child.stderr) {
        child.stderr.on('data', () => {});
        child.stderr.on('error', () => {});
      }
      child.on('error', () => fail(new Error('无法运行系统应用接口，请稍后重试。')));
      child.on('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          fail(new Error('系统应用操作失败，请稍后重试。'));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          fail(new Error('系统应用返回格式异常，请稍后重试。'));
          return;
        }
        finish(() => {
          try {
            resolve(interpret(payload, parsed));
          } catch (error) {
            reject(error instanceof Error ? error : new Error('操作失败，请稍后重试。'));
          }
        });
      });

      child.stdin.on('error', () => {});
      try {
        child.stdin.end(JSON.stringify(payload));
      } catch {
        fail(new Error('无法发送请求，请稍后重试。'));
        return;
      }

      if (signal.aborted) onAbort();
    });
  };
}

const defaultRunner = createMacAppRunner();

export async function runMacApp(
  action: MacAppAction,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  return defaultRunner(action, args, signal);
}
