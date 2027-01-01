import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as settle } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { DoroMac } from '../src/pi/doro-mac';
import { ComputerStopUnknown } from '../src/pi/computer-launch';
import type { DoroBriefService } from '../src/pi/doro-brief';
import type { nativeWindow } from '../src/pi/doro-native';
import { freefallRevision } from '../src/pi/freefall';
import { ticketIntent } from '../src/pi/freefall-ticket';

const ownerId = 'owner';
const provider = { bundleId: 'org.example.tickets', teamId: 'EXAMPLE999' };
const first = { key: 'a'.repeat(64), title: '东馆周六特展', session: '周六 14:00 入场', canOpen: true };
const second = { key: 'b'.repeat(64), title: first.title, session: '周六 16:00 入场', canOpen: true };

async function fixture(t: TestContext, providers = [provider]) {
  const db = new DatabaseSync(':memory:');
  let now = Date.now(), callId = randomUUID();
  let pin = { pid: 72, window: 'window-a123456' };
  let rows = [first];
  let opened: string | undefined;
  let entry: string | undefined = '东馆南门';
  let nativeClickCount = 0;
  let statusGranted = true;
  let receipt = { ok: true, events: 3, route: 'freefall', freefall: freefallRevision, dryRun: false };
  let monitor: ((reply: Record<string, unknown>) => void) | undefined;
  let holdOpening: Promise<void> | undefined;
  const events: string[] = [];
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    assert.equal(signal.aborted, false);
    events.push(action);
    if (action === 'status') return {
      freefall: { ready: true, revision: freefallRevision, native: true },
      accessibility: statusGranted, inputMonitoring: statusGranted, inputPosting: statusGranted,
    };
    if (action === 'ticketProbe') {
      assert.deepEqual(args.providers, providers);
      assert.ok(!Object.hasOwn(args, 'allowSensitive'));
      if (args.pid) assert.equal(args.pid, pin.pid);
      if (args.window && args.window !== pin.window) return { foregroundBlocked: 'changed' };
      return { ...provider, ...pin, app: '票夹', title: '我的预约',
        tickets: rows.map(card => ({ ...card, canOpen: opened !== card.key })),
        ...(opened && opened === args.ticketKey && { entry }) };
    }
    if (action === 'watchInput') return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Error('stopped')), { once: true });
      monitor = resolve;
      ready?.();
    });
    if (action === 'ticketOpen') {
      assert.deepEqual(args.providers, providers);
      assert.equal(args.pid, pin.pid);
      assert.equal(args.window, pin.window);
      const row = rows.find(card => card.key === args.ticketKey);
      assert.equal(row?.title, args.ticketTitle);
      assert.equal(row?.session, args.ticketSession);
      assert.equal(args.freefall, freefallRevision);
      assert.ok(Number(args.marker) > 0);
      nativeClickCount++;
      await holdOpening;
      if (receipt.ok && !receipt.dryRun) opened = args.ticketKey as string;
      return receipt;
    }
    throw Error('Unexpected desktop operation ' + action);
  };
  const mac = new DoroMac(db, {} as DoroBriefService, owner => owner === ownerId, () => now, ax,
    undefined, undefined, undefined, () => 'local route', providers);
  t.after(() => { mac.cancel(); db.close(); });
  await mac.settings({ ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  events.length = 0;
  const voice = (text = '周六看展，我从哪个门进？', settings = {}) => mac.ticketVoice({
    text, ownerId, callId, requestId: randomUUID(), local: true,
    intent:{kind:'task',route:'ticket',args:{day:'周六'}},
    signal: new AbortController().signal, valid: () => true, recheckValid: () => true, ...settings,
  })!;
  const activity = () => mac.activity(ownerId);
  const permission = () => mac.ticketPermission(ownerId);
  const approve = async (rememberTicket?: boolean) => {
    const review = activity();
    assert.equal(review?.ticket?.stage, 'review');
    assert.equal(review?.allowOnce, true);
    await mac.settings({ ownerId, action: 'freefallAllow', token: review?.token, rememberTicket });
  };
  return { mac, events, voice, activity, permission, approve, setRows: (value: typeof rows) => { rows = value; },
    setEntry: (value: typeof entry) => { entry = value; }, resetList: () => { opened = undefined; },
    setReceipt: (value: typeof receipt) => { receipt = value; }, setWindow: (value: string) => { pin = { ...pin, window: value }; },
    setAccess: (value: boolean) => { statusGranted = value; }, setTime: (delta: number) => { now += delta; },
    call: () => callId, nextCall: () => { callId = randomUUID(); },
    interrupt: (user = true) => monitor?.(user ? { interrupted: true } : { foregroundBlocked: 'changed' }),
    holdOpen: (p: Promise<void>) => { holdOpening = p; },
    counts: () => ({ nativeClickCount, opened }) };
}

test('P24 · with an approved provider, the small window submits one scoped approval and reads the entrance', async t => {
  const f = await fixture(t);
  const pending = f.voice('在票夹里点击「查看详情」。', {intent:{kind:'task',route:'ticket',args:{}}});
  await settle();
  assert.equal(f.activity()?.ticket?.label, first.title);
  assert.equal(f.activity()?.scopeLabel, `${first.session} · 场次和入口`);
  assert.deepEqual(f.events, ['status', 'ticketProbe']);
  assert.equal(f.counts().nativeClickCount, 0);
  const token = f.activity()!.token;
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallAllow', token: randomUUID(), rememberTicket: true }));
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallAllow', token, allowSimilar: true }));
  await f.approve();
  assert.equal((await pending)?.text, '周六 14:00 入场，从东馆南门进。');
  assert.deepEqual(f.counts(), { nativeClickCount: 1, opened: first.key });
  assert.deepEqual(f.events, ['status', 'ticketProbe', 'watchInput', 'ticketProbe', 'ticketOpen', 'ticketProbe']);
  assert.equal(f.activity()?.ticket?.stage, 'complete');
  assert.equal(f.permission(), undefined);
  const next = f.voice();
  await settle();
  await f.mac.settings({ ownerId, action: 'freefallDismiss', token: f.activity()?.token });
  assert.equal(f.activity(), undefined);
  await next;
  assert.equal(f.counts().nativeClickCount, 1);
});

test('036 · authorized signed ticket lookup opens once and returns the entrance without a review', async t => {
  const f = await fixture(t);
  const reply = await f.voice('周六看展，我从哪个门进？', { automatic: true });
  assert.equal(reply?.text, '周六 14:00 入场，从东馆南门进。');
  assert.deepEqual(f.events, ['status', 'ticketProbe', 'watchInput', 'ticketProbe', 'ticketOpen', 'ticketProbe']);
  assert.deepEqual(f.counts(), { nativeClickCount: 1, opened: first.key });
  assert.equal(f.activity()?.ticket?.stage, 'complete');
  assert.equal(f.permission(), undefined);
});

test('036 · automatic ticket lookup still waits for the applicable session when two match', async t => {
  const f = await fixture(t);
  f.setRows([first, second]);
  const pending = f.voice('周六看展，我从哪个门进？', { automatic: true });
  await settle();
  const ambiguity = f.activity()!;
  assert.equal(ambiguity.ticket?.stage, 'ambiguous');
  assert.equal(ambiguity.allowOnce, undefined);
  assert.equal(f.counts().nativeClickCount, 0);
  await f.mac.settings({ ownerId, action: 'freefallTicketChoose', token: ambiguity.token, choiceId: ambiguity.ticket?.choices?.[1].id });
  assert.equal((await pending)?.text, '周六 16:00 入场，从东馆南门进。');
  assert.deepEqual(f.counts(), { nativeClickCount: 1, opened: second.key });
  assert.equal(f.permission(), undefined);
});

test('P25/P27 · opt-in permits the same signed window and ticket in one live call', async t => {
  const f = await fixture(t);
  const initial = f.voice();
  await settle();
  await f.approve(true);
  await initial;
  assert.equal(f.permission()?.status, 'active');
  assert.equal(f.permission()?.label, `${first.title} · ${first.session}`);
  const same = await f.voice();
  assert.equal(same?.text, '周六 14:00 入场，从东馆南门进。');
  assert.equal(f.counts().nativeClickCount, 1);
  f.resetList();
  f.setEntry('东馆北门');
  const id = randomUUID();
  const repeat = await f.voice(undefined, { requestId: id });
  assert.equal(repeat?.text, '周六 14:00 入场，从东馆北门进。');
  assert.equal(f.counts().nativeClickCount, 2);
  assert.equal((await f.voice(undefined, { requestId: id }))?.text, '本轮查看已停止。');
  assert.equal(f.counts().nativeClickCount, 2);
});

for (const change of ['revoke', 'expiry', 'window', 'hangup', 'takeover', 'different ticket'] as const)
  test('P26 · follow-up permission stops at ' + change, async t => {
    const f = await fixture(t);
    const pending = f.voice();
    await settle();
    await f.approve(true);
    await pending;
    const token = f.permission()!.token;
    let phrase: string | undefined;
    if (change === 'revoke') await f.mac.settings({ ownerId, action: 'freefallTicketRevoke', token });
    if (change === 'expiry') f.setTime(120_001);
    if (change === 'window') { f.setWindow('window-b123456'); f.interrupt(false); await settle(); }
    if (change === 'takeover') assert.equal(f.mac.takeOverFreefall(ownerId), true);
    if (change === 'hangup') { f.mac.endVoice(ownerId, [], f.call()); f.nextCall(); }
    if (change === 'different ticket') {
      f.setRows([first, second]);
      phrase = '周六16:00看展，我从哪个门进？';
    }
    if (change !== 'different ticket') {
      const expected = change === 'revoke' || change === 'takeover' ? 'revoked' : change === 'expiry' ? 'expired' :
        change === 'window' ? 'windowChanged' : 'ended';
      assert.equal(f.permission()?.status, expected);
    }
    const next = f.voice(phrase, change === 'different ticket'
      ? {intent:{kind:'task',route:'ticket',args:{day:'周六',time:'16:00'}}} : {});
    await settle();
    assert.equal(f.activity()?.ticket?.stage, 'review');
    assert.notEqual(f.activity()?.token, token);
    await assert.rejects(f.mac.settings({ ownerId, action: 'freefallTicketRevoke', token }));
    await f.mac.settings({ ownerId, action: 'freefallDismiss', token: f.activity()?.token });
    await next;
    assert.equal(f.counts().nativeClickCount, 1);
  });

test('P28 · ambiguity requires selection, then fresh human approval for the selected session', async t => {
  const f = await fixture(t);
  f.setRows([first, second]);
  const pending = f.voice();
  await settle();
  const ambiguity = f.activity()!;
  assert.equal(ambiguity.ticket?.stage, 'ambiguous');
  assert.equal(ambiguity.allowOnce, undefined);
  assert.deepEqual(ambiguity.ticket?.choices?.map(choice => choice.label), [first.session, second.session]);
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallAllow', token: ambiguity.token }));
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallTicketChoose', token: ambiguity.token, choiceId: '32:00' }));
  await f.mac.settings({ ownerId, action: 'freefallTicketChoose', token: ambiguity.token, choiceId: ambiguity.ticket?.choices?.[1].id });
  await settle();
  assert.notEqual(f.activity()?.token, ambiguity.token);
  assert.equal(f.counts().nativeClickCount, 0);
  await f.approve();
  assert.equal((await pending)?.text, '周六 16:00 入场，从东馆南门进。');
  assert.deepEqual(f.counts(), { nativeClickCount: 1, opened: second.key });
});

test('P28 · take over during one click, ignore late acknowledgement and verify before any new approval', async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.holdOpen(new Promise<void>(resolve => { release = resolve; }));
  const pending = f.voice();
  await settle();
  await f.approve(true);
  await settle();
  assert.equal(f.activity()?.ticket?.stage, 'opening');
  f.interrupt();
  await settle();
  assert.equal(f.activity()?.phase, 'stopping');
  assert.equal(f.activity()?.ticket?.result, undefined);
  release();
  assert.equal((await pending)?.text, '已停止查看。');
  assert.equal(f.activity()?.ticket?.stage, 'handedBack');
  assert.equal(f.permission(), undefined);
  assert.equal(f.events.at(-1), 'ticketOpen');
  await f.mac.settings({ ownerId, action: 'freefallTicketChoose', token: f.activity()?.token, choiceId: 'recheck' });
  await settle();
  assert.equal(f.activity()?.ticket?.stage, 'review');
  assert.equal(f.counts().nativeClickCount, 1);
  await f.approve();
  await settle();
  assert.equal(f.activity()?.ticket?.stage, 'complete');
  assert.equal(f.counts().nativeClickCount, 1);
});

