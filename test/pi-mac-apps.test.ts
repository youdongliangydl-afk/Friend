import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createMacAppRunner,
  runMacApp,
  type MacAppAction,
  type MacAppChildProcess,
} from '../src/pi/mac-apps';

class FakeChannel extends EventEmitter {
  write(text: string) {
    this.emit('data', Buffer.from(text));
  }
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeChannel();
  readonly stderr = new FakeChannel();
  readonly stdin: MacAppChildProcess['stdin'];
  private readonly stdinEvents = new EventEmitter();
  stdinData = '';
  stdinEnded = false;
  killed = false;

  constructor() {
    super();
    this.stdin = {
      on: (event: 'error', listener: (error: Error) => void) => this.stdinEvents.on(event, listener),
      end: (data: string) => {
        this.stdinData += data;
        this.stdinEnded = true;
      },
    };
  }

  kill(): boolean {
    if (this.killed) return true;
    this.killed = true;
    this.emit('close', null, 'SIGKILL');
    return true;
  }

  respondRaw(text: string, code: number | null = 0) {
    this.stdout.write(text);
    this.emit('close', code, null);
  }

  respond(result: unknown) {
    this.respondRaw(JSON.stringify(result), 0);
  }

  failSpawn(message: string) {
    this.emit('error', new Error(message));
  }
}

interface SpawnCapture {
  command: string;
  args: readonly string[];
  options: { stdio: ['pipe', 'pipe', 'pipe'] };
  child: FakeChild;
}

function createHarness(overrides: { timeoutMs?: number; maxOutputBytes?: number } = {}) {
  const spawns: SpawnCapture[] = [];
  const runner = createMacAppRunner({
    ...overrides,
    spawnProcess: (command, args, options) => {
      const child = new FakeChild();
      spawns.push({ command, args, options, child });
      return child as unknown as MacAppChildProcess;
    },
  });
  return { runner, spawns };
}

const freshSignal = () => new AbortController().signal;

async function rejectedWithoutSpawn(action: unknown, args: unknown): Promise<Error> {
  let spawned = 0;
  const runner = createMacAppRunner({
    spawnProcess: () => {
      spawned++;
      throw new Error('不应启动子进程');
    },
  });
  let caught: Error | undefined;
  try {
    await runner(action as MacAppAction, args as Record<string, unknown>, freshSignal());
  } catch (error) {
    caught = error as Error;
  }
  assert.ok(caught, '应当拒绝');
  assert.equal(spawned, 0, '参数无效时不应启动子进程');
  return caught;
}

test('导出契约函数', () => {
  assert.equal(typeof runMacApp, 'function');
  assert.equal(typeof createMacAppRunner, 'function');
});

test('拒绝不支持的操作与非法参数对象', async () => {
  for (const action of ['mail_send', 'calendar_write', 'unknown', '', null, 1]) {
    const error = await rejectedWithoutSpawn(action, {});
    assert.match(error.message, /不支持的操作/);
  }
  for (const args of [null, undefined, [], 'x', 1, true, Object.create({ limit: 5 })]) {
    const error = await rejectedWithoutSpawn('mail_list', args);
    assert.match(error.message, /参数无效/);
  }
});

test('mail_list 严格校验 limit（1..20 的整数）与未知字段', async () => {
  for (const limit of [0, -1, 21, 1.5, '5', null, true, NaN, Infinity]) {
    const error = await rejectedWithoutSpawn('mail_list', { limit });
    assert.match(error.message, /limit/);
  }
  const unknown = await rejectedWithoutSpawn('mail_list', { limit: 5, body: true });
  assert.match(unknown.message, /不支持的参数/);

  for (const limit of [1, 10, 20]) {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', { limit }, freshSignal());
    const spawn = spawns[0]!;
    spawn.child.respond({ ok: true, value: [] });
    assert.deepEqual(await promise, []);
    assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'mail_list', limit });
  }

  const { runner, spawns } = createHarness();
  const promise = runner('mail_list', {}, freshSignal());
  const spawn = spawns[0]!;
  spawn.child.respond({ ok: true, value: [] });
  await promise;
  assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'mail_list', limit: 10 });
});

