import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { DoroMac, type DesktopRuntime } from '../src/pi/doro-mac';
import type { MacPolicy } from '../src/pi/doro-mac-policy';
import type { nativeWindow } from '../src/pi/doro-native';
import { voiceDesktopPlan } from '../src/pi/freefall-voice';
import { freefallRevision } from '../src/pi/freefall';

const ownerId = 'isolated-owner';
const target = { pid: 351, window: 'original' };
const digit = { ...target, action: 'click', x: 20, y: 30 };
const secondApp = { name:'文本编辑', bundleId:'com.apple.TextEdit', pid:352, window:'other', title:'second-title' };
const observe = { bundleId: 'com.apple.calculator' };
const sentence = '在计算器中点击数字7。';
const form = '在费用面板里把金额填为「6942 元」，备注填为「物料费 · 四组平摊」，先别提交。';
const saveSentence = '在文本编辑的报告.txt里追加一句先保存报价草稿然后保存。';

// Offline tool outputs, supplied separately from the transcript. Native window
// identity, consent, posting and readback still go through the real host.
const click = {kind:'click',input:'7'};
const calculator = {operation:'operate',app:'计算器',steps:[click]};
const savePlan = {operation:'operate',app:'文本编辑',title:'报告.txt',steps:[{kind:'append',input:'先保存报价草稿',save:true}]};
async function fixture(t: TestContext, policy: Partial<MacPolicy>, text = sentence, automatic = false,
                       intent:Record<string,unknown> = calculator) {
  const db = new DatabaseSync(':memory:');
  const isForm = text === form;
  const savesDocument = text === saveSentence;
  const dir = savesDocument ? mkdtempSync(join(tmpdir(), 'friend-036-desktop-')) : undefined;
  const document = dir ? join(dir, '报告.txt') : undefined;
  if (document) writeFileSync(document, '原文\n');
  t.after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const app = savesDocument ? { ...secondApp, pid: target.pid } :
    isForm ? { name: '费用面板', bundleId: 'test.fields' } : { name: '计算器', ...observe };
  const state = {
    screen: true, control: true, sensitive: true, protected: false, foreground: false, reads: 0,
    captures: 0, posts: 0, display: '0', field: '', muted: 0, route: true, changed: false,
    onStatus: undefined as (() => void) | undefined,
    wrong: false, title: savesDocument ? '报告.txt' : 'original-title', fields: ['', ''], controlLabel: '7',
    saves: 0,
  };
  const verified: number[] = [];
  const projected: [string, boolean][] = [];
  const phases: (string | undefined)[] = [];
  const runtime: DesktopRuntime = {
    callId: 'isolated-call', automatic,
    model: { id:'current', label:'fixture', valid: () => state.route, images:true },
    verified: reading => verified.push(reading.value),
  };
  let interrupt: (() => void) | undefined;
  const adapter: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    const current = { ...app, ...target, title: state.title, frontmost: state.foreground,
      ...(state.changed && { window:'replacement' }), bounds: { width: 400, height: 300 } };
    if (action === 'status') {
      assert.deepEqual(args, {});
      state.onStatus?.();
      return { freefall: { revision:freefallRevision, native:true, ready:true },
        accessibility:true, inputPosting:state.control, inputMonitoring:true, screenCapture:state.screen };
    }
    if (action === 'apps') return { apps: [{ ...app, running:true, pid:target.pid },
      ...(!savesDocument ? [{ ...secondApp, running:true }] : [])] };
    if (action === 'freefallTarget' && args.bundleId === secondApp.bundleId && !savesDocument) return secondApp;
    if (action === 'focus') return { ...app, pid:target.pid };
    projected.push([action, args.allowSensitive === true]);
    if (state.protected || (state.sensitive && !args.allowSensitive))
      return { freefallPrivacy:'protected', notPosted:true };
    if (action === 'freefallTarget') return current;
    if (action === 'inspect') {
      state.reads++;
      return { ...current, foregroundIdentity:true, elements:document ?
        [{ id:'document', canSet:true, value:readFileSync(document, 'utf8') }] : isForm ?
        ['金额','备注'].map((label,i) => ({ id:'field-'+i, x:20, y:30+i*40, role:'AXTextField', label,
          value:state.fields[i], canPress:true, editable:true, focused:state.field === 'field-'+i })) :
        [{ id:'display', value:state.display }, { id:'key', label:state.controlLabel, x:20,y:30,canPress:true },
          {id:'second', label:'8', x:50,y:30,canPress:true }] };
    }
    if (action === 'setText' && document) {
      assert.equal(args.save, true);
      assert.equal(args.window, target.window);
      assert.equal(args.element, 'document');
      state.saves++;
      appendFileSync(document, String(args.text));
      return { ok:true, saveStatus:'saved', windowVerified:true };
    }
    if (action === 'watchInput') {
      ready?.();
      return new Promise((resolve,reject) => {
        interrupt = () => resolve({interrupted:true});
        signal.addEventListener('abort', () => reject(Error('cancelled')), {once:true});
      });
    }
    if (action === 'startForeground') {
      state.foreground = true;
      return { ok:true,prepared:true };
    }
    if (action === 'screenshot') {
      state.captures++;
      return { ...current, scope:args.scope, region:args.region, jpeg:'/9j/AA==',width:80,height:40 };
    }
    if (action === 'foregroundInput') {
      assert.equal(args.window,target.window);
      assert.equal(args.bundleId,app.bundleId);
      state.posts++;
      if (isForm && args.action === 'click') state.field = String(args.control);
      else if (isForm && args.action === 'type') {
        assert.equal(args.control,state.field);
        state.fields[Number(state.field.at(-1))] += String(args.text);
      } else {
        const number = args.control === 'second' ? '8' : '7';
        assert.equal(args.control,args.x === 50 ? 'second' : 'key');
        if (!state.wrong) state.display = state.display === '0' ? number : state.display + number;
      }
      return { ok:true,route:'freefall',dryRun:false,freefall:freefallRevision,events:3 };
    }
    throw Error('Unexpected helper action ' + action);
  };
  const mac = new DoroMac(db, {cancel() {}} as never, owner => owner === ownerId, Date.now, adapter,
    undefined, undefined, owner => { phases.push(mac.activity(owner)?.phase); }, () => 'account');
  mac.setFreefallPrivacyHandler(() => { state.muted++; return true; });
  t.after(() => { mac.cancel(); db.close(); });
  const save = (patch: Partial<MacPolicy>) => mac.settings({ownerId,action:'save',patch});
  await save({control:'interact',foreground:true,...policy});
  const run = (name: string, args: Record<string, unknown> = {}, request = 'turn', message = text,
               plan: Record<string,unknown> = intent) =>
    mac.personal(ownerId,request,message,true,name,args,new AbortController().signal,
      () => true,{},'entry',{...runtime, voicePlan:voiceDesktopPlan(message,{kind:'task',route:'desktop',args:plan})}) as Promise<Record<string, unknown>>;
  const inspect = () => run('mac_inspect',{bundleId:app.bundleId});
  const begin = async () => {
    const pending = inspect();
    void pending.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    const grant = mac.freefall.view(ownerId);
    if (!grant) { await pending; assert.fail('missing consent'); }
    assert.equal(grant.phase,'confirm');
    assert.equal(state.posts,0);
    await mac.settings({ownerId,action:'freefallAllow',token:grant.token});
    await pending;
    await run('mac_input',{...target,action:'bringToFront'});
    await inspect();
    return grant.token;
  };
  return { mac, state, projected, verified, phases, run, inspect, save, begin, document,
    interrupt: () => interrupt?.() };
}

