import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  defaultAgentProfiles,
  getAgentProfiles,
  resolveAgentProfile,
  saveAgentProfile,
  removeAgentProfile,
  resetAgentProfile,
  validateAgentProfiles,
  agentFields,
} from '../src/pi/agent-profiles';
import { createPiSettings } from '../src/pi/settings';
import type { Profile, Settings } from '../src/pi/shared';

const base: Settings = {
  permission: 'ask',
  defaultMode: 'steer',
  profiles: [],
  webProvider: 'duckduckgo',
  webConfigured: true,
};
const environment: Profile = {
  id: 'environment',
  model: 'fixture-agent-model',
  baseUrl: 'http://127.0.0.1:1/v1',
  locked: false,
  active: true,
  thinkingMode: 'reasoning-effort',
  reasoningEffort: 'medium',
};
const custom = { id: 'report-agent', name: 'Report', prompt: 'Report the evidence.', pinned: true };

test('Agent templates provide distinct original roles, stable search anchors and safe defaults', () => {
  const defaults = defaultAgentProfiles();
  assert.deepEqual(
    defaults.map((a) => a.name),
    ['Explore', 'Worker', 'Verifier'],
  );
  assert.equal(new Set(defaults.map((a) => a.prompt)).size, 3);
  assert.ok(defaults.every((a) => a.builtin && !a.profileId && !a.choice));
  defaults[0].prompt = 'modified copy';
  assert.notEqual(defaultAgentProfiles()[0].prompt, defaults[0].prompt);
  assert.deepEqual(
    agentFields(base).map((field) => field.anchor),
    ['agent-explore', 'agent-worker', 'agent-verifier'],
  );
  assert.throws(() => resolveAgentProfile(base, 'explore'), /模型暂不可用.*模型设置/);
});

test('Agent configuration rejects duplicate names, unauthorized properties and unusable model overrides', () => {
  const settings = { ...base, profiles: [environment] };
  const saved = {
    ...settings,
    agents: saveAgentProfile(settings, { ...custom, profileId: environment.id, choice: 'high' }),
  };
  assert.deepEqual(resolveAgentProfile(saved, custom.id), {
    ...custom,
    profileId: environment.id,
    choice: 'high',
  });
  assert.throws(() => saveAgentProfile(saved, { ...custom, id: 'other', name: ' report ' }), /名称已存在/);
  assert.throws(() => saveAgentProfile(saved, { ...custom, name: 'Ｅｘｐｌｏｒｅ' }), /名称已存在/);
  assert.throws(() => saveAgentProfile(saved, { ...custom, permission: 'allPermissions' }), /不支持/);
  assert.throws(() => saveAgentProfile(saved, { ...custom, builtin: true }), /内置属性/);
  assert.throws(() => saveAgentProfile(saved, { ...custom, profileId: 'missing' }), /模型暂不可用.*模型设置/);
  assert.throws(() => saveAgentProfile(saved, { ...custom, choice: 'high' }), /思考模式无效/);
  assert.throws(
    () => saveAgentProfile(saved, { ...custom, profileId: environment.id, choice: 'other' }),
    /思考模式不可用/,
  );
  const restoring = { ...saved, profiles: [{ ...environment, unlocking: true }] };
  assert.throws(() => resolveAgentProfile(restoring, custom.id), /Agent 的模型正在恢复，请稍后再试/);
  const locked = { ...saved, profiles: [{ ...environment, locked: true }] };
  assert.throws(() => resolveAgentProfile(locked, custom.id), /模型暂不可用.*模型设置/);
  const agent = getAgentProfiles(locked).find((a) => a.id === custom.id)!;
  assert.equal(
    saveAgentProfile(locked, { ...agent, pinned: false }).find((a) => a.id === custom.id)?.pinned,
    false,
  );
  assert.throws(() => saveAgentProfile(locked, { ...agent, prompt: 'edited' }), /模型暂不可用.*模型设置/);
  assert.throws(() => removeAgentProfile(saved, 'explore'), /内置 Agent/);
  const renamed = { ...defaultAgentProfiles()[0], name: 'Discovery', pinned: true, prompt: 'Modified.' };
  const edited = { ...saved, agents: saveAgentProfile(saved, renamed) };
  assert.throws(() => saveAgentProfile(edited, { ...custom, name: 'Explore' }), /名称已存在/);
  assert.deepEqual(resetAgentProfile(edited, 'explore')[0], defaultAgentProfiles()[0]);
  assert.equal(removeAgentProfile(saved, custom.id).length, 3);
  assert.throws(() => validateAgentProfiles([custom]), /列表无效/);
});

test('Agent preferences are atomic, retain user settings and survive restart without credential access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-agents-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let changes = 0;
  const start = () =>
    createPiSettings(
      dir,
      () => {
        changes++;
      },
      {
        env: {},
        safeStorage: {
          isAsyncEncryptionAvailable: async () => false,
          encryptStringAsync: async () => {
            throw Error('unexpected credential read');
          },
          decryptStringAsync: async () => {
            throw Error('unexpected credential read');
          },
        },
      },
    );
  const first = start();
  try {
    assert.deepEqual(getAgentProfiles(first.get()), defaultAgentProfiles());
    await first.act({ type: 'agentProfile', op: 'save', agent: custom });
    await first.act({
      type: 'agentProfile',
      op: 'save',
      agent: { ...defaultAgentProfiles()[2], prompt: 'Custom verification.' },
    });
    await first.act({ type: 'settings', patch: { defaultMode: 'followUp' } });
    assert.equal(changes, 3);
    const file = join(dir, 'pi-settings', 'preferences.json');
    const before = readFileSync(file, 'utf8');
    await assert.rejects(
      first.act({ type: 'agentProfile', op: 'save', agent: { ...custom, id: 'duplicate' } }),
      /名称已存在/,
    );
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    await first.close();
  }
  const second = start();
  try {
    const saved = getAgentProfiles(second.get());
    assert.deepEqual(saved.at(-1), custom);
    assert.equal(saved.find((a) => a.id === 'verifier')?.prompt, 'Custom verification.');
    assert.equal(second.get().defaultMode, 'followUp');
    await second.act({ type: 'agentProfile', op: 'remove', id: custom.id });
    await second.act({ type: 'agentProfile', op: 'reset', id: 'verifier' });
    assert.deepEqual(getAgentProfiles(second.get()), defaultAgentProfiles());
    await assert.rejects(second.act({ type: 'agentProfile', op: 'remove', id: 'explore' }), /内置 Agent/);
  } finally {
    await second.close();
  }
});