test('calendar_list 严格校验 days（1..7 的整数）与未知字段', async () => {
  for (const days of [0, -1, 8, 2.5, '2', null, true, NaN, Infinity]) {
    const error = await rejectedWithoutSpawn('calendar_list', { days });
    assert.match(error.message, /days/);
  }
  const unknown = await rejectedWithoutSpawn('calendar_list', { days: 2, title: 'x' });
  assert.match(unknown.message, /不支持的参数/);

  for (const days of [1, 7]) {
    const { runner, spawns } = createHarness();
    const promise = runner('calendar_list', { days }, freshSignal());
    const spawn = spawns[0]!;
    spawn.child.respond({ ok: true, value: { events: [], truncated: false } });
    await promise;
    assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'calendar_list', days });
  }

  const { runner, spawns } = createHarness();
  const promise = runner('calendar_list', {}, freshSignal());
  const spawn = spawns[0]!;
  spawn.child.respond({ ok: true, value: { events: [], truncated: false } });
  await promise;
  assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'calendar_list', days: 1 });
});

test('mail_draft 严格校验收件人、主题、正文与未知字段', async () => {
  const base = { to: 'user@example.com', subject: '周报', body: '第一行\n第二行' };
  const bad: [string, unknown][] = [
    ['缺少收件人', { subject: 'x', body: 'y' }],
    ['收件人非字符串', { ...base, to: 123 }],
    ['多个收件人', { ...base, to: 'a@example.com, b@example.com' }],
    ['分号分隔', { ...base, to: 'a@example.com;b@example.com' }],
    ['带显示名', { ...base, to: 'Alice <user@example.com>' }],
    ['换行注入', { ...base, to: 'user@example.com\nBcc: x@example.com' }],
    ['前导空白', { ...base, to: ' user@example.com' }],
    ['无域名', { ...base, to: 'user@' }],
    ['本地部分过长', { ...base, to: 'a'.repeat(65) + '@example.com' }],
    ['地址过长', { ...base, to: 'a'.repeat(60) + '@' + 'b'.repeat(250) + '.com' }],
    ['缺少主题', { to: base.to, body: base.body }],
    ['主题换行', { ...base, subject: 'a\nb' }],
    ['主题控制字符', { ...base, subject: 'a\u0000b' }],
    ['主题非字符串', { ...base, subject: 1 }],
    ['主题过长', { ...base, subject: 'x'.repeat(301) }],
    ['缺少正文', { to: base.to, subject: base.subject }],
    ['正文非字符串', { ...base, body: null }],
    ['正文过长', { ...base, body: 'x'.repeat(50_001) }],
    ['正文控制字符', { ...base, body: 'a\u0000b' }],
    ['额外字段 cc', { ...base, cc: 'other@example.com' }],
    ['额外字段 send', { ...base, send: true }],
  ];
  for (const [label, args] of bad) {
    await assert.doesNotReject(async () => {
      const error = await rejectedWithoutSpawn('mail_draft', args);
      assert.ok(error.message.length > 0, label);
    });
  }
});

test('mail_list 参数仅经 stdin 传入，回执被严格解析', async () => {
  const { runner, spawns } = createHarness();
  const promise = runner('mail_list', { limit: 2 }, freshSignal());
  assert.equal(spawns.length, 1);
  const spawn = spawns[0]!;
  assert.equal(spawn.command, '/usr/bin/osascript');
  assert.deepEqual(spawn.args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.equal(spawn.args.length, 4);
  assert.deepEqual(spawn.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal((spawn.options as { shell?: boolean }).shell, undefined);
  assert.ok(!spawn.args.join('\n').includes('"limit"'), '用户参数不得进入命令行');

  spawn.child.respond({
    ok: true,
    value: [
      { subject: '会议', sender: 'a@example.com', date: '2026-12-24T01:00:00.000Z' },
      { subject: '提醒', sender: 'b@example.com', date: null },
    ],
  });
  const result = await promise;
  assert.deepEqual(result, [
    { subject: '会议', sender: 'a@example.com', date: '2026-12-24T01:00:00.000Z' },
    { subject: '提醒', sender: 'b@example.com', date: null },
  ]);
  assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'mail_list', limit: 2 });
  assert.equal(spawn.child.stdinEnded, true);
});

