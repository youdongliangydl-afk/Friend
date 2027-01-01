import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PiEngine} from '../src/pi/engine';
import {voicePrefix} from '../src/pi/personal-voice-contract';
import {fixture} from './evolution-fixture';
import type {VoiceDispatch} from '../src/pi/voice-intent';

test('Personal spoken external requests omit the local copy tool only during the matching turn',async t=>{
  const f=fixture(t);
  f.manager.currentVoiceCall=()=> 'fixture';
  const names=['tool_search','mcp_call','personal_review_copies','ask_user'];
  let active=names;
  const e=Object.assign(Object.create(PiEngine.prototype),{
    tools:names.map(name=>({name})),workMode:'normal',emit(){},
    session:{setActiveToolsByName(next:string[]){active=next},getActiveToolNames:()=>active},
  });
  const apply=(id:string,intent?:VoiceDispatch)=>{
    if(intent)f.manager.voiceInput({ownerId:f.owner.id,requestId:id,text:voicePrefix+'核对这批资料',
      reference:{},closing:false,intent});
    const hidePersonalCopies=f.manager.hidePersonalCopies(f.owner,id);
    e.applyToolScope({id,hidePersonalCopies});
  };
  apply('voice-'+randomUUID(),{kind:'task',route:'agent'});
  assert.deepEqual(active,['tool_search','mcp_call','ask_user']);
  apply('voice-'+randomUUID(),{kind:'task',route:'fileCopies',args:{op:'review'}});
  assert.deepEqual(active,names);
  apply('voice-'+randomUUID(),{kind:'query'});
  assert.ok(!active.includes('personal_review_copies'));
  apply(randomUUID());
  assert.deepEqual(active,names);
});
