import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

// Controlled model turns. The only real Mac call is a filtered application listing.
const observed = [];
let allowChild = false;
const server = await fixture((body) => {
  const names = toolNames(body);
  const step = body.messages.at(-1);
  const child = lastUser(body) === 'only-list-apps';
  const receipt = step.role === 'tool' ? step.tool_call_id : '';
  if (child) {
    allowChild = names.includes('mac_apps');
    if (!allowChild) return 'child denied';
    if (!receipt) return tool('mac_apps', { query: 'com.apple.calculator' }, 'child_list');
    assert.ok(textOf(step).includes('com.apple.calculator'), textOf(step).slice(0, 100));
    observed.push('child');
    return 'child complete';
  }
  if (!receipt) {
    assert.ok(names.includes('ptc_checkpoint'), 'Missing PTC');
    assert.ok(names.includes('mac_apps'), 'Missing shared desktop');
    assert.ok(!names.includes('mail_draft'));
    return tool('ptc_checkpoint', { paths: ['probe.json'], fields: ['units'] }, 'checkpoint');
  }
  if (receipt === 'checkpoint') {
    const summary = JSON.parse(textOf(step));
    assert.equal(summary.items[0].value.units, 132);
    observed.push('checkpoint');
    return tool('mac_apps', { query: 'com.apple.calculator' }, 'parent_list');
  }
  if (receipt === 'parent_list') {
    assert.ok(textOf(step).includes('com.apple.calculator'));
    observed.push('parent');
    return tool('spawn_agent', { title: '查询应用', prompt: 'only-list-apps' }, 'spawn');
  }
  if (receipt === 'spawn')
    return tool('wait_agent', { id: JSON.parse(textOf(step)).id, timeoutMs: 30000 }, 'wait');
  if (receipt === 'wait') return 'all complete';
  throw Error('unknown action ' + receipt);
});
const client = await isolatedApp(server, process.argv[2], { hidden: true });
try {
  const { page, app } = await client.launch();
  assert.ok(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isFocused() && !w.isVisible()),
    ),
  );
  const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  const ownerId = await eventually(async () => (await snapshot()).assistantId, 'owner');
  const set = (action, patch) => page.evaluate((a) => window.friendPi.doroMac(a), { action, ownerId, patch });
  assert.equal((await set('read')).sharedDesktop, false);
  await set('save', { control: 'interact' });
  assert.equal((await set('shareDesktop')).sharedDesktop, true);
  const existing = new Set((await snapshot()).sessions.map((s) => s.id));
  await act({ type: 'new', title: '后台操作核验' });
  const parent = await eventually(
    async () => (await snapshot()).sessions.find((s) => !existing.has(s.id) && s.kind === 'chat'),
    'new chat',
  );
  const id = parent.id;
  await act({ type: 'update', id, patch: { permission: 'allPermissions' } });
  writeFileSync(join(parent.workspace, 'probe.json'), '{"units":132}');
  await act({ type: 'send', id, text: 'verify-shared-mac', mode: 'followUp' });
  await eventually(
    async () => {
      const v = await page.evaluate((id) => window.friendPi.view(id), id);
      if (v.session.status === 'failed') throw Error(v.session.error);
      return v.messages.some((m) => m.role === 'assistant' && m.text === 'all complete');
    },
    'incomplete',
    45000,
  );
  assert.ok(allowChild);
  assert.deepEqual(observed, ['checkpoint', 'parent', 'child']);
  assert.equal((await set('unshareDesktop')).sharedDesktop, false);
  assert.equal((await set('halt')).paused, true);
  console.log('PASS', observed);
} finally {
  console.log('stages', observed);
  await client.close();
  await server.close();
}
