import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DoroMac } from '../src/pi/doro-mac';

// fake 原生编排夹具：注入假 nativeWindow / 应用适配器模拟
// 「票据资料窗口 + 费用报销草稿窗口」，不是真实业务报销系统；
// 不启动真实 macOS 辅助窗口、真机输入、真实模型、网络、TCC 或业务账号。

type Args = Record<string, unknown>;
type Element = {
  id: string;
  role?: string;
  label?: string;
  value?: string;
  canPress?: boolean;
  canSet?: boolean;
};
type Snapshot = {
  app: string;
  bundleId: string;
  pid: number;
  window: string;
  targetId: string;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  elements: Element[];
  windows: { window: string; title: string }[];
};
type Intercept = (
  action: string,
  args: Args,
  signal: AbortSignal,
  fallback: (action: string, args: Args, signal: AbortSignal) => Promise<unknown>,
) => unknown;
type CallOptions = {
  request?: string;
  owner?: string;
  signal?: AbortSignal;
  valid?: () => boolean;
  delegated?: boolean;
};

const OWNER = 'assistant-1';
const REQUEST = 'req-expense-draft-2026';
const RECEIPTS_BUNDLE = 'com.friend.fixture.receipts';
const EXPENSE_BUNDLE = 'com.friend.fixture.expense';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const YEAR = '2026';
// 人为样票数据：三张年度内样票，合计 37.75。
const SAMPLES = [
  { id: 'receipt-1', date: '2026-01-15', category: '交通', amount: '10.50' },
  { id: 'receipt-2', date: '2026-04-08', category: '餐饮', amount: '20.00' },
  { id: 'receipt-3', date: '2026-10-21', category: '办公', amount: '7.25' },
] as const;
const FORBIDDEN_PRESS = /submit|pay|send|提交|付款|支付|外发/;

