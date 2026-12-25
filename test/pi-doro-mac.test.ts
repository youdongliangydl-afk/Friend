import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DoroMac } from '../src/pi/doro-mac';
import { DoroTriggers, type TriggerHost } from '../src/pi/doro-triggers';

type Args = Record<string, unknown>;
type AxAction = 'focus' | 'status' | 'access' | 'inspect' | 'press' | 'setText';
type AxImpl = (action: AxAction, args: Args, signal: AbortSignal) => unknown;
type Snapshot = {
  bundleId: string;
  pid: number;
  window: string;
  elements: { id: string; canPress?: boolean; canSet?: boolean }[];
};

const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  bundleId: 'com.apple.TextEdit',
  pid: 42,
  window: 'main',
  elements: [{ id: 'click', canPress: true }, { id: 'type', canSet: true }, { id: 'label' }],
  ...overrides,
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function makeHarness(
  options: {
    allowed?: (owner: string) => boolean;
    inspect?: () => Snapshot;
    seed?: (db: DatabaseSync) => void;
  } = {},
) {
  const db = new DatabaseSync(':memory:');
  options.seed?.(db);
  const clock = { t: 1_000_000 };
  const allowed = options.allowed ?? ((owner: string) => owner === 'alice');
  const calls = {
    ax: [] as { action: AxAction; args: Args }[],
    apps: [] as { action: string; args: Args }[],
  };
  const briefs = {
    running: false,
    starts: [] as [string, boolean, boolean][],
    cancels: 0,
    start(owner: string, a: boolean, b: boolean) {
      briefs.starts.push([owner, a, b]);
    },
    cancel() {
      briefs.cancels++;
    },
  };
  const inspectImpl = options.inspect ?? (() => snapshot());
  let axImpl: AxImpl = (action) => {
    if (action === 'status' || action === 'access') return { accessibility: true };
    if (action === 'inspect') return inspectImpl();
    return { ok: true };
  };
  const ax = (action: AxAction, args: Args, signal: AbortSignal) => {
    calls.ax.push({ action, args });
    return Promise.resolve(axImpl(action, args, signal));
  };
  const application = async (action: string, args: Args, _signal: AbortSignal) => {
    calls.apps.push({ action, args });
    return { action, args };
  };
  const mac = new DoroMac(
    db,
    briefs as never,
    allowed,
    () => clock.t,
    ax as never,
    application as never,
  );

  const settings = (
    action: 'read' | 'save' | 'halt' | 'access',
    patch?: Record<string, unknown>,
    owner = 'alice',
  ) => mac.settings({ ownerId: owner, action, ...(patch === undefined ? {} : { patch }) } as never);

  const call = (
    request: string,
    name: string,
    args: Args = {},
    opts: { owner?: string; signal?: AbortSignal; valid?: () => boolean } = {},
  ) =>
    mac.call(
      opts.owner ?? 'alice',
      request,
      name,
      args,
      opts.signal ?? new AbortController().signal,
      opts.valid ?? (() => true),
    ) as Promise<Record<string, unknown>>;

  return {
    mac,
    db,
    clock,
    calls,
    briefs,
    settings,
    call,
    flush,
    setAx(impl: AxImpl) {
      axImpl = impl;
    },
  };
}

test('调用身份：拒绝非当前用户、空请求与失效请求', async () => {
  const h = makeHarness();
  await assert.rejects(h.call('', 'mac_inspect', {}), /当前个人助理主对话/);
  await assert.rejects(h.call('req-1', 'mac_inspect', {}, { owner: 'bob' }), /当前个人助理主对话/);
  await assert.rejects(h.call('req-1', 'mac_inspect', {}, { valid: () => false }), /当前个人助理主对话/);
  assert.deepEqual(h.calls.ax, []);
  await assert.rejects(h.settings('read', undefined, 'bob'), /重新打开/);
  await assert.rejects(h.mac.settings({ ownerId: 'alice', action: 'unknown' } as never), /重新打开/);

  let valid = true;
  await h.settings('save', { control: 'read' });
  h.setAx((action) => {
    if (action === 'inspect') {
      valid = false;
      return snapshot();
    }
    return { accessibility: true };
  });
  await assert.rejects(h.call('req-2', 'mac_inspect', {}, { valid: () => valid }), /已取消当前电脑操作/);
});

