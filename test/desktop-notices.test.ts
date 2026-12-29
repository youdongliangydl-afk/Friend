import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeDecision, currentNotice, urgentNotice } from '../src/pi/desktop-notices';
import type { CompanionAlert } from '../src/pi/companion-contract';

test('conflict notice discloses only proximity and opens only a live matching conflict', () => {
  const event: CompanionAlert = { id: 'a', title: '项目名称', text: '参与者与其他敏感信息', at: 0, priority: 'urgent',
    conflict: { version: 1, slots: [{start: 0, end: 2e6}, {start: 9e5, end: 2e6}], until: 2e6, grants: [] } };
  assert.deepEqual(urgentNotice(event, 0), {title: 'Friend', body: '15 分钟后有两项安排重叠。点按查看冲突时段。'});
  assert.equal(currentNotice(event, [event], 1e6), true);
  assert.equal(currentNotice(event, [], 1e6), false);
  assert.equal(currentNotice(event, [event], 2e6), false);
  for (const patch of [{version: 2}, {remindAt: 1234}, {decision:'manual' as const}])
    assert.equal(currentNotice(event,[{ ...event, conflict: {...event.conflict!, ...patch} }], 0), false);
});

test('first close persists only confirmed choices, subsequent close honors setting, quit requires confirmation', async () => {
  const saves: unknown[] = [], responses: number[] = [];
  let checked = false;
  const host = {
    valid: () => true, running: 1,
    prompt: async () => { assert(responses.length); return { response: responses.shift()!, checkboxChecked: checked }; },
    save: async (patch: unknown) => { saves.push(patch); },
  };
  responses.push(2, 0, 0);
  assert.equal(await closeDecision({}, host), undefined);
  assert.equal(await closeDecision({}, host), undefined);
  assert.equal(saves.length, 0);
  responses.push(0, 1);
  assert.equal(await closeDecision({}, host), 'quit');
  assert.deepEqual(saves.pop(), {keepAlive: false, closeExplained: true});
  responses.push(0);
  checked = true;
  assert.equal(await closeDecision({}, host), 'hide');
  assert.deepEqual(saves.pop(), {keepAlive: true, closeExplained: true});
  assert.equal(await closeDecision({closeExplained:true}, host), 'hide');
  responses.push(1, 0);
  assert.equal(await closeDecision({closeExplained:true, keepAlive:false}, host), 'quit');
  assert.equal(await closeDecision({}, host, true), undefined);
  assert.deepEqual(responses, []);
  assert.deepEqual(saves, []);
});