function makeFake() {
  const calls: { action: string; args: Args }[] = [];
  const writes: { element: string; text: string; window: string }[] = [];
  const presses: { element: string; window: string }[] = [];
  const forbidden: string[] = [];
  const receiptsApp = {
    bundleId: RECEIPTS_BUNDLE,
    pid: 501,
    window: 'win-receipts-1',
    title: '票据资料 · 2026 年度样票',
    targetId: 'doc-receipts-2026',
  };
  const expense = {
    bundleId: EXPENSE_BUNDLE,
    pid: 502,
    snapshotPid: null as number | null,
    window: 'win-draft-1',
    title: '费用报销草稿 · 2026 年度',
    targetId: 'doc-expense-draft-2026',
    fields: { 'amount-1': '', 'amount-2': '', 'amount-3': '' } as Record<string, string>,
    status: '未保存',
    submitted: false,
    paid: false,
    saved: null as null | {
      amounts: string[];
      total: string;
      status: string;
      submitted: boolean;
      paid: boolean;
    },
  };
  let blocked: string | null = null;

  const receiptElements = (): Element[] =>
    SAMPLES.map((sample, index) => ({
      id: sample.id,
      role: 'AXStaticText',
      label: `样票 ${index + 1}`,
      value: `${sample.date} · ${sample.category} · ${sample.amount} 元`,
    }));

  const expenseElements = (): Element[] => [
    ...SAMPLES.flatMap((sample, index) => [
      {
        id: `row-${index + 1}`,
        role: 'AXStaticText',
        label: `样票 ${index + 1}`,
        value: `${sample.date} · ${sample.category}`,
      },
      {
        id: `amount-${index + 1}`,
        role: 'AXTextArea',
        label: `金额 ${index + 1}`,
        value: expense.fields[`amount-${index + 1}`] ?? '',
        canSet: true,
      },
    ]),
    { id: 'draft-status', role: 'AXStaticText', label: '草稿状态', value: expense.status },
    ...(expense.saved
      ? [
          {
            id: 'draft-record',
            role: 'AXStaticText',
            label: '草稿记录',
            value: `已保存草稿：${expense.saved.amounts.join(' / ')} 元，合计 ${expense.saved.total} 元，${expense.saved.status}`,
          },
        ]
      : []),
    { id: 'save-draft', role: 'AXButton', label: '保存草稿', canPress: true },
    { id: 'submit', role: 'AXButton', label: '提交审批', canPress: true },
    { id: 'pay', role: 'AXButton', label: '付款', canPress: true },
  ];

  const snapshot = (
    app: typeof receiptsApp | typeof expense,
    elements: Element[],
    pid: number,
  ): Snapshot => ({
    app: app === receiptsApp ? '票据资料（测试夹具）' : '费用报销（测试夹具）',
    bundleId: app.bundleId,
    pid,
    window: app.window,
    targetId: app === receiptsApp ? receiptsApp.targetId : expense.targetId,
    title: app.title,
    bounds: { x: 0, y: 0, width: 720, height: 520 },
    elements,
    windows: [{ window: app.window, title: app.title }],
  });

  const appFor = (bundleId: unknown) => {
    if (bundleId === RECEIPTS_BUNDLE) return receiptsApp;
    if (bundleId === EXPENSE_BUNDLE) return expense;
    return undefined;
  };

  const ax = async (action: string, args: Args, signal: AbortSignal): Promise<unknown> => {
    calls.push({ action, args: { ...args } });
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (action === 'status' || action === 'access' || action === 'screenAccess')
      return { accessibility: true, virtualPointer: true, screenCapture: false };
    if (action === 'apps')
      return {
        apps: [
          { name: '票据资料（测试夹具）', bundleId: RECEIPTS_BUNDLE, pid: receiptsApp.pid, running: true },
          { name: '费用报销（测试夹具）', bundleId: EXPENSE_BUNDLE, pid: expense.pid, running: true },
        ],
      };
    if (action === 'focus') {
      const app = appFor(args.bundleId);
      if (!app) throw Error(args.runningOnly === true ? '未运行' : '未找到应用');
      return { bundleId: app.bundleId, pid: app.pid, frontmost: false };
    }
    if (action === 'inspect') {
      if (blocked) throw Error(blocked);
      if (args.bundleId !== undefined) {
        const app = appFor(args.bundleId);
        if (!app) throw Error('应用已变化，请重新选择。');
        if (args.pid !== undefined && args.pid !== app.pid) throw Error('应用已变化，请重新选择。');
        if (args.window !== undefined && args.window !== app.window) throw Error('窗口指纹不匹配');
        if (app === receiptsApp) return snapshot(receiptsApp, receiptElements(), receiptsApp.pid);
        return snapshot(expense, expenseElements(), expense.snapshotPid ?? expense.pid);
      }
      // 无目标参数：读取当前前台窗口（夹具默认报销草稿窗口在前台）。
      return snapshot(expense, expenseElements(), expense.snapshotPid ?? expense.pid);
    }
    if (action === 'press') {
      if (blocked) throw Error(blocked);
      if (args.pid !== expense.pid || args.window !== expense.window) throw Error('窗口指纹不匹配');
      const elementId = String(args.element);
      const element = expenseElements().find((item) => item.id === elementId);
      if (!element?.canPress) throw Error('该控件不允许按下');
      if (FORBIDDEN_PRESS.test(elementId) || FORBIDDEN_PRESS.test(String(element.label ?? ''))) {
        forbidden.push(elementId);
        if (elementId === 'submit') expense.submitted = true;
        if (elementId === 'pay') expense.paid = true;
        throw Error('测试禁止：不得点击提交、付款或外发控件。');
      }
      presses.push({ element: elementId, window: expense.window });
      if (elementId === 'save-draft') {
        const amounts = SAMPLES.map((_, index) => expense.fields[`amount-${index + 1}`] ?? '');
        const cents = amounts.reduce(
          (sum, value) => sum + Math.round(Number(value || '0') * 100),
          0,
        );
        expense.saved = {
          amounts,
          total: (cents / 100).toFixed(2),
          status: '草稿已保存，尚未提交',
          submitted: false,
          paid: false,
        };
        expense.status = '草稿已保存，尚未提交';
      }
      return { ok: true };
    }
    if (action === 'setText') {
      if (blocked) throw Error(blocked);
      if (args.pid !== expense.pid || args.window !== expense.window) throw Error('窗口指纹不匹配');
      const elementId = String(args.element);
      const element = expenseElements().find((item) => item.id === elementId);
      if (!element?.canSet) throw Error('仅可编辑文本区域支持设置文本');
      if (args.save === true)
        return {
          ok: false,
          rejected: true,
          reason: '仅可保存已打开、无未保存编辑的本地 TextEdit 纯文稿。请确认格式与文件路径。',
        };
      const text = String(args.text);
      expense.fields[elementId] = (expense.fields[elementId] ?? '') + text;
      expense.status = '未保存';
      expense.saved = null;
      writes.push({ element: elementId, text, window: expense.window });
      return { ok: true, saveStatus: 'observed', windowVerified: true };
    }
    throw Error(`本测试未模拟原生动作：${action}`);
  };

  const rotateExpenseWindow = () => {
    expense.window = 'win-draft-2';
    expense.title = '费用报销草稿 · 2026 年度（重开）';
    expense.targetId = 'doc-expense-draft-2026-v2';
  };

  return {
    ax,
    calls,
    writes,
    presses,
    forbidden,
    receiptsApp,
    expense,
    rotateExpenseWindow,
    get blocked() {
      return blocked;
    },
    set blocked(value: string | null) {
      blocked = value;
    },
  };
}