test('P28 · an unconfirmed input release retains uncertainty and cannot retry the old turn', async t => {
  const f = await fixture(t);
  let fail!: () => void;
  f.holdOpen(new Promise<void>((_resolve, reject) => { fail = () => reject(new ComputerStopUnknown()); }));
  const pending = f.voice();
  await settle();
  await f.approve();
  await settle();
  f.interrupt();
  await settle();
  fail();
  await pending;
  assert.equal(f.activity()?.ticket?.stage, 'handedBack');
  assert.equal(f.activity()?.uncertain, true);
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallTicketChoose', token: f.activity()?.token, choiceId: 'recheck' }));
  assert.equal(f.counts().nativeClickCount, 1);
});

test('signed-provider gate, exact user intent and existing OS capabilities are required', async t => {
  for (const text of ['票夹叫什么', '他说在票夹里点击查看详情', '如果周六看展，从哪个门进？',
    '不要去查票务详情', '在票夹里查看详情并退票', '看展我从哪个门进？查好发给同事'])
    assert.equal(ticketIntent(text,{kind:'query'}), undefined, text);
  const unchecked = await fixture(t);
  for (const intent of [undefined, {kind:'query'}, {kind:'task',route:'agent'}, {kind:'task',route:'ticket',args:{time:'30:00'}},
    {kind:'task',route:'ticket',args:{title:'另一场'}}, {kind:'task',route:'ticket',args:{automatic:true}}])
    assert.equal(await unchecked.voice('周六看展，我从哪个门进？',{intent,automatic:true}), undefined);
  assert.deepEqual(unchecked.events, []);
  const absent = await fixture(t, []);
  assert.equal(await absent.voice(), undefined);
  assert.deepEqual(absent.events, []);
  const f = await fixture(t);
  assert.equal(await f.voice(undefined, { local: false }), undefined);
  assert.deepEqual(f.events, []);
  f.setAccess(false);
  assert.equal((await f.voice())?.text, '无法核对票务详情。');
  assert.deepEqual(f.events, ['status']);
});

