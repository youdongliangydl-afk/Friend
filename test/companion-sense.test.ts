import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { CompanionPrefs, SenseRule } from '../src/pi/companion-contract';
import { createCompanionSense, type SenseRecord, type SenseWindow } from '../src/pi/companion-sense';

const app = { bundle: 'org.example.Document', name: '合成文档' };
const other = { bundle: 'org.example.Other', name: '另一应用' };
const window = { ...app, pid: 47, token: 'b'.repeat(64), title: '演练窗口' } satisfies SenseWindow;
const jpeg = '/9j/2Q==';
const opts = { signal: new AbortController().signal, check: () => {} };
const now = 510_000;
const rule = (level: SenseRule['level'], vision = false): SenseRule => ({ ...app, level, vision });

function prefs(overrides: Partial<CompanionPrefs> = {}): CompanionPrefs {
  const grant = { enabled: false, updatedAt: 0, scope: '' };
  return {
    welcome: 'skipped', name: '', role: '', focus: [], exclude: [], proactive: false,
    mode: 'balanced', modelId: '', important: false, urgent: false,
    sensing: true, suspended: false, autoContext: true, apps: [rule('content')],
    grants: { lark: grant, files: grant, browser: grant, calendar: grant, mail: grant, work: grant },
    modelGrants: {}, shortcut: '', login: false, ...overrides,
  };
}

test('only enabled sensing with positive app rules reaches the capture bridge', async () => {
  let calls = 0;
  const sense = createCompanionSense(async () => { calls++; return {}; }, () => now);
  for (const patch of [
    { sensing: false }, { suspended: true }, { suspendedUntil: now + 1 },
    { apps: [] }, { apps: [rule('deny', true)] },
    { apps: [rule('content'), { ...rule('deny'), bundle: app.bundle.toLowerCase() }] },
  ]) {
    assert.equal(await sense.captureContext(prefs(patch), opts), undefined);
    assert.equal(await sense.captureContext(prefs(patch), { ...opts, background: true }), undefined);
    assert.equal(await sense.captureContext(prefs(patch), { ...opts, manual: true, target: window }), undefined);
    assert.deepEqual(await sense.listSenseWindows(prefs(patch), opts), []);
  }
  assert.equal(calls, 0);
  await sense.captureContext(prefs({ suspendedUntil: now }), opts);
  assert.equal(calls, 1);
});

test('auto-reference preference is independent of manual and background sensing', async () => {
  const requests: Record<string, unknown>[] = [];
  const sense = createCompanionSense(async (action, request) => {
    assert.equal(action, 'companionSenseCapture');
    requests.push(request);
    return { context: { ...app, title: '演练窗口', text: '合成正文' }, level: 'content' };
  }, () => now);
  const disabled = prefs({ autoContext: false });
  assert.equal(await sense.captureContext(disabled, opts), undefined);
  assert.equal(requests.length, 0);
  assert.equal((await sense.captureContext(disabled, { ...opts, background: true }))?.text, '合成正文');
  assert.equal((await sense.captureContext(disabled, { ...opts, manual: true, target: window }))?.text, '合成正文');
  assert.deepEqual(requests.map(request => request.manual), [false, true]);
});

test('implicit context never requests pixels at any level, even with a visual grant', async () => {
  for (const level of ['app', 'window', 'content'] as const) {
    for (const vision of [false, true]) {
      let sent: unknown;
      const records: SenseRecord[] = [];
      const sense = createCompanionSense(async (_action, request) => {
        sent = request.rules;
        return { context: { ...app, title: '演练窗口', text: '合成正文', jpeg }, level };
      }, () => now);
      const sample = await sense.captureContext(prefs({ apps: [rule(level, vision)] }), {
        ...opts, onRecord: record => records.push(record),
      });
      assert.deepEqual(sent, [{ bundle: app.bundle, level, vision: false }]);
      assert.deepEqual(sample, {
        ...app, at: now,
        ...(level !== 'app' && { title: '演练窗口' }),
        ...(level === 'content' && { text: '合成正文' }),
      });
      assert.deepEqual(records, [{ ...app, at: now, level }]);
    }
  }
});

test('the manual picker lists only permitted windows and requests just its selected target', async () => {
  const sense = createCompanionSense(async (action, request) => {
    if (action === 'companionSenseWindows') {
      assert.deepEqual(request.rules, [{ bundle: app.bundle, level: 'content', vision: false }]);
      return { windows: [{ ...window, text: '预览中的非元数据', jpeg }, { ...window, ...other }, { ...window, pid: -1 }] };
    }
    assert.equal(action, 'companionSenseCapture');
    assert.deepEqual(request, {
      rules: [{ bundle: app.bundle, level: 'content', vision: false }],
      manual: true, target: { bundle: app.bundle, pid: window.pid, token: window.token },
    });
    return { context: { ...app, title: window.title, text: '合成正文', jpeg }, level: 'content' };
  }, () => now);
  const config = prefs({ apps: [rule('content', true), { ...other, level: 'app', vision: true }] });
  assert.deepEqual(await sense.listSenseWindows(config, opts), [window]);
  assert.equal(await sense.captureContext(config, { ...opts, target: window }), undefined);
  assert.deepEqual(await sense.captureContext(config, { ...opts, manual: true, target: window }), {
    ...app, at: now, title: window.title, text: '合成正文',
  });
});

test('text-only overlay capture omits the visual request and payload', async () => {
  const sense = createCompanionSense(async (_action, request) => {
    assert.deepEqual(request.rules, [{ bundle: app.bundle, level: 'app', vision: false }]);
    return { context: { ...app, jpeg }, level: 'app' };
  }, () => now);
  assert.deepEqual(await sense.captureContext(prefs({ apps: [rule('app', true)] }), { ...opts, textOnly: true }), {
    ...app, at: now,
  });
});