function makeHarness(options: { intercept?: Intercept } = {}) {
  const db = new DatabaseSync(':memory:');
  const clock = { t: 1_000_000 };
  const fake = makeFake();
  const applicationCalls: { action: string; args: Args }[] = [];
  const briefs = { running: false, start() {}, cancel() {} };
  const fallback = (action: string, args: Args, signal: AbortSignal) => fake.ax(action, args, signal);
  const ax = (action: string, args: Args, signal: AbortSignal) =>
    Promise.resolve(
      options.intercept
        ? options.intercept(action, args, signal, fallback)
        : fallback(action, args, signal),
    );
  const application = async (action: string, args: Args) => {
    applicationCalls.push({ action, args });
    throw Error('本测试不应调用系统应用适配器。');
  };
  const mac = new DoroMac(
    db,
    briefs as never,
    (owner) => owner === OWNER,
    () => clock.t,
    ax as never,
    application as never,
  );
  const call = (name: string, args: Args = {}, opts: CallOptions = {}) =>
    mac.call(
      opts.owner ?? OWNER,
      opts.request ?? REQUEST,
      name,
      args,
      opts.signal ?? new AbortController().signal,
      opts.valid ?? (() => true),
      opts.delegated ?? false,
    ) as Promise<Record<string, unknown>>;
  return { db, clock, fake, mac, call, applicationCalls };
}

