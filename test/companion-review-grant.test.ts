import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewGrant } from '../src/pi/renderer/personal-matter-view';
import type { DataClass } from '../src/pi/companion-contract';
import type { MatterGroup } from '../src/pi/renderer/assistant-desk';

const profiles = ['a','b'].map(identity=>({identity, id:identity, label:identity, active:identity==='a'}));
const view = (allow: DataClass[]): Parameters<typeof reviewGrant>[0] => ({profiles, mainProfileId:'b',prefs:{modelGrants:{a:['chat','apps'],b:allow}}});
const group = (update = {}) => [{tasks:[{status:'review',...update}]}] as MatterGroup[];

test('review guidance follows the Personal model only and never changes grants',()=>{
  const current = view(['chat']);
  assert.deepEqual(reviewGrant(current,group()),{profile:'b',missing:'应用信息'});
  assert.deepEqual(current.prefs.modelGrants.b,['chat']);
  assert.equal(reviewGrant(view(['apps']),group())?.missing,'对话与附件');
  assert.equal(reviewGrant(view(['apps','chat']),group()),undefined);
  assert.equal(reviewGrant({...current,mainProfileId:'unknown'},group()),undefined);
});

test('review guidance stays out of paused, completed, transferred and withdrawn work',()=>{
  for (const patch of [{status:'done'},{status:'running'},{takeover:true},{matterControl:{phase:'paused'}},
    {matterControl:{phase:'cancelled'}},{projectParticipation:{withdrawn:true}}])
    assert.equal(reviewGrant(view(['chat']),group(patch)),undefined);
});
