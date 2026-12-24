import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DoroMac } from '../src/pi/doro-mac';

type Args = Record<string, unknown>;
type Bounds = { x: number; y: number; width: number; height: number };
type Snapshot = {
  bundleId: string;
  pid: number;
  window: string;
  elements: { id: string; canPress?: boolean; canSet?: boolean }[];
  bounds: Bounds;
};
type AxAction = 'status' | 'access' | 'inspect' | 'apps' | 'focus' | 'input' | 'screenshot';

const bounds: Bounds = { x: 0, y: 0, width: 500, height: 400 };

const snapshot = (): Snapshot => ({
  bundleId: 'com.apple.TextEdit',
  pid: 42,
  window: 'main',
  elements: [
    { id: 'click', canPress: true },
    { id: 'type', canSet: true },
  ],
  bounds,
});

const clickArgs = { action: 'click', pid: 42, window: 'main', x: 10, y: 12 } as const;
const typeArgs = { action: 'type', pid: 42, window: 'main', text: 'hello' } as const;

function makeHarness() {
  const db = new DatabaseSync(':memory:');
  const clock = { t: 1_000_000 };
  const calls = { ax: [] as { action: AxAction; args: Args }[] };
  let axImpl = (action: AxAction): unknown => {
    if (action === 'status' || action === 'access') return { accessibility: true };
    if (action === 'inspect') return snapshot();
    if (action === 'screenshot') return { jpeg: '/9j/test', width: 500, height: 400 };
    if (action === 'apps') return { apps: [] };
    if (action === 'focus') return { bundleId: 'com.apple.Notes', pid: 85, frontmost: false };
    return { ok: true };
  };
  const ax = (action: AxAction, args: Args, _signal: AbortSignal) => {
    calls.ax.push({ action, args });
    return Promise.resolve(axImpl(action));
  };
  const calendar = {
    connected: () => false,
    read: async () => ({ source: 'ics', events: [] }),
  };
  const briefs = { running: false, start() {}, cancelWatch() {} };
  const mac = new DoroMac(
    db,
    calendar as never,
    briefs as never,
    (owner) => owner === 'alice',
    () => clock.t,
    ax as never,
    (async () => ({})) as never,
  );
  // DoroMac 内部创建 CalendarWatch；本文件不涉及日历监听，注入空替代。
  (mac as unknown as { watch: unknown }).watch = {
    clear() {},
    observe: () => false,
  };
  const settings = (action: 'read' | 'save' | 'halt', patch?: Record<string, unknown>) =>
    mac.settings({ ownerId: 'alice', action, ...(patch === undefined ? {} : { patch }) } as never);
  const call = (request: string, name: string, args: Args = {}, shared = false) =>
    mac.call('alice', request, name, args, new AbortController().signal, () => true, shared) as Promise<
      Record<string, unknown>
    >;
  return { clock, calls, settings, call, mac };
}

test('mac_apps 读取应用列表，mac_focus 仅在 interact 可用', async () => {
  const h = makeHarness();
  await assert.rejects(h.call('r1', 'mac_apps', { query: 'Notes' }), /操作不被允许/);

  await h.settings('save', { control: 'read' });
  const listed = await h.call('r1', 'mac_apps', { query: 'Notes' });
  assert.deepEqual(listed, { apps: [] });
  assert.deepEqual(h.calls.ax.at(-1), { action: 'apps', args: { query: 'Notes' } });

  const all = await h.call('r2', 'mac_apps', {});
  assert.deepEqual(all, { apps: [] });
  assert.equal(h.calls.ax.at(-1)?.action, 'apps');
  assert.equal(h.calls.ax.at(-1)?.args.query, undefined);

  await assert.rejects(h.call('r3', 'mac_focus', { bundleId: 'com.apple.Notes' }), /操作不被允许/);

  await h.settings('save', { control: 'interact' });
  const focused = await h.call('r4', 'mac_focus', { bundleId: 'com.apple.Notes' });
  assert.equal(focused.frontmost, false);
  assert.deepEqual(h.calls.ax.at(-1), {
    action: 'focus',
    args: { bundleId: 'com.apple.Notes' },
  });

  const interactApps = await h.call('r5', 'mac_apps', { query: 'Notes' });
  assert.deepEqual(interactApps, { apps: [] });
});

test('mac_inspect 返回窗口 bounds', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'read' });
  const inspected = await h.call('r1', 'mac_inspect', {});
  assert.deepEqual(inspected.bounds, bounds);
  assert.equal(inspected.window, 'main');
  assert.equal(inspected.pid, 42);
});