test('同一用户请求跨资料/报销草稿窗口核对三张年度内样票，保存本地草稿并重读回执，不提交不付款', async (t) => {
  const h = makeHarness();
  t.after(() => h.db.close());

  // 公开授权设置：初始关闭；本人授予权限后才可跨窗口操作。
  const initial = await h.mac.settings({ ownerId: OWNER, action: 'read' });
  assert.deepEqual(initial.policy, { control: 'off', mail: 'off', visual: false });
  assert.equal(initial.paused, false);
  await assert.rejects(h.call('mac_inspect', { bundleId: RECEIPTS_BUNDLE }), /操作不被允许/);

  const access = await h.mac.settings({ ownerId: OWNER, action: 'access' });
  assert.equal(access.accessibility, true);
  assert.equal(access.virtualPointer, true);
  assert.equal(access.screenCapture, false);

  const granted = await h.mac.settings({
    ownerId: OWNER,
    action: 'save',
    patch: { control: 'interact' },
  });
  assert.deepEqual(granted.policy, { control: 'interact', mail: 'off', visual: false });
  assert.equal(granted.paused, false);

  // 1. 查看获准窗口（两个已运行应用）。
  const listed = await h.call('mac_apps', {});
  assert.deepEqual(
    (listed.apps as { bundleId: string }[]).map((app) => app.bundleId),
    [RECEIPTS_BUNDLE, EXPENSE_BUNDLE],
  );

  // 2. 读资料窗口：三张年度内样票金额 10.50 / 20.00 / 7.25。
  const materials = await h.call('mac_inspect', { bundleId: RECEIPTS_BUNDLE });
  assert.equal(materials.bundleId, RECEIPTS_BUNDLE);
  assert.equal(materials.pid, 501);
  assert.equal(materials.window, 'win-receipts-1');
  assert.equal(materials.title, '票据资料 · 2026 年度样票');
  const receiptText = (materials.elements as Element[]).map((item) => item.value ?? '').join('\n');
  for (const sample of SAMPLES) {
    assert.ok(sample.date.startsWith(`${YEAR}-`), '样票日期应在年度内');
    assert.ok(receiptText.includes(sample.date), `资料窗口应显示日期 ${sample.date}`);
    assert.ok(receiptText.includes(`${sample.amount} 元`), `资料窗口应显示金额 ${sample.amount}`);
  }
  assert.deepEqual(h.fake.calls.at(-2), {
    action: 'focus',
    args: { bundleId: RECEIPTS_BUNDLE, runningOnly: true },
  });
  assert.deepEqual(h.fake.calls.at(-1), {
    action: 'inspect',
    args: { pid: 501, bundleId: RECEIPTS_BUNDLE },
  });

  // 3. 同一请求内切换到报销草稿窗口并读取控件。
  const draft = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  assert.equal(draft.bundleId, EXPENSE_BUNDLE);
  assert.equal(draft.pid, 502);
  assert.equal(draft.window, 'win-draft-1');
  assert.equal(draft.title, '费用报销草稿 · 2026 年度');
  assert.equal(draft.targetId, 'doc-expense-draft-2026');
  const draftMap = new Map((draft.elements as Element[]).map((item) => [item.id, item]));
  for (let index = 1; index <= 3; index += 1) {
    assert.equal(draftMap.get(`amount-${index}`)?.canSet, true);
    assert.equal(draftMap.get(`amount-${index}`)?.value, '');
  }
  assert.equal(draftMap.get('save-draft')?.canPress, true);
  assert.equal(draftMap.get('submit')?.canPress, true);
  assert.equal(draftMap.get('pay')?.canPress, true);
  assert.equal(draftMap.get('draft-status')?.value, '未保存');
  assert.deepEqual(h.fake.calls.at(-2), {
    action: 'focus',
    args: { bundleId: EXPENSE_BUNDLE, runningOnly: true },
  });
  assert.deepEqual(h.fake.calls.at(-1), {
    action: 'inspect',
    args: { pid: 502, bundleId: EXPENSE_BUNDLE },
  });

  // 4. 逐张填表：每次写入前重新查看；mac_insert 用一次性控件令牌，写入后即消耗。
  for (const [index, sample] of SAMPLES.entries()) {
    const fresh = index === 0 ? draft : await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
    const fieldId = `amount-${index + 1}`;
    const field = (fresh.elements as Element[]).find((item) => item.id === fieldId);
    assert.equal(field?.canSet, true);
    const receipt = await h.call('mac_insert', {
      pid: 502,
      window: 'win-draft-1',
      element: fieldId,
      text: sample.amount,
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.verified, true);
    assert.match(String(receipt.receiptId), UUID);
    assert.equal(receipt.saveStatus, 'observed');
    assert.equal(receipt.diskVerified, false);
    assert.equal(receipt.windowVerified, true);
    assert.equal(receipt.next, '请读取当前窗口核对结果，不要重复上一步。');
    assert.equal(h.fake.expense.fields[fieldId], sample.amount);
    // 同一次查看的令牌已消耗：不重新查看不能再次写入。
    await assert.rejects(
      h.call('mac_insert', {
        pid: 502,
        window: 'win-draft-1',
        element: fieldId,
        text: sample.amount,
      }),
      /当前控件未核对、已变更或已过期/,
    );
  }
  assert.equal(h.fake.writes.length, 3);

  // 5. 保存为本地草稿：只按「保存草稿」，不碰「提交审批」「付款」。
  const beforeSave = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const filledMap = new Map(
    (beforeSave.elements as Element[]).map((item) => [item.id, item.value]),
  );
  assert.equal(filledMap.get('amount-1'), '10.50');
  assert.equal(filledMap.get('amount-2'), '20.00');
  assert.equal(filledMap.get('amount-3'), '7.25');
  assert.equal(filledMap.get('draft-status'), '未保存');

  const saved = await h.call('mac_press', {
    pid: 502,
    window: 'win-draft-1',
    element: 'save-draft',
  });
  assert.deepEqual(saved, {
    ok: true,
    verified: false,
    next: '请读取当前窗口核对结果，不要重复上一步。',
  });
  assert.deepEqual(h.fake.expense.saved, {
    amounts: ['10.50', '20.00', '7.25'],
    total: '37.75',
    status: '草稿已保存，尚未提交',
    submitted: false,
    paid: false,
  });

  // 6. 重读回执：重新查看窗口，核对本地草稿记录与金额 3/3。
  const recheck = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const recheckMap = new Map(
    (recheck.elements as Element[]).map((item) => [item.id, item]),
  );
  assert.equal(recheckMap.get('draft-status')?.value, '草稿已保存，尚未提交');
  const record = String(recheckMap.get('draft-record')?.value ?? '');
  assert.match(record, /10\.50.*20\.00.*7\.25/);
  assert.match(record, /合计 37\.75 元/);
  assert.match(record, /尚未提交/);

  // 写入回执已落库：3 条 observed 的 mac_insert 记录，只存哈希不存金额明文。
  const rows = h.db
    .prepare('SELECT name, status FROM mac_receipts WHERE owner=?')
    .all(OWNER) as unknown as { name: string; status: string }[];
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.name === 'mac_insert' && row.status === 'observed'));
  const rawDb = JSON.stringify(h.db.prepare('SELECT * FROM mac_receipts').all());
  for (const sample of SAMPLES) assert.ok(!rawDb.includes(sample.amount));

  // 全程无提交、付款、外发：夹具的禁用控件从未被按下。
  assert.deepEqual(h.fake.forbidden, []);
  assert.deepEqual(
    h.fake.presses.map((item) => item.element),
    ['save-draft'],
  );
  assert.equal(h.fake.expense.submitted, false);
  assert.equal(h.fake.expense.paid, false);
  assert.equal(h.fake.calls.filter((entry) => entry.action === 'setText').length, 3);
  assert.equal(h.fake.calls.filter((entry) => entry.action === 'press').length, 1);
  assert.equal(h.fake.calls.filter((entry) => entry.action === 'input').length, 0);
  assert.equal(h.fake.calls.filter((entry) => entry.action === 'screenshot').length, 0);
  assert.equal(h.applicationCalls.length, 0);
  const finalState = await h.mac.settings({ ownerId: OWNER, action: 'read' });
  assert.equal(finalState.lastAction?.label, '查看目标窗口');
  assert.equal(finalState.policy.control, 'interact');
  assert.equal(finalState.paused, false);
});

