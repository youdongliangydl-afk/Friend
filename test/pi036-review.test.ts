import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Pending} from '../src/pi/shared';
import {ExecutionReviews} from '../src/pi/execution-review';

function review(tool: string, payload: object) {
  const source='voice-'+randomUUID();
  const origin={owner:'me',task:'task',authority:'issued',source,workspace:process.cwd()};
  const scope={owner:'me',callId:'only',requestIds:new Set([source])};
  const req:Pending={id:randomUUID(),callId:randomUUID(),kind:'approval',tool:'mcp_call',risk:'external',
    target:tool,title:'提交',detail:JSON.stringify(payload)};
  const gate=new ExecutionReviews();
  const phase=gate.prepare(req,origin);
  assert.equal(phase,'critical');
  assert.equal(gate.current(req,origin),true);
  return {gate,origin,req,scope,snapshot:gate.voice(req,scope)};
}

test('payment units and the real payee survive projection, incomplete terms cannot be spoken as consent',()=>{
  const good=review('payments/pay',{amountCents:1234,currency:'USD',to:'TEST PAYEE'});
  assert.ok(good.snapshot);
  assert.match(good.snapshot.target,/12\.34/);
  assert.match(good.snapshot.target,/USD/);
  assert.match(good.snapshot.target,/TEST PAYEE/);
  for (const payload of [
    {amountMinor:1234,currency:'ZZZ',to:'TEST PAYEE'},
    {amountCents:1234,currency:'USD'},
    {amountCents:1234,to:'TEST PAYEE'},
  ]) assert.equal(review('payments/pay',payload).snapshot,undefined);
});

test('a record count and a multi-directory list cannot collapse to a prefix',()=>{
  const rows=['一','二','三','四'];
  const records=review('files/delete_records',{recordIds:rows,permanent:true});
  assert.equal(records.snapshot?.count,4);
  assert.equal(records.snapshot?.unit,'项');
  assert.deepEqual(records.snapshot?.targets,rows);
  const paths=['甲/A','甲/B','乙/C','乙/D','乙/E'];
  const files=review('files/delete_files',{paths,permanent:true,version:'v2'});
  assert.equal(files.snapshot?.unit,'份文件');
  assert.equal(files.snapshot?.count,5);
  for (const path of paths) assert.ok(files.snapshot?.target.includes(path));
  assert.equal(files.gate.voice(files.req,{...files.scope,callId:'other'}),undefined);
  assert.equal(files.gate.current(files.req,{...files.origin,authority:'changed'}),false);
  files.gate.revoke(files.scope);
  assert.equal(files.gate.current(files.req,files.origin),false);
});

test('an oversized cross-project list remains reviewable in the UI without a truncated voice decision',()=>{
  const paths=Array.from({length:90},(_,i)=>'目录'+i+'/明细.csv');
  const {req,snapshot}=review('files/delete_files',{paths,permanent:true});
  assert.equal(snapshot,undefined);
  assert.deepEqual(JSON.parse(req.detail).paths,paths);
});
