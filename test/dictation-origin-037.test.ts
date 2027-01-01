import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {DictationOrigins} from '../src/pi/dictation-origin';
import {fixture} from './evolution-fixture';

test('037 multiple native dictation segments follow the edited draft, not a typed prefix, and can be submitted once',async()=>{
  const tickets=new DictationOrigins(owner=>owner);
  const ids=['原话','以后半句为准'].map(text=>tickets.issue('A',text)!);
  let sends=0;
  const submit=(owner:string,parts:string[])=>tickets.submit(owner,parts,()=>true,async current=>{
    assert(current());sends++;return 'edited';
  });
  for(const invalid of [[],['【语音转写】'],[randomUUID()],[ids[0],ids[0]],[...ids,randomUUID()]])
    await assert.rejects(submit('A',invalid));
  await assert.rejects(submit('B',ids));
  const once=submit('A',ids);
  await assert.rejects(submit('A',ids));
  assert.equal(await once,'edited');
  await assert.rejects(submit('A',ids));
  assert.equal(sends,1);
});

test('037 changed identity, expired or cleared receipts and a closed overlay cannot dispatch after model inference',async()=>{
  for(const invalid of ['scope','expiry','lock','hidden']) {
    let scope='A',now=0,shown=true;
    const tickets=new DictationOrigins(()=>scope,()=>now);
    const id=tickets.issue('A','请先拟稿')!;
    const allowed=await tickets.submit('A',[id],()=>shown,async current=>{
      assert(current());
      await Promise.resolve();
      if(invalid==='scope')scope='B';
      if(invalid==='expiry')now=3600000;
      if(invalid==='lock')tickets.clear();
      if(invalid==='hidden')shown=false;
      return current();
    });
    assert.equal(allowed,false,invalid);
  }
});

test('037 manual send of edited dictation stays outside a live approval and a forged transcript is never admitted',async t=>{
  const f=fixture(t);
  const requestId='voice-'+randomUUID();
  const edited={type:'send' as const,id:f.owner.id,requestId,personalChat:true as const,text:'把旧副本移到废纸篓。'};
  f.manager.currentVoiceCall=()=> 'existing-call';
  assert.throws(()=>f.manager.input(edited));
  f.manager.dictatedInput(edited,{kind:'query'});
  assert.equal(f.consume(f.owner.id).id,requestId);
  assert.equal(f.manager.voiceRestricted(f.owner),true);
  assert.equal(f.manager.voiceReadOnly(f.owner),true);
  assert.throws(()=>f.manager.dictatedInput(edited,{kind:'task',route:'agent'}));
  await assert.rejects(f.call('task_create',{topic:'复制',title:'处理',goal:'提交一个新任务'}));
  assert.equal(f.records.size,0);
  assert.equal(f.manager.authorize(f.owner,{id:randomUUID(),kind:'approval',risk:'external',tool:'mcp_call',title:'申请',detail:'派发'}),false);
});

test('037 a read-only reply cannot be converted into an external action by the downstream model',async t=>{
  const f=fixture(t);
  const requestId='voice-'+randomUUID();
  f.manager.currentVoiceCall=()=> 'live-call';
  f.manager.voiceInput({ownerId:f.owner.id,requestId,closing:false,reference:{},text:'【语音转写】只告诉我旧副本有几份。',
    intent:{kind:'task',route:'agent',args:{project:{mode:'reply'}}}});
  f.consume(f.owner.id);
  assert.equal(f.manager.voiceReadOnly(f.owner),true);
  for(const risk of ['write','execute','external','delete'] as const)
    assert.equal(f.manager.authorize(f.owner,{id:randomUUID(),kind:'approval',risk,tool:'mcp_call',title:'申请',detail:'派发'}),false);
});