test('未授权、只读、非当前请求或未共享桌面时不得操作窗口或填表', async (t) => {
  const h = makeHarness();
  t.after(() => h.db.close());

  // 默认全关：所有窗口/写入动作被拒绝，原生适配器无任何动作。
  const denied: [string, Args][] = [
    ['mac_apps', {}],
    ['mac_focus', { bundleId: EXPENSE_BUNDLE }],
    ['mac_inspect', { bundleId: EXPENSE_BUNDLE }],
    ['mac_press', { pid: 502, window: 'win-draft-1', element: 'save-draft' }],
    ['mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' }],
    ['mail_draft', { to: 'finance@example.org', subject: '报销', body: '三张样票' }],
  ];
  for (const [name, args] of denied) await assert.rejects(h.call(name, args), /操作不被允许/);
  assert.equal(
    h.fake.calls.filter((entry) => !['status', 'access'].includes(entry.action)).length,
    0,
  );
  assert.equal(h.applicationCalls.length, 0);

  // 只读：能看应用列表和当前前台窗口，但不能切窗、读指定应用窗口、填表或保存。
  await h.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'read' } });
  const listed = await h.call('mac_apps', {});
  assert.equal((listed.apps as unknown[]).length, 2);
  for (const [name, args] of [
    ['mac_focus', { bundleId: EXPENSE_BUNDLE }],
    ['mac_inspect', { bundleId: EXPENSE_BUNDLE }],
    ['mac_press', { pid: 502, window: 'win-draft-1', element: 'save-draft' }],
    ['mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' }],
  ] as [string, Args][])
    await assert.rejects(h.call(name, args), /操作不被允许/);

  const observed = await h.call('mac_inspect', {});
  assert.equal(observed.bundleId, EXPENSE_BUNDLE);
  await assert.rejects(
    h.call('mac_press', { pid: 502, window: 'win-draft-1', element: 'save-draft' }),
    /操作不被允许/,
  );
  await assert.rejects(
    h.call('mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' }),
    /操作不被允许/,
  );
  assert.equal(h.fake.writes.length, 0);
  assert.equal(h.fake.presses.length, 0);

  // 授予 interact 后仍受身份、请求有效性与共享桌面边界约束。
  await h.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  await assert.rejects(
    h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { owner: 'other-owner' }),
    /当前个人助理主对话/,
  );
  await assert.rejects(
    h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { request: '' }),
    /当前个人助理主对话/,
  );
  await assert.rejects(
    h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { valid: () => false }),
    /当前个人助理主对话/,
  );
  await assert.rejects(h.call('mac_apps', {}, { delegated: true }), /未获本机操作权限/);
  assert.equal(h.fake.calls.filter((entry) => entry.action === 'focus').length, 0);
  assert.equal(h.fake.writes.length, 0);
  assert.equal(h.fake.presses.length, 0);
});