test('036 · ordinary voice work in an authorized window posts once without review', async t => {
  const f = await fixture(t, { allowSensitive: true }, sentence, true);
  await f.inspect();
  assert.equal(f.mac.activity(ownerId)?.phase, 'active');
  f.mac.endVoice(ownerId, ['older-turn'], 'older-call');
  assert.equal(f.mac.activity(ownerId)?.phase, 'active');
  await f.run('mac_input', { ...target, action: 'bringToFront' });
  await f.inspect();
  await f.run('mac_input', digit);
  assert.equal((await f.inspect()).verified, true);
  assert.deepEqual(f.verified, [7]);
  assert.equal(f.state.display, '7');
  assert.equal(f.state.posts, 1);
  assert.equal(f.phases.includes('confirm'), false);
  assert.equal(f.mac.freefall.session(ownerId), undefined);
  f.mac.endVoice(ownerId, ['turn'], 'isolated-call');
  await assert.rejects(f.run('mac_input', digit));
  assert.equal(f.state.posts, 1);
});

test('036 · an explicitly named, authorized TextEdit append saves exactly once in the background', async t => {
  const f = await fixture(t, { allowSensitive: true }, saveSentence, true, savePlan);
  const inspect = () => f.run('mac_inspect', { bundleId: secondApp.bundleId });
  const save = (text: string) => f.run('mac_insert', { ...target, element: 'document', text, save: true });
  await inspect();
  assert.equal(f.mac.activity(ownerId)?.phase, 'active');
  const receipt = await save('先保存报价草稿');
  assert.equal(receipt.diskVerified, true);
  assert.equal(receipt.windowVerified, true);
  assert.equal(readFileSync(f.document!, 'utf8'), '原文\n先保存报价草稿');
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.posts, 0);
  assert.equal(f.phases.includes('confirm'), false);
  await inspect();
  await assert.rejects(save('先保存报价草稿'));
  assert.equal(f.state.saves, 1);
});