test('mac_input 仅 interact，先 inspect 后同请求同目标有效一次', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'read' });
  await h.call('r0', 'mac_inspect', {});
  await assert.rejects(h.call('r0', 'mac_input', clickArgs), /操作不被允许/);

  await h.settings('save', { control: 'interact' });
  // 未先查看：拒绝。
  await assert.rejects(h.call('r1', 'mac_input', clickArgs));
  assert.equal(h.calls.ax.filter((entry) => entry.action === 'input').length, 0);

  await h.call('r1', 'mac_inspect', {});
  const clicked = await h.call('r1', 'mac_input', clickArgs);
  assert.equal(clicked.ok, true);
  assert.deepEqual(h.calls.ax.at(-1), { action: 'input', args: clickArgs });
  // 同一份查看凭据不可复用。
  await assert.rejects(h.call('r1', 'mac_input', clickArgs));

  // 跨请求、跨窗口、跨 pid 均失败。
  await h.call('r2', 'mac_inspect', {});
  await assert.rejects(h.call('r3', 'mac_input', typeArgs));

  await h.call('r4', 'mac_inspect', {});
  await assert.rejects(h.call('r4', 'mac_input', { ...clickArgs, window: 'other' }));

  await h.call('r5', 'mac_inspect', {});
  await assert.rejects(h.call('r5', 'mac_input', { ...clickArgs, pid: 43 }));

  // 点击越界：坐标须落在 bounds 内。
  await h.call('r6', 'mac_inspect', {});
  await assert.rejects(h.call('r6', 'mac_input', { ...clickArgs, x: 500 }));
  await h.call('r7', 'mac_inspect', {});
  await assert.rejects(h.call('r7', 'mac_input', { ...clickArgs, y: 400 }));
  await h.call('r8', 'mac_inspect', {});
  await assert.rejects(h.call('r8', 'mac_input', { ...clickArgs, x: -1 }));

  // 输入文字成功一次。
  await h.call('r9', 'mac_inspect', {});
  const typed = await h.call('r9', 'mac_input', typeArgs);
  assert.equal(typed.ok, true);
  assert.deepEqual(h.calls.ax.at(-1), { action: 'input', args: typeArgs });
  await assert.rejects(h.call('r9', 'mac_input', typeArgs));

  assert.equal(h.calls.ax.filter((entry) => entry.action === 'input').length, 2);
});

test('mac_input 查看凭据 45 秒过期', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });

  await h.call('r1', 'mac_inspect', {});
  h.clock.t += 45_000;
  const boundary = await h.call('r1', 'mac_input', clickArgs);
  assert.equal(boundary.ok, true);

  await h.call('r2', 'mac_inspect', {});
  h.clock.t += 45_001;
  await assert.rejects(h.call('r2', 'mac_input', clickArgs));
});

test('暂停时 mac_input 拒绝，恢复后旧查看不可用', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  await h.call('r1', 'mac_inspect', {});

  await h.settings('halt');
  await assert.rejects(h.call('r1', 'mac_input', clickArgs), /暂停/);
  assert.equal(h.calls.ax.filter((entry) => entry.action === 'input').length, 0);

  await h.settings('save', {});
  await assert.rejects(h.call('r1', 'mac_input', clickArgs));
});

test('visual 默认关闭并单独控制 mac_screenshot', async () => {
  const h = makeHarness();
  const initial = await h.settings('read');
  assert.equal(initial.policy.visual, false);

  await h.settings('save', { control: 'interact' });
  await assert.rejects(h.call('r1', 'mac_screenshot', { pid: 42, window: 'main' }), /操作不被允许/);

  // 开启截图不授予读取窗口的权限。
  await h.settings('save', { visual: true, control: 'off' });
  await assert.rejects(h.call('r2', 'mac_screenshot', { pid: 42, window: 'main' }));
  await h.settings('save', { control: 'read' });
  await assert.rejects(h.call('r2', 'mac_screenshot', { pid: 42, window: 'main' }));
  await h.call('r2', 'mac_inspect');
  const callsBefore = h.calls.ax.length;
  await h.call('r2', 'mac_screenshot', { pid: 42, window: 'main' });
  assert.equal(h.calls.ax.length, callsBefore + 1);
  assert.deepEqual(h.calls.ax.at(-1)?.args, { pid: 42, window: 'main' });

  const enabled = await h.settings('read');
  assert.equal(enabled.policy.visual, true);
});

