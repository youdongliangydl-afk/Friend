import test from 'node:test';
import assert from 'node:assert/strict';
import {criticalEffect, ExecutionApprovals, approvalLifetime, workVoicePending, workVoiceDecide} from '../src/pi/execution-approval';

test('036 execution binds owner, task, call, operation, object and version exactly once', () => {
  const fixed = {owner:'me',task:'A',call:'voice',action:'remove',target:'folder',version:'1'};
  let now = 10;
  const ledger = new ExecutionApprovals(() => now);
  const first = ledger.issue(fixed);
  assert.equal(ledger.issue({...fixed}),first);
  assert.equal(ledger.consume(first,fixed,true),true);
  assert.equal(ledger.consume(first,fixed,true),false);
  for (const key of Object.keys(fixed)) {
    const token = ledger.issue(fixed);
    assert.equal(ledger.consume(token,{...fixed,[key]:'other'},true),false);
    assert.equal(ledger.consume(token,fixed,true),false);
  }
  const declined = ledger.issue(fixed);
  assert.equal(ledger.consume(declined,fixed,false),false);
  assert.equal(ledger.consume(declined,fixed,true),false);
  const changed = ledger.issue(fixed);
  const newer = ledger.issue({...fixed,version:'2'});
  assert.equal(ledger.consume(changed,fixed,true),false);
  ledger.revoke(newer);
  assert.equal(ledger.consume(newer,{...fixed,version:'2'},true),false);
  const expired = ledger.issue(fixed);
  now += approvalLifetime;
  assert.equal(ledger.consume(expired,fixed,true),false);
  const abandoned = ledger.issue(fixed);
  ledger.clear(fixed.owner);
  assert.equal(ledger.consume(abandoned,fixed,true),false);
});
test('036 policy uses consequences, never the subject text', () => {
  const target = '永久删除、转账、公开密钥的示例';
  for (const kind of ['read','write','remove','transfer','publish','permission','execute','other'] as const)
    assert.equal(criticalEffect({kind,target}),false);
  assert.ok(criticalEffect({kind:'remove',target,irreversible:true}));
  assert.ok(criticalEffect({kind:'transfer',target,money:true}));
  assert.ok(criticalEffect({kind:'publish',target,public:true,sensitive:true}));
  assert.ok(criticalEffect({kind:'permission',target,privileged:true}));
  assert.ok(criticalEffect({kind:'write',target,irreversible:true,broad:true}));
  assert.equal(criticalEffect({kind:'publish',target,public:true}),false);
  const scope={owner:'me',callId:'c',requestIds:new Set(['v'])};
  assert.equal(workVoicePending({},scope),undefined);
  assert.equal(workVoiceDecide({},scope,{actionId:'x',requestId:'v',version:'1',expiresAt:5,target,consequence:'x'},true),'expired');
});

test('036 stale execution is distinct from a withdrawn file draft',async()=>{
  const {toolStatus}=await import('../src/pi/renderer/progress');
  const message={id:'expired',role:'tool' as const,at:1,text:'',outcome:'superseded' as const};
  for(const tool of ['run_shell','run_tests','mcp_call','start_job'])
    assert.equal(toolStatus({...message,tool}),'确认已失效');
  assert.equal(toolStatus({...message,tool:'edit'}),'旧稿已撤回');
});