test('036 · a substituted saved append is rejected before any file write', async t => {
  const f = await fixture(t, { allowSensitive: true }, saveSentence, true, savePlan);
  await f.run('mac_inspect', { bundleId: secondApp.bundleId });
  await assert.rejects(f.run('mac_insert', { ...target, element: 'document', text: '别的文字', save: true }));
  assert.equal(readFileSync(f.document!, 'utf8'), '原文\n');
  assert.equal(f.state.saves, 0);
});

test('036 · the desktop never posts an opaque destructive button even under automatic execution', async t => {
  const f = await fixture(t, { allowSensitive: true }, '在计算器中点击删除。', true,
    {...calculator,steps:[{kind:'click',input:'删除'}]});
  f.state.controlLabel = '删除';
  await f.inspect();
  await f.run('mac_input', { ...target, action: 'bringToFront' });
  await f.inspect();
  await assert.rejects(f.run('mac_input', digit), /目标控件无法核实/);
  assert.equal(f.state.posts, 0);
  assert.equal(f.state.display, '0');
});

for (const screenPerception of [false,true]) for (const allowSensitive of [false,true]) {
  test('Personal classified scene follows only sensitive setting '+JSON.stringify({screenPerception,allowSensitive}), async t => {
    const f = await fixture(t,{screenPerception,allowSensitive});
    if (!allowSensitive) {
      await assert.rejects(f.inspect(),/受保护/);
      assert.equal(f.state.muted,1);
      assert.equal(f.state.reads,0);
      assert.equal(f.state.posts,0);
      assert.equal(f.mac.activity(ownerId)?.phase,'private');
      await f.save({allowSensitive:true});
      await assert.rejects(f.inspect(),/停止/);
    } else {
      await f.begin();
      assert.equal((await f.run('mac_input',digit)).verified,false);
      assert.deepEqual(f.verified,[]);
      assert.equal((await f.inspect()).verified,true);
      assert.equal(f.state.display,'7');
      assert.equal(f.state.posts,1);
      assert.deepEqual(f.verified,[7]);
      assert.equal(f.state.muted,0);
      assert.ok(f.projected.every(([,enabled]) => enabled));
    }
    assert.equal(f.state.captures,0);
  });
}

test('Revoking and re-enabling screen access discards old frames but preserves the approved control operation', async t => {
  const f = await fixture(t,{screenPerception:true,allowSensitive:true});
  const token = await f.begin();
  const capture = () => f.run('mac_screenshot',{...target,scope:'window'});
  const frame = await capture();
  assert.equal(f.state.captures,1);
  assert.equal(f.mac.activity(ownerId)?.perception,'window');
  await f.save({screenPerception:false});
  assert.equal(await f.mac.perception.checkDispatch(ownerId,'turn','current',[String(frame.perceptionTicket)]),false);
  await assert.rejects(capture());
  await f.save({screenPerception:true});
  await assert.rejects(capture());
  assert.equal(f.state.captures,1);
  assert.equal(f.mac.freefall.view(ownerId)?.token,token);
  await f.run('mac_input',digit);
  await f.inspect();
  assert.deepEqual(f.verified,[7]);
  await f.save({allowSensitive:false});
  assert.equal(f.mac.freefall.view(ownerId),undefined);
  await f.save({allowSensitive:true});
  await assert.rejects(f.run('mac_input',digit));
  assert.equal(f.state.posts,1);
});

