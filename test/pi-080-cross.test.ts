import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossRead } from '../src/pi/mac-cross-read';
import type { nativeWindow } from '../src/pi/doro-native';

type Args = Record<string, unknown>;
type AxAction = 'focus' | 'inspect' | string;
type Call = { action: string; args: Args };

function makeAx(handler: (action: AxAction, args: Args) => unknown | Promise<unknown>) {
  const calls: Call[] = [];
  const ax = ((action: AxAction, args: Args, signal: AbortSignal) => {
    calls.push({ action, args: { ...args } });
    signal.throwIfAborted();
    return Promise.resolve().then(() => handler(action, args));
  }) as unknown as typeof nativeWindow;
  return { ax, calls };
}

function guardOf(signal: AbortSignal) {
  return () => signal.throwIfAborted();
}

test('crossRead 逐个绑定 PID 并只读目标窗口，按目标分组且不泄露令牌和密码', async () => {
  const pids: Record<string, number> = { 'com.test.notes': 101, 'com.test.mail': 202 };
  const { ax, calls } = makeAx((action, args) => {
    if (action === 'focus') {
      const bundleId = String(args.bundleId);
      return { bundleId, pid: pids[bundleId], frontmost: false };
    }
    if (action === 'inspect') {
      const bundleId = String(args.bundleId);
      return {
        bundleId,
        pid: args.pid,
        window: `window-token-${bundleId}`,
        windows: [{ window: 'other-window-token' }],
        targetId: 'control-target-token',
        exactTitle: true,
        title: args.exactTitle,
        elements: [
          { id: 'control-element-token', role: 'AXStaticText', value: `正文-${bundleId}` },
          { id: 'button-token', role: 'AXButton', title: '保存' },
          { id: 'pwd-field', role: 'AXSecureTextField', label: '编辑密码', value: 'hunter2', secure: true },
          { id: 'edit-password-field', label: '编辑密码', value: 'hunter3', editPassword: 'hunter4' },
        ],
        content: '可见正文内容',
        editPassword: 'top-password-secret',
        password: 'top-password-secret',
        otherWindow: 'other-window-secret',
      };
    }
    throw Error('unexpected action');
  });
  const signal = new AbortController().signal;
  const result = await crossRead(
    {
      targets: [
        { bundleId: 'com.test.notes', title: '备忘录 — 第一份' },
        { bundleId: 'com.test.mail', title: '收件箱' },
      ],
    },
    ax,
    signal,
    guardOf(signal),
  );
  assert.equal(result.results.length, 2);
  for (const [index, bundleId] of ['com.test.notes', 'com.test.mail'].entries()) {
    const item = result.results[index]!;
    assert.equal(item.bundleId, bundleId);
    assert.equal(item.ok, true);
    if (!item.ok) continue;
    assert.match(item.text, new RegExp(`正文-${bundleId}`));
    assert.match(item.text, /保存/);
    assert.match(item.text, /可见正文内容/);
    const forbidden = [
      'window-token-',
      'other-window-token',
      'control-target-token',
      'control-element-token',
      'button-token',
      'hunter2',
      'hunter3',
      'hunter4',
      'top-password-secret',
      'other-window-secret',
      '编辑密码',
    ];
    for (const word of forbidden) assert.ok(!item.text.includes(word), `不应泄露 ${word}`);
  }
  assert.deepEqual(
    calls.map((c) => c.action),
    ['focus', 'inspect', 'inspect', 'focus', 'inspect', 'inspect'],
  );
  assert.deepEqual(calls[0], {
    action: 'focus',
    args: { bundleId: 'com.test.notes', runningOnly: true },
  });
  assert.deepEqual(calls[1], {
    action: 'inspect',
    args: { bundleId: 'com.test.notes', pid: 101, exactTitle: '备忘录 — 第一份' },
  });
  assert.deepEqual(calls[3], {
    action: 'focus',
    args: { bundleId: 'com.test.mail', runningOnly: true },
  });
  assert.deepEqual(calls[4], {
    action: 'inspect',
    args: { bundleId: 'com.test.mail', pid: 202, exactTitle: '收件箱' },
  });
});