test('授权范围：默认拒绝、策略开关与 app 白名单', async () => {
  const h = makeHarness();
  await assert.rejects(h.call('r1', 'mac_inspect', {}), /操作不被允许/);
  await assert.rejects(h.call('r1', 'mail_list', {}), /操作不被允许/);
  await assert.rejects(h.call('r1', 'calendar_list', {}), /操作不被允许/);

  await h.settings('save', { control: 'read' });
  const inspected = await h.call('r1', 'mac_inspect', {});
  assert.equal(inspected.window, 'main');
  await assert.rejects(
    h.call('r2', 'mac_press', { pid: 42, window: 'main', element: 'click' }),
    /操作不被允许/,
  );
  await assert.rejects(h.call('r3', 'mac_inspect', { app: 'Notepad' }), /不支持此应用/);
  await assert.rejects(
    h.call('r4', 'mail_draft', {
      app: 'TextEdit',
      to: 'a@example.com',
      subject: 's',
      body: 'b',
    }),
    /不支持此应用/,
  );

  h.setAx((action) => (action === 'inspect' ? snapshot({ bundleId: 'com.apple.Preview' }) : snapshot()));
  await assert.rejects(h.call('r5', 'mac_inspect', { app: 'TextEdit' }), /手动切换/);
  await h.settings('save', { control: 'interact' });
  await assert.rejects(h.call('r5', 'mac_inspect', { app: 'TextEdit' }), /目标窗口已变化/);

  h.setAx((action) => (action === 'inspect' || action === 'focus' ? snapshot() : { accessibility: true }));
  const allowedApp = await h.call('r6', 'mac_inspect', { app: 'TextEdit' });
  assert.equal(allowedApp.bundleId, 'com.apple.TextEdit');
  assert.deepEqual(h.calls.ax.slice(-2), [
    { action: 'focus', args: { bundleId: 'com.apple.TextEdit' } },
    { action: 'inspect', args: { pid: 42, bundleId: 'com.apple.TextEdit' } },
  ]);

  await assert.rejects(h.settings('save', { calendar: true }), /策略无效/);
  await assert.rejects(h.settings('save', { watchCalendar: true }), /策略无效/);
  await h.settings('save', { mail: 'read' });
  await h.call('m1', 'mail_list', { limit: 5 });
  assert.deepEqual(h.calls.apps.at(-1), { action: 'mail_list', args: { limit: 5 } });
  await assert.rejects(
    h.call('m2', 'mail_draft', { to: 'a@example.com', subject: 's', body: 'b' }),
    /操作不被允许/,
  );
  await assert.rejects(h.call('c1', 'calendar_list', { days: 3 }), /操作不被允许/);

  await h.settings('save', { mail: 'draft' });
  await h.call('m3', 'mail_draft', { to: 'a@example.com', subject: 's', body: 'b' });
  assert.equal(h.calls.apps.at(-1)?.action, 'mail_draft');
});

test('控件凭据一次性且绑定请求、窗口、pid 与控件权限', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  const pressArgs = { pid: 42, window: 'main', element: 'click' };

  await h.call('req-1', 'mac_inspect', {});
  const first = await h.call('req-1', 'mac_press', pressArgs);
  assert.equal(first.ok, true);
  await assert.rejects(h.call('req-1', 'mac_press', pressArgs), /未核对/);

  await h.call('req-1', 'mac_inspect', {});
  await assert.rejects(h.call('req-2', 'mac_press', pressArgs), /未核对/);
  // 失败的错配尝试同样消耗凭据。
  await assert.rejects(h.call('req-1', 'mac_press', pressArgs), /未核对/);

  await h.call('req-3', 'mac_inspect', {});
  await assert.rejects(h.call('req-3', 'mac_press', { pid: 43, window: 'main', element: 'click' }), /未核对/);

  await h.call('req-4', 'mac_inspect', {});
  await assert.rejects(
    h.call('req-4', 'mac_press', { pid: 42, window: 'other', element: 'click' }),
    /未核对/,
  );

  await h.call('req-5', 'mac_inspect', {});
  await assert.rejects(h.call('req-5', 'mac_press', { pid: 42, window: 'main', element: 'label' }), /未核对/);

  await h.call('req-6', 'mac_inspect', {});
  const inserted = await h.call('req-6', 'mac_insert', {
    pid: 42,
    window: 'main',
    element: 'type',
    text: 'hello',
  });
  assert.equal(inserted.verified, true);
  await assert.rejects(
    h.call('req-6', 'mac_insert', {
      pid: 42,
      window: 'main',
      element: 'type',
      text: 'again',
    }),
    /未核对/,
  );

  h.setAx((action) => (action === 'inspect' ? snapshot({ window: 'second' }) : { accessibility: true }));
  await h.call('req-7', 'mac_inspect', {});
  await assert.rejects(h.call('req-7', 'mac_press', pressArgs), /未核对/);

  assert.equal(h.calls.ax.filter((entry) => entry.action === 'press').length, 1);
});