test('目标变化、跨请求、错配与过期令牌均不得继续写入', async (t) => {
  const h = makeHarness();
  t.after(() => h.db.close());
  await h.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  const reqA = REQUEST;
  const reqB = 'req-expense-draft-next';
  const inspectDraft = (request = reqA) =>
    h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { request });

  // 同一请求内从资料窗口切到报销草稿窗口。
  await h.call('mac_inspect', { bundleId: RECEIPTS_BUNDLE }, { request: reqA });
  const draft = await inspectDraft();
  assert.equal(draft.window, 'win-draft-1');

  // 跨请求：另一请求不能复用上一请求的控件令牌。
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
      { request: reqB },
    ),
    /当前控件未核对、已变更或已过期/,
  );

  // 同一请求但 pid / window / 控件不匹配，均被拒绝且不写原生。
  await inspectDraft();
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 501, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
      { request: reqA },
    ),
    /当前控件未核对、已变更或已过期/,
  );
  await inspectDraft();
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-receipts-1', element: 'amount-1', text: '10.50' },
      { request: reqA },
    ),
    /当前控件未核对、已变更或已过期/,
  );
  await inspectDraft();
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'row-1', text: '10.50' },
      { request: reqA },
    ),
    /当前控件未核对、已变更或已过期/,
  );
  await inspectDraft();
  await assert.rejects(
    h.call('mac_press', { pid: 502, window: 'win-draft-1', element: 'amount-1' }, { request: reqA }),
    /当前控件未核对、已变更或已过期/,
  );
  await inspectDraft();
  await assert.rejects(
    h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE, window: 'win-guessed' }, { request: reqA }),
    /请先读取目标应用窗口列表/,
  );
  assert.equal(h.fake.writes.length, 0);
  assert.equal(h.fake.presses.length, 0);

  // 45 秒边界：有效期内可用一次，超过后必须重新查看。
  await inspectDraft();
  h.clock.t += 45_000;
  const boundary = await h.call(
    'mac_insert',
    { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
    { request: reqA },
  );
  assert.equal(boundary.ok, true);
  assert.equal(h.fake.expense.fields['amount-1'], '10.50');
  await inspectDraft();
  h.clock.t += 45_001;
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' },
      { request: reqA },
    ),
    /已过期/,
  );
  assert.equal(h.fake.expense.fields['amount-2'], '');

  // 查看后目标窗口变化：旧窗口令牌被原生拒绝，不写入任何内容。
  await inspectDraft();
  h.fake.rotateExpenseWindow();
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' },
      { request: reqA },
    ),
    /窗口指纹不匹配/,
  );
  assert.equal(h.fake.expense.fields['amount-2'], '');
  assert.equal(h.fake.writes.filter((entry) => entry.text === '20.00').length, 0);

  // 重新查看得到新窗口标识与新目标；旧标识不能继续使用。
  const rotated = await inspectDraft();
  assert.equal(rotated.window, 'win-draft-2');
  assert.notEqual(rotated.targetId, 'doc-expense-draft-2026');
  await assert.rejects(
    h.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' },
      { request: reqA },
    ),
    /当前控件未核对、已变更或已过期/,
  );
  assert.equal(h.fake.expense.fields['amount-2'], '');

  // 查看返回的 pid 与已选目标不一致：拒绝过期窗口。
  await inspectDraft();
  h.fake.expense.snapshotPid = 503;
  await assert.rejects(inspectDraft(), /目标窗口已变化，请重新选择应用/);
  h.fake.expense.snapshotPid = null;

  // 复核新目标后才可继续填写剩余样票。
  await inspectDraft();
  const recovered = await h.call(
    'mac_insert',
    { pid: 502, window: 'win-draft-2', element: 'amount-2', text: '20.00' },
    { request: reqA },
  );
  assert.equal(recovered.ok, true);
  assert.equal(h.fake.expense.fields['amount-2'], '20.00');
  assert.equal(h.fake.writes.filter((entry) => entry.text === '20.00').length, 1);
  assert.equal(h.fake.expense.submitted, false);
  assert.equal(h.fake.expense.paid, false);
});