test('Pre-authorized read works without control or input access, and cannot grant a click or send to a changed model', async t => {
  const f = await fixture(t,{control:'off',foreground:false,screenPerception:true,allowSensitive:true});
  f.state.control = false;
  f.state.foreground = true;
  const view = await f.run('mac_inspect',{},'read','查看当前屏幕',{operation:'read'});
  assert.equal(view.readOnly,true);
  assert.equal(f.state.captures,0);
  assert.equal(f.mac.freefall.view(ownerId),undefined);
  f.state.route = false;
  assert.equal(await f.mac.perception.checkDispatch(ownerId,'read','current',[String(view.perceptionTicket)]),false);
  await assert.rejects(f.run('mac_input',digit));
  assert.equal(f.state.posts,0);
});

for (const failure of ['protected','permission','wrong','window','stop','takeover','hangup','model','forged'] as const) {
  test('Host rejects stale input, false completion and replay on '+failure,async t => {
    const f = await fixture(t,{allowSensitive:true,screenPerception:true});
    const token = await f.begin();
    if (failure === 'protected' || failure === 'permission') {
      f.state.protected = failure === 'protected';
      f.state.control = failure !== 'permission';
      const pending = f.run('mac_input',digit);
      void pending.catch(() => {});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.mac.freefall.activity(ownerId)?.phase,'private');
      await f.mac.settings({ ownerId,action:'freefallStop',token:f.mac.freefall.activity(ownerId)?.token });
      await assert.rejects(pending);
    } else if (failure === 'wrong' || failure === 'window') {
      f.state.wrong = failure === 'wrong';
      await f.run('mac_input',digit);
      f.state.changed = failure === 'window';
      await assert.rejects(f.inspect());
    } else if (failure === 'forged') {
      for (const key of ['allowSensitive','screenPerception','preauthorized','model','marker'])
        await assert.rejects(f.run('mac_input',{...digit,[key]:true}));
      await f.mac.settings({ownerId,action:'freefallStop',token});
    } else if (failure === 'stop') await f.mac.settings({ownerId,action:'freefallStop',token});
    else if (failure === 'takeover') { f.interrupt(); await new Promise(resolve => setImmediate(resolve)); }
    else if (failure === 'hangup') f.mac.endVoice(ownerId,['turn']);
    else f.mac.invalidateDesktop(ownerId);
    await assert.rejects(f.run('mac_input',digit));
    assert.equal(f.state.posts,failure === 'wrong' || failure === 'window' ? 1 : 0);
    assert.deepEqual(f.verified,[]);
  });
}

for (const stop of ['finish','revoke','takeover','changed','wrong-focus'] as const) {
  test('Only the authorized empty fields receive text, with same-field readback and no submit: '+stop, async t => {
    const f = await fixture(t,{allowSensitive:true},form,false,{operation:'operate',app:'费用面板',steps:[
      {kind:'field',label:'金额',input:'6942 元'}, {kind:'field',label:'备注',input:'物料费 · 四组平摊'}]});
    await f.begin();
    const fill = async (i: number) => {
      await f.run('mac_input',{...digit,y:30+40*i});
      await f.inspect();
      const result = await f.run('mac_input',{...target,action:'type',text:i?'物料费 · 四组平摊':'6942 元'});
      assert.equal(result.verified,false);
      assert.equal((await f.inspect()).fieldVerified,true);
    };
    await fill(0);
    assert.deepEqual(f.state.fields,['6942 元','']);
    if (stop === 'finish') {
      await fill(1);
      assert.deepEqual(f.state.fields,['6942 元','物料费 · 四组平摊']);
      assert.equal(f.state.posts,4);
    } else {
      if (stop === 'revoke') { await f.save({allowSensitive:false}); await f.save({allowSensitive:true}); }
      if (stop === 'takeover') assert.equal(f.mac.takeOverFreefall(ownerId),true);
      if (stop === 'changed') { f.state.changed = true; await assert.rejects(f.inspect()); }
      if (stop === 'wrong-focus') {
        await f.run('mac_input',{...digit,y:70});
        f.state.field = 'field-0';
        await f.inspect();
        await assert.rejects(f.run('mac_input',{...target,action:'type',text:'物料费 · 四组平摊'}));
      }
      await assert.rejects(fill(1));
      assert.deepEqual(f.state.fields,['6942 元','']);
    }
    assert.equal(f.state.captures,0);
  });
}

