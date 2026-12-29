import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Profile, Session, Settings } from '../src/pi/shared';
import { defaultAgentProfiles } from '../src/pi/agent-profiles';
import { agentUsable } from '../src/pi/renderer/session-role-model';

const css = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.css')) return next(url, context);
    return { format: 'module', source: '', shortCircuit: true };
  },
});
const { ModelSettings } = await import('../src/pi/renderer/ModelSettings');
const { ModelPicker } = await import('../src/pi/renderer/ModelPicker');
const { SettingsProfileSelect } = await import('../src/pi/renderer/AdvisorSettings');
const { AssistantSettings } = await import('../src/pi/renderer/AssistantSettings');
const { AgentsSettings } = await import('../src/pi/renderer/AgentsSettings');
const { SessionRolePicker } = await import('../src/pi/renderer/SessionRolePicker');
css.deregister();

const saved: Profile = {
  id: 'saved', model: 'stored-model', active: true, locked: false, status: 'passed',
  baseUrl: 'https://example.invalid', thinkingMode: 'reasoning-effort', reasoningEffort: 'medium',
};
const recovering = { ...saved, unlocking: true, locked: true, status: 'failed' as const };
const unavailable = { ...saved, locked: true };
const session: Session = {
  id: 'work', kind: 'chat', title: 'conversation', workspace: '/example', created: 1, updated: 1,
  model: saved.model, profileId: saved.id, permission: 'ask', pinned: false, archived: false, status: 'idle',
};
function settings(...profiles: Profile[]): Settings {
  return { profiles, permission: 'ask', defaultMode: 'steer', webProvider: '', webConfigured: false };
}
const noAction = () => assert.fail('rendering a saved profile cannot start a model action');
function surfaces(profile: Profile) {
  const config = settings(profile);
  const agent = defaultAgentProfiles()[0];
  return {
    library: render(h(ModelSettings, { settings: config, act: noAction })),
    picker: render(h(ModelPicker, {
      label: '会话模型', profiles: [profile], active: true, disabled: false,
      binding: { profileId: profile.id }, advisor: { id: profile.id, choose: noAction },
      choose: noAction, adjust: noAction, manage: noAction,
    })),
    reviewer: render(h(SettingsProfileSelect, {
      label: '默认顾问模型', hint: '', empty: '无', profiles: [profile],
      value: profile.id, busy: false, change: noAction,
    })),
    assistant: render(h(AssistantSettings, {
      snapshot: { settings: config, tasks: [], assistantId: session.id,
        sessions: [{ ...session, kind: 'assistant', assignmentModel: { profileId: profile.id, model: profile.model } }] },
      act: noAction, manage: noAction,
    })),
    agents: render(h(AgentsSettings, {
      settings: config, act: noAction, sessions: [], onOpenSession: noAction, onStartAgent: noAction,
    })),
    role: render(h(SessionRolePicker, { session: { ...session, agent }, settings: config, act: noAction })),
  };
}

test('saved profiles have no manual startup choice or authorization action across model surfaces', () => {
  for (const profile of [saved, recovering, unavailable]) {
    for (const html of Object.values(surfaces(profile))) {
      assert.doesNotMatch(html, /解锁|pi-remember-model|pia-unlock-role/);
    }
  }
  const { library, picker } = surfaces(saved);
  assert.match(library, /历史连接测试成功/);
  assert.doesNotMatch(picker, /<input[^>]*disabled/);
});

test('a connection in progress does not show errors or offer unavailable roles even with a previous failed probe', () => {
  const views = surfaces(recovering);
  for (const html of Object.values(views)) {
    assert.match(html, /恢复/);
    assert.doesNotMatch(html, /连接不可用|测试失败|role="alert"|（不可用）/);
  }
  assert.match(views.library, /aria-label="测试连接"[^>]*disabled/);
  assert.match(views.picker, /type="range"[^>]*disabled/);
  assert.equal(agentUsable(settings({ ...recovering, locked: false }), defaultAgentProfiles()[0]), false);
});

test('failed automatic restoration points to connection testing and editing without discarding model choices', () => {
  const views = surfaces(unavailable);
  for (const key of ['library', 'picker', 'reviewer', 'assistant', 'agents', 'role'] as const) {
    assert.match(views[key], /测试连接/);
    assert.match(views[key], /编辑/);
  }
  assert.match(views.library, /连接不可用/);
  assert.doesNotMatch(views.library, /历史连接测试成功|aria-label="测试连接"[^>]*disabled/);
  assert.match(views.library, /<button data-model-origin="edit-saved">编辑<\/button>/);
  assert.match(views.picker, /type="range"[^>]*disabled/);
  assert.match(views.picker, /<button[^>]*class="pmp-action"[^>]*>(?:(?!<\/button>)[\s\S])*模型设置\s*(?:<svg[^>]*>.*?<\/svg>)?\s*<\/button>/);
  assert.match(views.assistant, /stored-model/);
});