test('第二遍窗口令牌或内容指纹变化时目标失败且不返回旧内容，其他目标不受影响', async () => {
  const pids: Record<string, number> = {
    'com.test.token': 301,
    'com.test.fingerprint': 302,
    'com.test.stable': 303,
  };
  const counts = new Map<string, number>();
  const { ax, calls } = makeAx((action, args) => {
    if (action === 'focus') return { bundleId: args.bundleId, pid: pids[String(args.bundleId)] };
    if (action !== 'inspect') throw Error('unexpected');
    const bundleId = String(args.bundleId);
    const n = (counts.get(bundleId) ?? 0) + 1;
    counts.set(bundleId, n);
    const base: Args = {
      bundleId,
      pid: args.pid,
      window: `win-${bundleId}`,
      exactTitle: true,
      elements: [{ role: 'AXStaticText', value: `旧内容-${bundleId}` }],
    };
    if (bundleId === 'com.test.token' && n === 2) return { ...base, window: 'win-changed' };
    if (bundleId === 'com.test.fingerprint') return { ...base, fingerprint: n === 1 ? 'fp-1' : 'fp-2' };
    return base;
  });
  const signal = new AbortController().signal;
  const result = await crossRead(
    {
      targets: [
        { bundleId: 'com.test.token', title: '令牌变化' },
        { bundleId: 'com.test.fingerprint', title: '指纹变化' },
        { bundleId: 'com.test.stable', title: '稳定窗口' },
      ],
    },
    ax,
    signal,
    guardOf(signal),
  );
  assert.equal(result.results.length, 3);
  const [token, fingerprint, stable] = result.results;
  assert.equal(token!.ok, false);
  assert.equal(fingerprint!.ok, false);
  assert.equal(stable!.ok, true);
  assert.match(token!.ok ? '' : token!.error, /发生变化/);
  assert.match(fingerprint!.ok ? '' : fingerprint!.error, /发生变化/);
  assert.ok(!('text' in token!));
  assert.ok(!('text' in fingerprint!));
  assert.ok(stable!.ok && stable!.text.includes('旧内容-com.test.stable'));
  assert.ok(!JSON.stringify(result).includes('旧内容-com.test.token'));
  assert.ok(!JSON.stringify(result).includes('旧内容-com.test.fingerprint'));
  assert.equal(calls.filter((c) => c.action === 'focus').length, 3);
  assert.equal(calls.filter((c) => c.action === 'inspect').length, 6);
});

test('单目标失败明确且不连累其他目标，不降级或自动重放', async () => {
  const { ax, calls } = makeAx((action, args) => {
    const bundleId = String(args.bundleId);
    if (action === 'focus') {
      if (bundleId === 'com.test.throwfocus') throw Error('secret focus token');
      return { bundleId, pid: bundleId === 'com.test.ok' ? 404 : 444 };
    }
    if (action === 'inspect') {
      if (bundleId === 'com.test.throwinspect') throw Error('secret inspect token');
      return {
        bundleId,
        pid: args.pid,
        window: `win-${bundleId}`,
        exactTitle: bundleId !== 'com.test.mismatch',
        title: bundleId === 'com.test.mismatch' ? '另一个窗口' : args.exactTitle,
        elements: [{ role: 'AXStaticText', value: `内容-${bundleId}` }],
      };
    }
    throw Error('unexpected');
  });
  const signal = new AbortController().signal;
  const result = await crossRead(
    {
      targets: [
        { bundleId: 'com.test.throwfocus', title: '焦点失败' },
        { bundleId: 'com.test.mismatch', title: '标题不符' },
        { bundleId: 'com.test.throwinspect', title: '读取失败' },
        { bundleId: 'com.test.ok', title: '正常窗口' },
      ],
    },
    ax,
    signal,
    guardOf(signal),
  );
  assert.deepEqual(
    result.results.map((item) => [item.bundleId, item.ok]),
    [
      ['com.test.throwfocus', false],
      ['com.test.mismatch', false],
      ['com.test.throwinspect', false],
      ['com.test.ok', true],
    ],
  );
  const text = JSON.stringify(result);
  assert.ok(!text.includes('secret focus token'));
  assert.ok(!text.includes('secret inspect token'));
  assert.ok(text.includes('内容-com.test.ok'));
  for (const item of result.results) {
    if (!item.ok) assert.ok(item.error.length > 0);
  }
  // 失败目标只尝试一次 focus；inspect 失败不降级到前台，也不无 PID 重试。
  assert.equal(calls.filter((c) => c.action === 'focus').length, 4);
  for (const call of calls.filter((c) => c.action === 'inspect')) {
    assert.equal(typeof call.args.pid, 'number');
    assert.equal(typeof call.args.exactTitle, 'string');
    assert.equal('window' in call.args, false);
  }
  const badPidSignal = new AbortController().signal;
  const badPid = makeAx((action, args) =>
    action === 'focus' ? { bundleId: args.bundleId, pid: 0 } : { bundleId: args.bundleId },
  );
  const bad = await crossRead(
    { targets: [{ bundleId: 'com.test.badpid', title: '无效 PID' }] },
    badPid.ax,
    badPidSignal,
    guardOf(badPidSignal),
  );
  assert.equal(bad.results[0]!.ok, false);
  assert.equal(badPid.calls.filter((c) => c.action === 'inspect').length, 0);
});