test('a changed window at approval and a cancelled voice review cannot leave another click pending', async t => {
  const f = await fixture(t);
  let pending = f.voice();
  await settle();
  f.setWindow('window-b123456');
  await f.approve(true);
  await pending;
  assert.equal(f.permission(), undefined);
  assert.equal(f.counts().nativeClickCount, 0);

  const controller = new AbortController();
  pending = f.voice(undefined, { signal: controller.signal });
  await settle();
  const token = f.activity()?.token;
  controller.abort();
  await pending;
  assert.equal(f.activity(), undefined);
  await assert.rejects(f.mac.settings({ ownerId, action: 'freefallAllow', token, rememberTicket: true }));
  assert.equal(f.counts().nativeClickCount, 0);
});

test('no verified entrance or dry-run native delivery cannot be reported as read', async t => {
  const f = await fixture(t);
  f.setReceipt({ ok: true, events: 3, route: 'freefall', freefall: freefallRevision, dryRun: true });
  let pending = f.voice();
  await settle();
  await f.approve(true);
  assert.equal((await pending)?.text, '未核实详情已打开。');
  assert.equal(f.permission(), undefined);
  assert.equal(f.activity()?.ticket?.stage, 'handedBack');
  f.setReceipt({ ok: true, events: 3, route: 'freefall', freefall: freefallRevision, dryRun: false });
  f.setEntry('票码: 123456789');
  pending = f.voice();
  await settle();
  await f.approve(true);
  assert.equal((await pending)?.text, '入场口还没核实。');
  assert.equal(f.activity()?.ticket?.result, '已打开详情，入场口还没核实。');
  assert.equal(f.permission(), undefined);
  assert.equal(JSON.stringify(f.activity()).includes('123456789'), false);
});