test('后台选定的应用不跟随系统焦点，切换请求或暂停后清除目标', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  await h.call('a', 'mac_focus', { bundleId: 'com.apple.Notes' });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(h.call('a', 'mac_inspect'), /目标窗口已变化/);
    assert.deepEqual(h.calls.ax.at(-1), {
      action: 'inspect',
      args: { pid: 85, bundleId: 'com.apple.Notes' },
    });
  }
  await h.call('b', 'mac_inspect');
  assert.deepEqual(h.calls.ax.at(-1)?.args, {});
  await h.call('b', 'mac_focus', { bundleId: 'com.apple.Notes' });
  await h.settings('halt');
  await h.settings('save', {});
  await h.call('b', 'mac_inspect');
  assert.deepEqual(h.calls.ax.at(-1)?.args, {});
});

test('选定应用失败后禁止退回读取无关前台窗口', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  await assert.rejects(h.call('a', 'mac_focus', { bundleId: 'com.apple.Preview' }), /未能确定/);
  await assert.rejects(h.call('a', 'mac_inspect'), /重新选择/);
  assert.equal(h.calls.ax.at(-1)?.action, 'focus');
});

test('one desktop lease per observation, no ambient foreground access, and immediate revocation', async () => {
  const h = makeHarness();
  await h.settings('save', { control: 'interact' });
  await assert.rejects(h.call('chat-1', 'mac_apps', {}, true), /权限/);
  await h.mac.settings({ ownerId: 'alice', action: 'shareDesktop' });
  await assert.rejects(h.call('chat-1', 'mac_inspect', {}, true), /mac_focus/);
  await h.call('main', 'mac_inspect');
  await assert.rejects(h.call('chat-1', 'mac_apps', {}, true), /另一会话/);
  h.mac.releaseRequest('main');
  await h.call('chat-1', 'mac_apps', {}, true);
  await h.mac.settings({ ownerId: 'alice', action: 'unshareDesktop' });
  await assert.rejects(h.call('chat-1', 'mac_apps', {}, true), /权限/);
  await assert.rejects(h.call('main', 'mac_input', clickArgs), /窗口/);
});

test('mac_inspect 在同一请求按 bundleId 切换已运行应用，不能启动、误用旧令牌或回退前台',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const calls:string[]=[];
  const ids = ['com.microsoft.Excel','com.google.Chrome','com.electron.lark','com.tencent.xinWeChat'];
  const mac = new DoroMac(db,{connected:()=>false} as never,{cancelWatch(){}} as never,owner=>owner==='me',Date.now,
    async (action,args)=>{
      if (action==='status') return {accessibility:true};
      if(action==='screenshot') throw Error('窗口指纹不匹配');
      const key=String(args.bundleId);
      calls.push(action+':'+key);
      if (action==='focus') {
        assert.equal(args.runningOnly,true);
        if (!ids.includes(key)) throw Error('未运行');
        return {bundleId:key,pid:100+ids.indexOf(key)};
      }
      assert.equal(action,'inspect');
      assert.equal(args.pid,100+ids.indexOf(key));
      return {...snapshot(),pid:args.pid,bundleId:key,window:'window-'+key,windows:[{window:'window-'+key}]};
    });
  const inspect=(args:Args)=>mac.call('me','step','mac_inspect',args,new AbortController().signal,()=>true);
  await mac.settings({ownerId:'me',action:'save',patch:{control:'read'}});
  await assert.rejects(inspect({bundleId:ids[0]}),/不被允许/);
  await mac.settings({ownerId:'me',action:'save',patch:{control:'interact',visual:true}});
  await assert.rejects(inspect({bundleId:ids[0],app:'TextEdit'}),/一个目标/);
  await assert.rejects(inspect({bundleId:'abc/invalid'}));
  assert.deepEqual(calls,[]);
  for(const bundleId of ids) {
    await inspect({bundleId});
    await inspect({bundleId,window:'window-'+bundleId});
  }
  assert.deepEqual(calls,ids.flatMap(id=>['focus:'+id,'inspect:'+id,'inspect:'+id]));
  const shot = () => mac.call('me','step','mac_screenshot',
    {pid:103,window:'window-'+ids[3]},new AbortController().signal,()=>true);
  await assert.rejects(shot(), /mac_inspect/);
  await assert.rejects(shot(), /变化或已过期/);
  await assert.rejects(inspect({bundleId:ids[3],window:'window-'+ids[3]}),/窗口列表/);
  await assert.rejects(inspect({bundleId:ids[1],window:'window-'+ids[3]}),/窗口列表/);
  await assert.rejects(inspect({bundleId:'org.test.closed'}),/未运行/);
  await assert.rejects(inspect({}),/重新选择/);
  assert.equal(calls.at(-1),'focus:org.test.closed');
});