test('mail_list 拒绝畸形回执', async () => {
  for (const value of [
    [{ subject: 1, sender: 'a', date: null }],
    [{ subject: 's', sender: 'a', date: '不是日期' }],
    [{ subject: 's', sender: 'a', date: 123 }],
    'not-array',
  ]) {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', { limit: 1 }, freshSignal());
    spawns[0]!.child.respond({ ok: true, value });
    await assert.rejects(promise, /返回格式异常/);
  }
});

test('calendar_list 返回事件并明确标注不完整与截断', async () => {
  const events = Array.from({ length: 120 }, (_, i) => ({
    title: '事件' + i,
    start: new Date(Date.UTC(2026, 11, 24, 1, i % 60)).toISOString(),
    end: new Date(Date.UTC(2026, 11, 24, 2, i % 60)).toISOString(),
  }));
  const { runner, spawns } = createHarness();
  const promise = runner('calendar_list', { days: 2 }, freshSignal());
  spawns[0]!.child.respond({ ok: true, value: { events, truncated: false } });
  const result = (await promise) as {
    events: { title: string; start: string; end: string }[];
    incomplete: boolean;
    truncated: boolean;
    warning: string;
  };
  assert.equal(result.events.length, 100);
  assert.equal(result.events[0]!.title, '事件0');
  assert.ok(!('notes' in result.events[0]!) && !('attendees' in result.events[0]!));
  assert.equal(result.incomplete, true);
  assert.equal(result.truncated, true);
  assert.match(result.warning, /不完整/);
});

test('calendar_list 透传脚本截断标记', async () => {
  const { runner, spawns } = createHarness();
  const promise = runner('calendar_list', { days: 1 }, freshSignal());
  spawns[0]!.child.respond({
    ok: true,
    value: {
      events: [{ title: '站会', start: '2026-12-24T01:00:00.000Z', end: '2026-12-24T01:30:00.000Z' }],
      truncated: true,
    },
  });
  const result = (await promise) as { events: unknown[]; truncated: boolean; incomplete: boolean };
  assert.equal(result.events.length, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.incomplete, true);
});

test('calendar_list 拒绝畸形回执', async () => {
  for (const value of [
    { events: [], truncated: 'no' },
    { events: [{ title: 'x', start: 'bad', end: 'bad' }], truncated: false },
    {
      events: [{ title: 1, start: '2026-12-24T01:00:00.000Z', end: '2026-12-24T02:00:00.000Z' }],
      truncated: false,
    },
  ]) {
    const { runner, spawns } = createHarness();
    const promise = runner('calendar_list', {}, freshSignal());
    spawns[0]!.child.respond({ ok: true, value });
    await assert.rejects(promise, /返回格式异常/);
  }
});

test('mail_draft 只返回 opened/sent，且敏感内容不进入命令行', async () => {
  const draft = { to: 'user@example.com', subject: '秘密主题', body: '秘密正文\n第二行' };
  const { runner, spawns } = createHarness();
  const promise = runner('mail_draft', draft, freshSignal());
  const spawn = spawns[0]!;
  const argv = spawn.args.join('\n');
  for (const secret of [draft.to, draft.subject, '秘密正文']) {
    assert.ok(!argv.includes(secret), '敏感内容不得出现在命令行');
  }
  spawn.child.respond({ ok: true, value: { opened: true, sent: false } });
  assert.deepEqual(await promise, { opened: true, sent: false });
  assert.deepEqual(JSON.parse(spawn.child.stdinData), { action: 'mail_draft', ...draft });
  assert.ok(!spawn.args.join('\n').includes('draft.send'), '脚本不得调用发送');
});

test('mail_draft 未确认打开或声称已发送时必须报错，且不泄露内容', async () => {
  for (const value of [{ opened: false, sent: false }, { opened: true, sent: true }, { sent: false }, null]) {
    const { runner, spawns } = createHarness();
    const promise = runner(
      'mail_draft',
      { to: 'user@example.com', subject: '秘密主题', body: '秘密正文' },
      freshSignal(),
    );
    spawns[0]!.child.respond({ ok: true, value });
    await assert.rejects(promise, (error: Error) => {
      assert.match(error.message, /未能确认|草稿/);
      assert.ok(!error.message.includes('user@example.com'));
      assert.ok(!error.message.includes('秘密主题'));
      assert.ok(!error.message.includes('秘密正文'));
      return true;
    });
  }
});

