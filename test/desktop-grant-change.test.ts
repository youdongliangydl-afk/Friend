import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { desktopModelChange, desktopPolicyChange } from '../src/pi/desktop-grant-change';
import { type MacPolicy } from '../src/pi/doro-mac-policy';
import { desktopIntent } from '../src/pi/freefall-intent';
import { PiHost } from '../src/pi/host';
import { companionModelRoute, companionToolData } from '../src/pi/companion-model';

test('changing the screen or vision grant preserves unrelated controls', () => {
  const both: MacPolicy = { foreground: true, control: 'interact', visual: false, mail: 'off',
    screenPerception: true, allowSensitive: true };
  assert.equal(desktopPolicyChange(both, { ...both, screenPerception: false }), 'perception');
  assert.equal(desktopPolicyChange(both, { ...both, mail: 'draft' }), undefined);
  assert.equal(desktopPolicyChange(both, { ...both, allowSensitive: false }), 'desktop');
  assert.equal(desktopPolicyChange(both, { ...both, control: 'off', screenPerception: false }), 'desktop');
  assert.equal(desktopModelChange(['apps','context','vision'], ['apps','context']), 'perception');
  assert.equal(desktopModelChange(['apps','context','vision'], ['apps']), 'desktop');
  assert.equal(desktopModelChange(['apps','context'], ['memory','context','apps']), undefined);
  assert.deepEqual(companionToolData('mac_note'), ['apps','context']);
  assert.deepEqual(companionToolData('mac_calculate'), ['apps','context']);
  assert.deepEqual(companionToolData('mac_screenshot'), ['apps','context','vision']);
});

// Isolate the real Host message handler. Resolve the synthetic status probe
// only after the owning turn, model, permission or process may have changed.
function setup() {
  const model = { model:'fixture', baseUrl:'http://127.0.0.1:9999/v1', apiKey:'fixture' };
  const s = { id:'owner', kind:'assistant', profileId:'first', archived:false };
  const route = companionModelRoute(model, 'first');
  const r = { ready:true, userRequestId:'request-1', revision:1, companionProfileId:'first',
    companionRoutes:new Map([['first',route]]) };
  let release!: (value: boolean) => void;
  const promise = new Promise<boolean>(resolve => { release = resolve; });
  const gate = { promise, resolve: release };
  const checks: unknown[][] = [], answers: {value:boolean;error?:string}[] = [];
  const host = Object.assign(Object.create(PiHost.prototype), {
    live: new Map([[s.id,r]]), catalog:{ sessions:new Map([[s.id,s]]) },
    companionAllows:() => true,
    config:{ get:() => ({profiles:[{id:'first'}]}), model:()=>model },
    perceptionDispatch: (...args:unknown[])=>{ checks.push(args); return gate.promise; },
    post: (_s:unknown, _r:unknown, value:{value:boolean}) => answers.push(value),
  });
  const send = (args:Record<string,unknown>={}) => host.receive(s,r,{
    type:'modelDispatch', id:'dispatch', profileId:s.profileId, route,
    classes:['chat','apps','context','vision'], perceptionTickets:['once'], ...args,
  });
  return {host,model,r,s,route,gate,checks,answers,send};
}

test('Host delays only the matching ticketed Personal dispatch until screen recheck returns', async () => {
  const h=setup();
  h.send();
  assert.deepEqual(h.checks,[['owner','request-1',h.route,['once']]]);
  assert.equal(h.answers.length,0);
  h.gate.resolve(true);
  await flush();
  assert.equal(h.answers[0].value,true);
  h.send({perceptionTickets:undefined});
  assert.equal(h.answers.length,2);
  assert.equal(h.checks.length,1);
});

test('permission, owner, revision, route and turn changes abort pending screen submission', async () => {
  for(const mutation of ['profile','scope','revision','route','request','archived','system','worker']) {
    const h=setup();
    h.send();
    assert.equal(h.checks.length,1);
    if(mutation==='profile')h.s.profileId='other';
    if(mutation==='scope')h.host.companionAllows=()=>false;
    if(mutation==='revision')h.r.revision++;
    if(mutation==='route')h.model.model='changed';
    if(mutation==='request')h.r.userRequestId='request-2';
    if(mutation==='archived')h.s.archived=true;
    if(mutation==='worker')h.host.live.clear();
    h.gate.resolve(mutation!=='system');
    await flush();
    if(mutation==='worker')assert.equal(h.answers.length,0);
    else assert.equal(h.answers[0].value,false,mutation);
  }
});

test('Work, missing checkers, other turns and malformed screen requests cannot use a ticket', () => {
  for(const mutation of ['work','missing','other','malformed']) {
    const h=setup();
    if(mutation==='work')h.s.kind='chat';
    if(mutation==='missing')h.host.perceptionDispatch=undefined;
    h.send(mutation==='other'?{contextRequestId:'wrong'}:mutation==='malformed'?{perceptionTickets:[1]}:{});
    assert.equal(h.checks.length,0);
    assert.equal(h.answers[0].value,false,mutation);
  }
});

test('withdrawn narration cannot start a desktop task even when recognition omits punctuation', () => {
  for (const text of ['在计算器点击数字3取消。', '在计算器点击数字三，算了吧', '在计算器点击数字3别点']) {
    assert.equal(desktopIntent(text), false, text);
    assert.equal(desktopIntent('【语音转写】' + text), false, text);
  }
  assert.equal(desktopIntent('在计算器点击数字3。'), true);
  assert.equal(desktopIntent('在备忘录中点击「取消」按钮。'), true);
});