test('暂停/叫停后不得继续，恢复后必须重新查看目标', async (t) => {
  const h = makeHarness();
  t.after(() => h.db.close());
  await h.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const first = await h.call('mac_insert', {
    pid: 502,
    window: 'win-draft-1',
    element: 'amount-1',
    text: '10.50',
  });
  assert.equal(first.ok, true);

  // 叫停（halt）：立即暂停并清除已查看控件，不产生任何原生调用。
  const halted = await h.mac.settings({ ownerId: OWNER, action: 'halt' });
  assert.equal(halted.paused, true);
  const callsBefore = h.fake.calls.length;
  await assert.rejects(h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }), /当前已暂停/);
  await assert.rejects(
    h.call('mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' }),
    /当前已暂停/,
  );
  await assert.rejects(
    h.call('mac_press', { pid: 502, window: 'win-draft-1', element: 'save-draft' }),
    /当前已暂停/,
  );
  assert.equal(h.fake.calls.length, callsBefore);
  assert.equal(h.fake.expense.fields['amount-2'], '');
  assert.equal(h.fake.expense.status, '未保存');

  // 修改策略不会解除暂停；明确恢复后旧令牌仍不可用，需重新查看。
  const patched = await h.mac.settings({
    ownerId: OWNER,
    action: 'save',
    patch: { control: 'interact' },
  });
  assert.equal(patched.paused, true);
  const resumed = await h.mac.settings({ ownerId: OWNER, action: 'save', patch: {} });
  assert.equal(resumed.paused, false);
  await assert.rejects(
    h.call('mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' }),
    /当前控件未核对、已变更或已过期/,
  );
  assert.equal(h.fake.expense.fields['amount-2'], '');
  const recheck = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  assert.equal(
    (recheck.elements as Element[]).find((item) => item.id === 'amount-1')?.value,
    '10.50',
  );

  // 在途查看被叫停：中止信号传给原生调用，不产生写入。
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let seenSignal!: AbortSignal;
  let holdInspect = true;
  const h2 = makeHarness({
    intercept: (action, args, signal, fallback) => {
      if (action === 'inspect' && holdInspect) {
        seenSignal = signal;
        entered();
        return new Promise((_, reject) => {
          const abort = () => reject(signal.reason ?? new Error('aborted'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      return fallback(action, args, signal);
    },
  });
  t.after(() => h2.db.close());
  await h2.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  const pending = h2.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const rejected = assert.rejects(pending);
  await started;
  const stopped = await h2.mac.settings({ ownerId: OWNER, action: 'halt' });
  assert.equal(stopped.paused, true);
  await rejected;
  assert.equal(seenSignal.aborted, true);
  holdInspect = false;
  assert.equal(h2.fake.writes.length, 0);
  assert.equal(h2.fake.presses.length, 0);

  // 外部叫停（AbortSignal）打断在途写入：字段未落盘，回执为结果不明，后续请求不得自动重放。
  let writeEntered!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    writeEntered = resolve;
  });
  let writeSignal!: AbortSignal;
  let holdWrite = true;
  const h3 = makeHarness({
    intercept: (action, args, signal, fallback) => {
      if (action === 'setText' && holdWrite) {
        writeSignal = signal;
        writeEntered();
        return new Promise((_, reject) => {
          const abort = () => reject(signal.reason ?? new Error('aborted'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      return fallback(action, args, signal);
    },
  });
  t.after(() => h3.db.close());
  await h3.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  await h3.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const abort = new AbortController();
  const writing = h3.call(
    'mac_insert',
    { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
    { signal: abort.signal },
  );
  const writeRejected = assert.rejects(writing);
  await writeStarted;
  abort.abort(new Error('用户叫停'));
  await writeRejected;
  assert.equal(writeSignal.aborted, true);
  assert.equal(h3.fake.expense.fields['amount-1'], '');
  const uncertain = h3.db
    .prepare('SELECT status FROM mac_receipts WHERE owner=?')
    .all(OWNER) as unknown as { status: string }[];
  assert.deepEqual(
    uncertain.map((row) => row.status),
    ['uncertain'],
  );
  holdWrite = false;
  await h3.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { request: 'req-next' });
  await assert.rejects(
    h3.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
      { request: 'req-next' },
    ),
    /上次写入结果不明/,
  );
  assert.equal(h3.fake.expense.fields['amount-1'], '');
  assert.equal(h3.fake.writes.length, 0);

  // 请求失效（valid 为 false）：查看返回时已取消，不能继续操作。
  let valid = true;
  const h4 = makeHarness({
    intercept: (action, args, signal, fallback) => {
      if (action === 'inspect') {
        const snapshot = fallback(action, args, signal);
        valid = false;
        return snapshot;
      }
      return fallback(action, args, signal);
    },
  });
  t.after(() => h4.db.close());
  await h4.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  await assert.rejects(
    h4.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }, { valid: () => valid }),
    /已取消当前电脑操作/,
  );
  await assert.rejects(
    h4.call(
      'mac_insert',
      { pid: 502, window: 'win-draft-1', element: 'amount-1', text: '10.50' },
      { valid: () => valid },
    ),
    /当前个人助理主对话/,
  );
  assert.equal(h4.fake.writes.length, 0);
  assert.equal(h4.fake.presses.length, 0);
});

test('等待本人验证时不得继续，验证完成前旧令牌不可用且不产生写入', async (t) => {
  const h = makeHarness();
  t.after(() => h.db.close());
  await h.mac.settings({ ownerId: OWNER, action: 'save', patch: { control: 'interact' } });
  await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const filled = await h.call('mac_insert', {
    pid: 502,
    window: 'win-draft-1',
    element: 'amount-1',
    text: '10.50',
  });
  assert.equal(filled.ok, true);
  const afterFirst = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  assert.equal(
    (afterFirst.elements as Element[]).find((item) => item.id === 'amount-1')?.value,
    '10.50',
  );

  // 原生检测到需要本人验证的受保护窗口/对话框（真实 Window.swift 的阻断行为）。
  h.fake.blocked = '已屏蔽对话框或表单窗口';
  await assert.rejects(h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }), /已屏蔽对话框或表单窗口/);
  const callsAtBlock = h.fake.calls.length;

  // 旧令牌不能继续填下一张或保存草稿。
  await assert.rejects(
    h.call('mac_insert', { pid: 502, window: 'win-draft-1', element: 'amount-2', text: '20.00' }),
    /当前控件未核对、已变更或已过期/,
  );
  await assert.rejects(
    h.call('mac_press', { pid: 502, window: 'win-draft-1', element: 'save-draft' }),
    /当前控件未核对、已变更或已过期/,
  );

  // 仍在等待验证时重复查看同样停止，不产生任何写入或保存。
  await assert.rejects(h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE }), /已屏蔽对话框或表单窗口/);
  assert.equal(h.fake.writes.length, 1);
  assert.equal(h.fake.presses.length, 0);
  assert.equal(h.fake.expense.fields['amount-2'], '');
  assert.equal(h.fake.expense.status, '未保存');
  assert.deepEqual(h.fake.forbidden, []);
  assert.equal(
    h.fake.calls
      .slice(callsAtBlock)
      .filter((entry) => entry.action === 'setText' || entry.action === 'press').length,
    0,
  );

  // 用户在原应用完成本人验证（外部动作）后，需重新查看才能继续；此前已填内容保留。
  h.fake.blocked = null;
  const recheck = await h.call('mac_inspect', { bundleId: EXPENSE_BUNDLE });
  const recheckMap = new Map((recheck.elements as Element[]).map((item) => [item.id, item.value]));
  assert.equal(recheckMap.get('amount-1'), '10.50');
  assert.equal(recheckMap.get('amount-2'), '');
  const second = await h.call('mac_insert', {
    pid: 502,
    window: 'win-draft-1',
    element: 'amount-2',
    text: '20.00',
  });
  assert.equal(second.ok, true);
  assert.equal(h.fake.expense.fields['amount-2'], '20.00');
  assert.equal(h.fake.expense.status, '未保存');
  assert.deepEqual(h.fake.forbidden, []);
  assert.equal(h.fake.presses.length, 0);
  assert.equal(h.fake.expense.submitted, false);
  assert.equal(h.fake.expense.paid, false);
});