test('037 · explicit session and signed row must agree, even for automatic ticket reads', async t => {
  const f = await fixture(t);
  f.setRows([first,second]);
  const at = (text:string,args:Record<string,unknown>) =>
    f.voice(text,{automatic:true,intent:{kind:'task',route:'ticket',args}});
  assert.equal(await at('周六14:00的场地入口在哪？',{day:'周日',time:'14:00'}),undefined);
  assert.equal(await at('周六14:00的场地入口在哪？',{day:'周六',time:'16:00'}),undefined);
  assert.deepEqual(f.events,[]);
  const reply = await at('星期六16:00看东馆周六特展，南门能进吗？',{day:'星期六',time:'16:00',title:first.title});
  assert.equal(reply?.text,'周六 16:00 入场，从东馆南门进。');
  assert.deepEqual(f.counts(),{nativeClickCount:1,opened:second.key});
});

test('037 · a same-ticket reference cannot silently point at the only other ticket', async t => {
  const f = await fixture(t);
  const pending = f.voice();
  await settle();
  await f.approve(true);
  await pending;
  assert.equal(f.permission()?.status,'active');
  f.setRows([second]);
  await f.voice('原先那张票，入口有变化吗？',{automatic:true,intent:{kind:'task',route:'ticket',args:{thisTicket:true}}});
  assert.equal(f.permission()?.status,'windowChanged');
  assert.deepEqual(f.counts(),{nativeClickCount:1,opened:first.key});
});

test('037 · automatic ticket receipt narrows a follow-up but never grants repeat access', async t => {
  const f = await fixture(t);
  const intent = {kind:'task',route:'ticket',args:{thisTicket:true}};
  const firstRead = await f.voice('这张票进哪扇门？',{automatic:true,intent});
  assert.equal(firstRead?.text,'周六 14:00 入场，从东馆南门进。');
  assert.equal(f.permission(),undefined);
  const again = f.voice('这张票呢？',{intent});
  await settle();
  assert.equal(f.activity()?.ticket?.stage,'review');
  await f.approve();
  await again;
  f.setRows([second]);
  await f.voice('同一张票的入口呢？',{automatic:true,intent});
  assert.deepEqual(f.counts(),{nativeClickCount:1,opened:first.key});
});