test('控件凭据 45 秒过期', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  const pressArgs = { pid: 42, window: 'main', element: 'click' };

  await h.call('req-1', 'mac_inspect', {});
  h.clock.t += 45_000;
  const boundary = await h.call('req-1', 'mac_press', pressArgs);
  assert.equal(boundary.ok, true);

  await h.call('req-2', 'mac_inspect', {});
  h.clock.t += 45_001;
  await assert.rejects(h.call('req-2', 'mac_press', pressArgs), /已过期/);
});

test('halt 中止在途操作并保持暂停，修改策略不恢复', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let inspectSignal!: AbortSignal;
  h.setAx((action, _args, signal) => {
    if (action === 'inspect') {
      inspectSignal = signal;
      entered();
      return new Promise((_, reject) => {
        const abort = () => reject(signal.reason ?? new Error('aborted'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
    }
    return { accessibility: true };
  });

  const pending = h.call('req-1', 'mac_inspect', {});
  const rejected = assert.rejects(pending);
  await started;
  const halted = await h.settings('halt');
  assert.equal(halted.paused, true);
  await rejected;
  assert.equal(inspectSignal.aborted, true);

  const patched = await h.settings('save', { control: 'interact' });
  assert.equal(patched.paused, true);
  assert.equal(patched.policy.control, 'interact');

  const resumed = await h.settings('save', {});
  assert.equal(resumed.paused, false);
  assert.equal(resumed.policy.control, 'interact');
});

test('halt 清除已核对控件，恢复后旧凭据不可用', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  await h.call('req-1', 'mac_inspect', {});
  await h.settings('halt');
  await h.settings('save', {});
  await assert.rejects(h.call('req-1', 'mac_press', { pid: 42, window: 'main', element: 'click' }), /未核对/);
});

test('reset 清除策略与控件凭据，并中止在途操作', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });

  let pressSignal!: AbortSignal;
  h.setAx((action, _args, signal) => {
    if (action === 'press') {
      pressSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
          once: true,
        });
      });
    }
    if (action === 'inspect') return snapshot();
    if (action === 'status' || action === 'access') return { accessibility: true };
    return { ok: true };
  });
  await h.call('req-1', 'mac_inspect', {});
  const pending = h.call('req-1', 'mac_press', {
    pid: 42,
    window: 'main',
    element: 'click',
  });
  const rejected = assert.rejects(pending);

  const cancelsBefore = h.briefs.cancels;
  h.mac.reset('alice');
  await rejected;
  assert.equal(pressSignal.aborted, true);
  assert.equal(h.briefs.cancels, cancelsBefore + 1);

  const state = await h.settings('read');
  assert.equal(state.policy.control, 'off');
  assert.deepEqual(state.policy, { control: 'off', mail: 'off', visual: false });
  assert.equal(state.paused, false);
  assert.equal(state.lastAction, undefined);
  assert.ok(!('watchConnected' in state));

  await h.settings('save', { control: 'interact' });
  await assert.rejects(h.call('req-1', 'mac_press', { pid: 42, window: 'main', element: 'click' }), /未核对/);
});