for (const allowSensitive of [false,true]) {
  test('A classification change during an approved sequence preserves only permitted steps '+allowSensitive,async t => {
    const f = await fixture(t,{allowSensitive},'在计算器中点击数字7，再点击数字8。',false,
      {...calculator,steps:[click,{kind:'click',input:'8'}]});
    f.state.sensitive = false;
    const token = await f.begin();
    await f.run('mac_input',digit);
    await f.inspect();
    assert.deepEqual(f.verified,[7]);
    f.state.sensitive = true;
    const second = f.run('mac_input',{...digit,x:50});
    void second.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    if (allowSensitive) {
      await second;
      await f.inspect();
      assert.equal(f.mac.freefall.view(ownerId)?.token,token);
      assert.deepEqual(f.verified,[7,78]);
      assert.equal(f.state.posts,2);
      assert.equal(f.state.muted,0);
    } else {
      const privacy = f.mac.activity(ownerId);
      assert.equal(privacy?.phase,'private');
      assert.equal(f.state.muted,1);
      await f.mac.settings({ownerId,action:'freefallStop',token:privacy?.token});
      await assert.rejects(second);
      assert.equal(f.state.posts,1);
      assert.equal(f.state.display,'7');
    }
  });
}

test('An explicit second application requires its own approval after a verified result',async t => {
  const f = await fixture(t,{allowSensitive:true},'在计算器中点击数字7，再在文本编辑中输入记录。',false,
    {...calculator,steps:[click,{app:'文本编辑',kind:'type',input:'记录'}]});
  const original = await f.begin();
  await f.run('mac_input',digit);
  assert.deepEqual((await f.run('mac_apps',{query:'文本编辑'})).apps,
    [{name:secondApp.name,bundleId:secondApp.bundleId}]);
  await f.inspect();
  assert.deepEqual(f.verified,[7]);
  const second = f.run('mac_inspect',{bundleId:secondApp.bundleId});
  void second.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  const grant = f.mac.freefall.view(ownerId);
  assert.equal(grant?.phase,'confirm');
  assert.equal(grant?.title,secondApp.title);
  assert.notEqual(grant?.token,original);
  await assert.rejects(f.mac.settings({ownerId,action:'freefallAllow',token:original}));
  await f.mac.settings({ownerId,action:'freefallStop',token:grant?.token});
  await assert.rejects(second);
  assert.equal(f.state.posts,1);
});

test('A stop while rechecking input permission prevents the dispatch, even with a late positive status',async t => {
  const f = await fixture(t,{allowSensitive:true});
  const token = await f.begin();
  f.state.onStatus = () => {
    f.state.onStatus = undefined;
    assert.equal(f.mac.takeOverFreefall(ownerId),true);
  };
  await assert.rejects(f.run('mac_input',digit));
  assert.equal(f.mac.activity(ownerId)?.phase,'stopped');
  assert.ok(!f.mac.activity(ownerId)?.uncertain);
  await assert.rejects(f.mac.settings({ownerId,action:'freefallAllow',token}));
  await assert.rejects(f.run('mac_input',digit));
  assert.equal(f.state.posts,0);
});

test('Neither a matching request id nor a delegated caller may bypass the approved plan',async t => {
  const f = await fixture(t,{allowSensitive:true});
  await f.begin();
  for (const delegated of [false,true])
    await assert.rejects(f.mac.call(ownerId,'turn','mac_input',digit,new AbortController().signal,() => true,delegated));
  assert.equal(f.state.posts,0);
  await f.run('mac_input',digit);
  await f.inspect();
  assert.deepEqual(f.verified,[7]);
});
