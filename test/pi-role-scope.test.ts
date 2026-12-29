import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resetAgentProfile, resolveAgentProfile, saveAgentProfile, validateAgentProfiles } from '../src/pi/agent-profiles';
import { delegationProfile, delegationProfiles } from '../src/pi/delegation-profile';
import { mentionOptions } from '../src/pi/renderer/mention-options';
import type { Settings } from '../src/pi/shared';

const settings: Settings = {
  permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  profiles: [{ id: 'environment', model: 'fixture', baseUrl: '', active: true, locked: false }],
};
const role = { id: 'check', name: '检查', prompt: '核对数字', pinned: true };
const scoped = { ...role, workspace: '/first/project' };
const saved = { ...settings, agents: validateAgentProfiles(saveAgentProfile(settings, scoped)) };
const mentions = (settings: Settings, workspace: string) =>
  mentionOptions({ query: role.name, paths: [], skills: [], delegate: true, settings, workspace })
    .some(item => item.kind === 'agent' && item.value === role.id);

test('Roles match the exact project at discovery, mention, binding and delegation', () => {
  const args = { agentId: role.id, workspace: scoped.workspace };
  assert.deepEqual(resolveAgentProfile(saved, role.id, scoped.workspace), role);
  assert.deepEqual(delegationProfile(saved, args, undefined, scoped.workspace), role);
  assert.equal(mentions(saved, scoped.workspace), true);
  assert.equal(delegationProfiles(saved, scoped.workspace).some(a => a.id === role.id), true);
  for (const workspace of [undefined, '/second/project', '/first/project/sub']) {
    assert.equal(delegationProfiles(saved, workspace).some(a => a.id === role.id), false);
    assert.throws(() => delegationProfile(saved, args, undefined, workspace), /不适用/);
    assert.throws(() => resolveAgentProfile(saved, role.id, workspace), /不适用/);
    if (workspace) assert.equal(mentions(saved, workspace), false);
  }
  assert.equal(resolveAgentProfile(saved, 'explore').id, 'explore');
});

test('Disabling keeps the role and prior snapshots while blocking new invitations', () => {
  const snapshot = resolveAgentProfile(saved, role.id, scoped.workspace);
  const disabled = { ...saved, agents: saveAgentProfile(saved, { ...scoped, disabled: true }) };
  assert.deepEqual(disabled.agents.at(-1), { ...scoped, disabled: true });
  assert.equal(mentions(disabled, scoped.workspace), false);
  assert.throws(() => resolveAgentProfile(disabled, role.id, scoped.workspace), /停用/);
  assert.deepEqual(snapshot, role);
  assert.deepEqual(resolveAgentProfile({ ...disabled, agents: saveAgentProfile(disabled, role) }, role.id), role);
  for (const workspace of ['', '/', 'project', '/one/../two', '/one//two', true]) {
    assert.throws(() => saveAgentProfile(saved, { ...role, workspace }), /适用项目/);
  }
  assert.throws(() => saveAgentProfile(saved, { ...role, disabled: 'false' }), /启用状态/);
});

test('Resetting a built-in role keeps the project and disabled state', () => {
  const original = saved.agents[0];
  const adjusted = { ...original, prompt: '自定义', workspace: scoped.workspace, disabled: true };
  const agents = saveAgentProfile(saved, adjusted);
  assert.deepEqual(resetAgentProfile({ ...saved, agents }, original.id)[0],
    { ...original, workspace: scoped.workspace, disabled: true });
});