test('脚本错误码映射为中文通用错误，不泄露个人数据', async () => {
  const cases: [MacAppAction, Record<string, unknown>, string, RegExp][] = [
    ['mail_list', {}, 'mail_failed', /Apple Mail/],
    ['calendar_list', {}, 'calendar_failed', /Apple 日历/],
    ['mail_draft', { to: 'user@example.com', subject: 's', body: 'b' }, 'draft_failed', /草稿/],
  ];
  for (const [action, args, code, pattern] of cases) {
    const { runner, spawns } = createHarness();
    const promise = runner(action, args, freshSignal());
    spawns[0]!.child.respond({ ok: false, code });
    await assert.rejects(promise, (error: Error) => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(code));
      return true;
    });
  }
});

test('非零退出、畸形输出与启动错误均不泄露 stdout/stderr', async () => {
  {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', {}, freshSignal());
    spawns[0]!.child.respondRaw('私人主题 secret@example.com', 1);
    await assert.rejects(promise, (error: Error) => {
      assert.match(error.message, /操作失败/);
      assert.ok(!error.message.includes('私人主题'));
      assert.ok(!error.message.includes('secret@example.com'));
      return true;
    });
  }
  {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', {}, freshSignal());
    spawns[0]!.child.respondRaw('not json');
    await assert.rejects(promise, /返回格式异常/);
  }
  {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', {}, freshSignal());
    spawns[0]!.child.failSpawn('ENOENT /Users/private/path');
    await assert.rejects(promise, (error: Error) => {
      assert.match(error.message, /无法运行系统应用接口/);
      assert.ok(!error.message.includes('ENOENT'));
      assert.ok(!error.message.includes('/Users/private'));
      return true;
    });
  }
  {
    const { runner, spawns } = createHarness();
    const promise = runner('mail_list', {}, freshSignal());
    const child = spawns[0]!.child;
    child.stdout.emit('error', new Error('stream secret@example.com'));
    await assert.rejects(promise, (error: Error) => {
      assert.match(error.message, /响应失败/);
      assert.ok(!error.message.includes('secret@example.com'));
      return true;
    });
    assert.equal(child.killed, true);
  }
  {
    const runner = createMacAppRunner({
      spawnProcess: () => {
        throw new Error('spawn boom secret@example.com');
      },
    });
    await assert.rejects(runner('mail_list', {}, freshSignal()), (error: Error) => {
      assert.match(error.message, /无法运行系统应用接口/);
      assert.ok(!error.message.includes('secret@example.com'));
      return true;
    });
  }
});

test('取消会终止子进程并拒绝，预取消不启动子进程', async () => {
  {
    const { runner, spawns } = createHarness();
    const controller = new AbortController();
    const promise = runner('mail_list', {}, controller.signal);
    controller.abort();
    await assert.rejects(promise, (error: Error) => {
      assert.equal(error.name, 'AbortError');
      assert.match(error.message, /取消/);
      return true;
    });
    assert.equal(spawns[0]!.child.killed, true);
  }
  {
    let spawned = 0;
    const runner = createMacAppRunner({
      spawnProcess: () => {
        spawned++;
        return new FakeChild() as unknown as MacAppChildProcess;
      },
    });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runner('mail_list', {}, controller.signal), /取消/);
    assert.equal(spawned, 0);
  }
});

test('超时会终止子进程并给出中文错误', async () => {
  const { runner, spawns } = createHarness({ timeoutMs: 20 });
  const promise = runner('mail_list', {}, freshSignal());
  await assert.rejects(promise, /超时/);
  assert.equal(spawns[0]!.child.killed, true);
});

test('输出上限会终止子进程并拒绝', async () => {
  const { runner, spawns } = createHarness({ maxOutputBytes: 32 });
  const promise = runner('mail_list', {}, freshSignal());
  const child = spawns[0]!.child;
  child.stdout.write('x'.repeat(100));
  await assert.rejects(promise, /过大/);
  assert.equal(child.killed, true);
});

test('默认超时时间为 15 秒', async () => {
  const { MAC_APP_TIMEOUT_MS } = await import('../src/pi/mac-apps');
  assert.equal(MAC_APP_TIMEOUT_MS, 15_000);
});