test('输入校验严格，非法参数在调用任何原生能力前整体拒绝', async () => {
  const { ax, calls } = makeAx(() => {
    throw Error('不应调用');
  });
  const signal = new AbortController().signal;
  const valid = { bundleId: 'com.test.app', title: '窗口' };
  const invalid: unknown[] = [
    {},
    { targets: [] },
    { targets: Array.from({ length: 5 }, () => valid) },
    { targets: 'com.test.app' },
    { targets: [{ bundleId: 'not-a-bundle', title: '窗口' }] },
    { targets: [{ bundleId: 'com.test.app/', title: '窗口' }] },
    { targets: [{ bundleId: 'com.test.app', title: '   ' }] },
    { targets: [{ bundleId: 'com.test.app', title: '第一行\n第二行' }] },
    { targets: [{ bundleId: 'com.test.app', title: '窗口', extra: true }] },
    { targets: [valid], extra: true },
    { targets: [valid, null] },
  ];
  for (const args of invalid) {
    await assert.rejects(() => crossRead(args as Record<string, unknown>, ax, signal, guardOf(signal)));
  }
  assert.equal(calls.length, 0);
});

test('标题以 title 精确匹配或 exactTitle:true 核对，exactTitle:false 拒绝', async () => {
  const pids: Record<string, number> = {
    'com.test.legacy': 501,
    'com.test.false': 502,
    'com.test.mismatch': 503,
  };
  const { ax } = makeAx((action, args) => {
    if (action === 'focus') return { bundleId: args.bundleId, pid: pids[String(args.bundleId)] };
    const bundleId = String(args.bundleId);
    const base = {
      bundleId,
      pid: args.pid,
      window: `win-${bundleId}`,
      title: args.exactTitle,
      elements: [{ role: 'AXStaticText', value: '内容' }],
    };
    if (bundleId === 'com.test.legacy') return base;
    if (bundleId === 'com.test.false') return { ...base, exactTitle: false };
    return { ...base, exactTitle: true, title: '其他窗口' };
  });
  const signal = new AbortController().signal;
  const result = await crossRead(
    {
      targets: [
        { bundleId: 'com.test.legacy', title: '仅标题字段' },
        { bundleId: 'com.test.false', title: '显式不匹配' },
        { bundleId: 'com.test.mismatch', title: '标题字段不符' },
      ],
    },
    ax,
    signal,
    guardOf(signal),
  );
  assert.deepEqual(
    result.results.map((item) => item.ok),
    [true, false, false],
  );
  for (const item of result.results) if (!item.ok) assert.match(item.error, /标题/);
});