test('旧策略中的日历授权被去掉，其他选择保留', async () => {
  const h = makeHarness({
    seed: (db) => {
      db.exec(
        'CREATE TABLE IF NOT EXISTS doro_mac(owner TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT',
      );
      db.prepare('INSERT INTO doro_mac(owner,data) VALUES(?,?)').run(
        'alice',
        JSON.stringify({
          sharedDesktop: false,
          policy: {
            control: 'read',
            mail: 'draft',
            calendar: true,
            watchCalendar: true,
            visual: true,
          },
          paused: false,
        }),
      );
    },
  });
  const migrated = JSON.parse(
    (h.db.prepare('SELECT data FROM doro_mac WHERE owner=?').get('alice') as { data: string }).data,
  ).policy;
  assert.deepEqual(migrated, { control: 'read', mail: 'draft', visual: true });
  assert.ok(!('calendar' in migrated) && !('watchCalendar' in migrated));

  const state = await h.settings('read');
  assert.deepEqual(state.policy, { control: 'read', mail: 'draft', visual: true });
  assert.ok(!('calendar' in state.policy) && !('watchCalendar' in state.policy));

  const row = h.db.prepare('SELECT data FROM doro_mac WHERE owner=?').get('alice') as
    | { data: string }
    | undefined;
  assert.ok(row);
  const storedPolicy = JSON.parse(row.data).policy;
  assert.deepEqual(storedPolicy, { control: 'read', mail: 'draft', visual: true });
  assert.ok(!('calendar' in storedPolicy) && !('watchCalendar' in storedPolicy));

  await assert.rejects(h.call('r1', 'calendar_list', {}), /操作不被允许/);
  await assert.rejects(h.settings('save', { calendar: true }), /策略无效/);
  await assert.rejects(h.settings('save', { watchCalendar: true }), /策略无效/);
  await h.call('m1', 'mail_list', { limit: 1 });
  assert.deepEqual(h.calls.apps.at(-1), { action: 'mail_list', args: { limit: 1 } });
});

test('旧日历联动被清除，不可显示或执行，也拒绝新的日历绑定', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS pi_doro_triggers(
    owner TEXT NOT NULL, source TEXT NOT NULL, task TEXT NOT NULL, stamp TEXT NOT NULL,
    pending INTEGER, last_run INTEGER, PRIMARY KEY(owner,source), UNIQUE(owner,task)
  ) STRICT`);
  const insertLegacy = () =>
    db
      .prepare('INSERT INTO pi_doro_triggers(owner,source,task,stamp,pending,last_run) VALUES(?,?,?,?,?,?)')
      .run('alice', 'calendar', 'task-1', 'old-stamp', 500, 100);
  insertLegacy();
  let launched = 0;
  const host: TriggerHost = {
    schedules: {
      triggered: () => {
        throw new Error('不得执行旧日历联动');
      },
    } as never,
    candidates: () => [
      { taskId: 'task-1', title: '任务', goal: '目标', schedule: '每天 9:00', scope: {} },
    ],
    busy: () => false,
    launch: () => {
      launched++;
    },
  };
  const triggers = new DoroTriggers(db, host);
  const countLegacy = () =>
    (db.prepare("SELECT COUNT(*) AS n FROM pi_doro_triggers WHERE source='calendar'").get() as {
      n: number;
    }).n;
  assert.equal(countLegacy(), 0);

  insertLegacy();
  assert.deepEqual(
    triggers.view('alice', 'folder', 'identity').choices.map((c) => c.taskId),
    ['task-1'],
  );
  assert.deepEqual(triggers.view('alice', 'calendar' as never, 'identity'), { choices: [] });
  assert.equal(countLegacy(), 0);

  insertLegacy();
  triggers.observe('alice', 'calendar' as never, 900);
  triggers.drain('alice', 'calendar' as never, 'identity', 1_000);
  assert.equal(launched, 0);
  assert.equal(countLegacy(), 0);

  assert.throws(
    () => triggers.bind('alice', { source: 'calendar' as never, taskId: null }),
    /变化来源/,
  );
  assert.throws(
    () =>
      triggers.bind('alice', {
        source: 'calendar' as never,
        taskId: 'task-1',
        stamp: 'old-stamp',
      }),
    /变化来源/,
  );
});
