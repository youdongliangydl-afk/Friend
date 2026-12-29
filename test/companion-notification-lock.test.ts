import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DoroMac } from '../src/pi/doro-mac';

test('temporary desktop unavailability aborts a read, blocks new actions, and respects manual pause on return',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const actions:string[]=[];
  let pending:AbortSignal|undefined;
  let cancels=0;
  const mac=new DoroMac(db,{cancel(){cancels++;}} as never,owner=>owner==='qa',Date.now,
    (async (action:string,_args:unknown,signal:AbortSignal)=>{
      actions.push(action);
      if(action==='status') return {accessibility:true};
      if(action==='inspect'){
        pending=signal;
        return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('stopped by lock'))));
      }
      throw Error('Unexpected action');
    }) as never);
  await mac.settings({ownerId:'qa',action:'save',patch:{control:'read'}});
  const inspect=()=>mac.call('qa','task','mac_inspect',{},new AbortController().signal,()=>true);
  const running=inspect();
  assert.ok(pending);
  mac.setSessionUnavailable(true);
  mac.setSessionUnavailable(true);
  await assert.rejects(running,/stopped by lock/);
  assert.equal(pending.aborted,true);
  assert.equal(cancels,1);
  assert.equal(mac.paused('qa'),true);
  await assert.rejects(inspect());
  await assert.rejects(mac.settings({ownerId:'qa',action:'read'}));
  assert.deepEqual(actions,['status','inspect']);
  mac.setSessionUnavailable(false);
  assert.equal(mac.paused('qa'),false);
  assert.equal((await mac.settings({ownerId:'qa',action:'read'})).policy.control,'read');
  await mac.settings({ownerId:'qa',action:'halt'});
  mac.setSessionUnavailable(true);
  mac.setSessionUnavailable(false);
  assert.equal(mac.paused('qa'),true);
  assert.equal(mac.paused('other'),true);
});