test('rejects a different app, excessive depth, or loss of the selected window', async () => {
  for (const response of [
    { context: other, level: 'app' },
    { context: { ...app, text: '超范围正文' }, level: 'content' },
    { context: app, level: 'app' },
  ]) {
    const sense = createCompanionSense(async () => response, () => now);
    const records: SenseRecord[] = [];
    assert.equal(await sense.captureContext(prefs({ apps: [rule('window')] }), {
      ...opts, manual: true, target: window, onRecord: record => records.push(record),
    }), undefined);
    assert.deepEqual(records, []);
  }
});

test('sensitive surfaces return only a generic skipped record', async () => {
  const records: SenseRecord[] = [];
  const sense = createCompanionSense(async () => ({
    protected: true, context: { ...app, text: '合成私密表单' }, level: 'content',
  }), () => now);
  assert.equal(await sense.captureContext(prefs(), { ...opts, onRecord: record => records.push(record) }), undefined);
  assert.deepEqual(records, [{ name: '敏感页面', at: now, skipped: true }]);
});

test('drops in-flight capture and picker results after lock, abort or a grant change', async () => {
  for (const invalidate of ['lock', 'abort', 'grant'] as const) {
    const abort = new AbortController();
    const config = prefs();
    let locked = false;
    let finish!: (result: Record<string, unknown>) => void;
    const sense = createCompanionSense(() => new Promise(resolve => { finish = resolve; }), () => now);
    const records: SenseRecord[] = [];
    const options = {
      signal: abort.signal,
      check: () => { if (locked) throw Error('锁屏'); },
      onRecord: (record: SenseRecord) => records.push(record),
    };
    const pending = sense.captureContext(config, options);
    if (invalidate === 'lock') locked = true;
    if (invalidate === 'abort') abort.abort();
    if (invalidate === 'grant') config.apps[0] = rule('deny');
    finish({ context: { ...app, text: '迟到正文' }, level: 'content' });
    assert.equal(await pending, undefined);
    assert.deepEqual(records, []);

    locked = false;
    const windows = sense.listSenseWindows(prefs(), { ...opts, check: options.check });
    locked = true;
    finish({ windows: [window] });
    assert.deepEqual(await windows, []);
  }
});

test('losing live permission aborts an in-flight helper before it replies', async () => {
  let permitted = true;
  let helperSignal: AbortSignal | undefined;
  const sense = createCompanionSense((_action, _args, signal) => new Promise(resolve => {
    helperSignal = signal;
    signal.addEventListener('abort', () => resolve({ context: app, level: 'app' }), { once: true });
  }));
  const result = sense.captureContext(prefs(), {
    ...opts, check: () => { if (!permitted) throw Error('已撤销许可'); },
  });
  permitted = false;
  const timedOut = Symbol('helper did not receive cancellation');
  assert.equal(await Promise.race([result, delay(800, timedOut, { ref: true })]), undefined);
  assert.equal(helperSignal?.aborted, true);
});

test('system inventory and permission preflight expose only supported fields and fail closed', async () => {
  const sense = createCompanionSense(async (action) => {
    if (action === 'companionSenseApps') {
      return { apps: [{ ...app, path: '/fixture', pid: 5 }, app, other, { ...other, bundle: '' }] };
    }
    assert.equal(action, 'companionSenseStatus');
    return { app: true, window: true, content: true, vision: false, locked: false, inputMonitoring: true };
  });
  assert.deepEqual(await sense.listSenseApps(), [app, other]);
  assert.deepEqual(await sense.senseSystemStatus(), {
    app: true, window: true, content: true, vision: false, locked: false,
  });
  const unavailable = createCompanionSense(async () => { throw Error('无本机桥接'); });
  assert.deepEqual(await unavailable.listSenseApps(), []);
  assert.deepEqual(await unavailable.senseSystemStatus(), {
    app: false, window: false, content: false, vision: false, locked: false,
  });
});

test('only an explicit permitted window preview may request pixels, never passive work or clipboard input', async () => {
  const calls: Record<string, unknown>[] = [];
  const sense = createCompanionSense(async (_action, request) => {
    calls.push(request);
    return { context: { ...app, title: window.title, text: '合成正文', jpeg }, level: 'content' };
  }, () => now);
  const config = prefs({ apps: [rule('content', true)] });
  const preview = { ...opts, manual: true, target: window, previewVision: true };
  for (const flags of [{ manual: false }, { target: undefined }, { background: true }, { textOnly: true }])
    assert.equal(await sense.captureContext(config, { ...preview, ...flags }), undefined);
  assert.equal(await sense.captureContext(prefs(), preview), undefined);
  assert.equal(calls.length, 0);
  const result = await sense.captureContext(config, preview);
  assert.equal(result?.image, 'data:image/jpeg;base64,' + jpeg);
  assert.equal(result?.text, undefined);
  assert.equal(calls[0].previewVision, true);
  assert.deepEqual(calls[0].rules, [{ bundle: app.bundle, level:'content', vision: true }]);
  await sense.captureContext(config, { ...opts, textOnly: true });
  await sense.captureContext(config, { ...opts, textOnly: true, background: true });
  assert.equal(calls[1].preferSelection, true);
  assert.equal(calls[2].preferSelection, undefined);
  for (const request of calls.slice(1)) {
    assert.equal(request.previewVision, undefined);
    assert.deepEqual(request.rules, [{ bundle: app.bundle, level:'content', vision: false }]);
  }
});
