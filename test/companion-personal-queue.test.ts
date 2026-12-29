import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import type { QueueItem } from '../src/pi/shared';
import { fixture } from './evolution-fixture';

test('Personal 只隐藏已登记的内部事件，不按文字误删本人输入，不更改运行队列', t => {
  const {host,owner}=fixture(t);
  const text='[Friend 任务事件] [{"taskId":"test-task","eventKind":"review"}]';
  const event: QueueItem = {id:randomUUID(),text,mode:'followUp',status:'queued',attachments:[]};
  const user={...event,id:randomUUID()};
  host.catalog.admit(owner,event,true);
  host.catalog.admit(owner,user);
  assert.deepEqual(host.catalog.queue(owner.id).map(row=>row.id),[event.id,user.id]);
  const items=host.view(owner.id).queue;
  assert.deepEqual(items.map(row=>row.id),[user.id]);
  assert.equal(items[0].text,text);
  assert.equal(host.catalog.queue(owner.id).length,2);
  owner.file=join(host.root,'not-present.jsonl');
  const broken=host.view(owner.id);
  assert.equal(broken.session.status,'failed');
  assert.deepEqual(broken.queue.map(row=>row.id),[user.id]);
});

test('Personal 队列按事件归属处理，内部提示改名或状态变化也不泄露内容', t => {
  const {host,owner}=fixture(t);
  const internal=randomUUID();
  host.catalog.admit(owner,{id:internal,text:'后台协调内容',mode:'followUp',status:'queued',attachments:[]},true);
  host.catalog.db.prepare("UPDATE commands SET state='uncertain' WHERE id=?").run(internal);
  assert.equal(host.catalog.queue(owner.id)[0].status,'uncertain');
  assert.deepEqual(host.view(owner.id).queue,[]);
});
