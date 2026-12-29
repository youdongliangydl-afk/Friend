import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { watchedObjects } from '../src/pi/companion-source-access';
import { createCompanionSourceReader } from '../src/pi/companion-sources';
import { personalCalendarSeparator } from '../src/pi/companion-calendar-scope';
import type { PiHost } from '../src/pi/host';

const owner = 'synthetic-access-owner';
const host = {catalog: {sessions: new Map([[owner, {kind:'assistant'}]])}} as unknown as PiHost;
const base = {host, owner, signal: new AbortController().signal, check() {}};

test('background selection is a checked subset and survives restart without changing on-demand access', async () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const ids = ['oc_allowed', 'oc_offline', 'oc_other'];
  const scope = ids.join('\n');
  const input = {...base, kind: 'lark' as const, scope};
  const calls: string[] = [];
  const reader = createCompanionSourceReader({lark: async args => {
    if (args[0] === 'auth') return {appId:'test', identities:{user:{available:true,openId:'ou_demo'}}};
    const id = args[args.indexOf('--chat-id')+1];
    calls.push(id);
    return {ok: id !== ids[1], identity:'user', data: {chat_id:id,
      messages:[{msg_type:'text', content:'更新', create_time:Date.now()}]}};
  }});
  const binding = await reader.bindCompanionSource(input);
  assert.throws(() => policy.watchObjects(owner, 'lark', scope, [ids[0]]));
  policy.source(owner, 'lark', true, scope);
  for (const items of [['oc_unknown'], [ids[0], ids[0]]]) {
    assert.throws(() => policy.watchObjects(owner, 'lark', scope, items));
  }
  policy.watchObjects(owner, 'lark', scope, [ids[0]]);
  const grant = new CompanionPolicy(db).get(owner).grants.lark;
  assert.deepEqual(watchedObjects('lark', grant), [ids[0]]);
  await reader.readCompanionSource({...input,binding,watchOnly:watchedObjects('lark', grant)});
  assert.deepEqual(calls, [ids[0]]);
  calls.length = 0;
  const failures: number[] = [];
  await reader.readCompanionSource({...input,binding,onIssue:(_, indices) => failures.push(...indices)});
  assert.deepEqual(calls, ids);
  assert.deepEqual(failures, [1]);
  policy.watchObjects(owner, 'lark', scope, []);
  assert.equal(policy.get(owner).grants.lark.watch, undefined);
  assert.equal(policy.get(owner).grants.lark.enabled, true);
  policy.source(owner, 'lark', true, ids[1]);
  assert.throws(() => policy.watchObjects(owner, 'lark', scope, [ids[0]]));
});

test('calendar pair still verifies both identities but fetches events only for the selected calendar', async () => {
  const scope = '工作' + personalCalendarSeparator + '生活';
  const input = {...base, kind: 'calendar' as const, scope};
  const reads: string[] = [];
  const reader = createCompanionSourceReader({mac: async request => {
    assert.equal(request.kind, 'calendar');
    if (request.expected) reads.push(request.name);
    const now = Date.now();
    return {ok:true,identity:request.name,rows:[{id:'item',title:'示例',start:now,end:now+1_000_000}]};
  }});
  const binding = await reader.bindCompanionSource(input);
  const results = await reader.readCompanionSource({...input,binding,watchOnly:['生活']});
  assert.deepEqual(reads, ['生活']);
  assert.deepEqual(results.map(item=>item.scene), ['life']);
});
