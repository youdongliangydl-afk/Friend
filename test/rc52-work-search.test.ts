import assert from 'node:assert/strict';
import test from 'node:test';
import type { Snapshot, Task } from '../src/pi/shared';
import { personalSearchItems } from '../src/pi/renderer/assistant-work-model';

test('a partially authorized matter is shown as read-only without tainting an accessible namesake', () => {
  const task = (id:string): Task => ({
    id, matterId:'m-'+id,sessionId:'s-'+id,delegationId:'d-'+id,topic:'活动筹备',
    title:'受限的任务名'+id,workspace:'/private',goal:'细节',summary:'摘要',created:1,updated:2,
    takeover:false,status:'running',files:[],pending:[],runs:[],
  });
  const snapshot: Snapshot = {
    assistantId:'owner',settings:{} as Snapshot['settings'],sessions:[],tasks:[task('a'),task('b')],
    unavailableMatterIds:['m-a'],
  };
  const hits = personalSearchItems(snapshot,'活动');
  assert.equal(hits.length,2);
  assert.equal(hits.find(h=>h.id==='matter:m-a')?.status,'进行中 · 仅查看');
  assert.equal(hits.find(h=>h.id==='matter:m-b')?.status,'进行中');
  assert.deepEqual(personalSearchItems(snapshot,'仅查看').map(h=>h.id), ['matter:m-a']);
  assert.deepEqual(personalSearchItems(snapshot,'受限的任务名'),[]);
  assert.deepEqual(personalSearchItems({...snapshot,tasks:[]},''),[]);
});