test('权限取消或信号中止立即终止整个批量，不读取后续目标', async () => {
  let cancelled = false;
  const pids: Record<string, number> = { 'com.test.one': 601, 'com.test.two': 602 };
  const first = makeAx((action, args) => {
    if (action === 'focus') return { bundleId: args.bundleId, pid: pids[String(args.bundleId)] };
    const bundleId = String(args.bundleId);
    const snapshot = {
      bundleId,
      pid: args.pid,
      window: `win-${bundleId}`,
      exactTitle: true,
      elements: [{ role: 'AXStaticText', value: '内容' }],
    };
    if (bundleId === 'com.test.one') cancelled = true;
    return snapshot;
  });
  const signal = new AbortController().signal;
  const guard = () => {
    if (cancelled) throw Error('权限已取消');
  };
  await assert.rejects(
    () =>
      crossRead(
        {
          targets: [
            { bundleId: 'com.test.one', title: '第一目标' },
            { bundleId: 'com.test.two', title: '第二目标' },
          ],
        },
        first.ax,
        signal,
        guard,
      ),
    /权限已取消/,
  );
  assert.equal(first.calls.filter((c) => c.action === 'focus').length, 1);
  assert.ok(!first.calls.some((c) => c.args.bundleId === 'com.test.two'));

  const controller = new AbortController();
  const second = makeAx((action, args) => {
    if (action === 'focus') return { bundleId: args.bundleId, pid: 701 };
    controller.abort();
    return {
      bundleId: args.bundleId,
      pid: args.pid,
      window: 'win',
      exactTitle: true,
      elements: [],
    };
  });
  await assert.rejects(() =>
    crossRead(
      {
        targets: [
          { bundleId: 'com.test.one', title: '第一目标' },
          { bundleId: 'com.test.two', title: '第二目标' },
        ],
      },
      second.ax,
      controller.signal,
      guardOf(controller.signal),
    ),
  );
  assert.equal(second.calls.filter((c) => c.action === 'focus').length, 1);
  assert.ok(!second.calls.some((c) => c.args.bundleId === 'com.test.two'));
});

test('返回文本有界，四目标上限可用', async () => {
  const { ax } = makeAx((action, args) => {
    if (action === 'focus') return { bundleId: args.bundleId, pid: 801 };
    return {
      bundleId: args.bundleId,
      pid: args.pid,
      window: `win-${args.bundleId}`,
      exactTitle: true,
      elements: Array.from({ length: 200 }, (_, index) => ({
        role: 'AXStaticText',
        value: `row-${index}-${'x'.repeat(600)}`,
      })),
      content: `尾部标记${'y'.repeat(6000)}`,
    };
  });
  const signal = new AbortController().signal;
  const targets = Array.from({ length: 4 }, (_, index) => ({
    bundleId: `com.test.app${index}`,
    title: `窗口 ${index}`,
  }));
  const result = await crossRead({ targets }, ax, signal, guardOf(signal));
  assert.equal(result.results.length, 4);
  for (const item of result.results) {
    assert.equal(item.ok, true);
    if (!item.ok) continue;
    assert.ok(Array.from(item.text).length <= 4000);
    assert.ok(!item.text.includes('row-199-'));
    assert.ok(!item.text.includes('尾部标记'));
  }
});

test('OCR 仅在视觉授权下读取指定窗口两次，过滤图片，变化后不返回旧识别结果', async () => {
  const signal = new AbortController().signal;
  const target = { bundleId: 'com.example.Inventory', title: 'Inventory', visual: true };
  const args = { targets: [target] };
  let change = false,
    scans = 0;
  const { ax, calls } = makeAx((action) => {
    if (action === 'focus') return { pid: 13, bundleId: target.bundleId };
    if (action === 'inspect')
      return { pid: 13, bundleId: target.bundleId, title: target.title, window: 'w1', elements: [] };
    if (action === 'screenshot')
      return { jpeg: 'hidden_picture', recognized: change && ++scans === 2 ? 'changed' : 'Order A 137' };
    throw Error('意外动作');
  });
  await assert.rejects(crossRead(args, ax, signal, guardOf(signal)), /截图权限/);
  assert.equal(calls.length, 0);
  const receipt = await crossRead(args, ax, signal, guardOf(signal), true);
  assert.match(JSON.stringify(receipt), /Order A 137/);
  assert.doesNotMatch(JSON.stringify(receipt), /hidden_picture|w1/);
  assert.deepEqual(
    calls.map((v) => v.action),
    ['focus', 'inspect', 'screenshot', 'inspect', 'screenshot'],
  );
  change = true;
  const changed = await crossRead(args, ax, signal, guardOf(signal), true);
  assert.equal(changed.results[0].ok, false);
  assert.doesNotMatch(JSON.stringify(changed), /Order A 137|changed|hidden_picture/);
});
