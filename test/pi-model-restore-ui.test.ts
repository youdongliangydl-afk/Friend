import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Children, createElement as h, isValidElement, type ReactNode } from 'react';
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

// Exercise the real disclosures in both entry points, including the unbound
// profiles that AccountServices passes to the model library.
function details(profile: Profile, fromAccountServices = true) {
  const props = fromAccountServices
    ? { settings: { ...settings(profile), modelAccounts: { services: [], defaults: {} } },
      serviceQuery: '', accountMatches: false, act: noAction }
    : { settings: settings(profile), act: noAction };
  const collapsed = render(h(ModelSettings, props));
  assert.match(collapsed, /aria-label="模型详情 stored-model" aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /解锁|pi-remember-model|pia-unlock-role|aria-label="测试连接"|data-model-origin="edit-saved"/);
  if (profile.unlocking) {
    assert.match(collapsed, /role="status">正在恢复连接/);
    assert.doesNotMatch(collapsed, /连接不可用|测试失败|role="alert"|（不可用）/);
  } else if (profile.locked) {
    assert.match(collapsed, /连接不可用/);
    assert.doesNotMatch(collapsed, /历史连接测试成功/);
  }
  function Expanded() {
    const tree = ModelSettings(props);
    function visit(node: ReactNode) {
      if (!isValidElement<{ children?: ReactNode; 'aria-label'?: string; 'aria-expanded'?: boolean;
        className?: string; disabled?: boolean; hidden?: boolean; onClick?: () => void }>(node)) return;
      if (node.props.hidden) return;
      if (node.type === 'button' && (node.props.className === 'model-disclosure' ||
        node.props['aria-label'] === '模型详情 stored-model')) {
        assert.ok(!node.props.disabled && node.props.onClick);
        if (!node.props['aria-expanded']) node.props.onClick();
      } else Children.forEach(node.props.children, visit);
    }
    visit(tree);
    return tree;
  }
  const html = render(h(Expanded));
  assert.doesNotMatch(html, /class="model-management" hidden/);
  assert.match(html, /aria-label="模型详情 stored-model" aria-expanded="true"/);
  assert.match(html, /<dt>模型 ID<\/dt><dd>stored-model<\/dd>/);
  assert.doesNotMatch(html, /解锁|pi-remember-model|pia-unlock-role/);
  return html;
}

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
  assert.match(library, /data-available="true">上次连接成功/);
  assert.match(details(saved), /<dt>连接测试<\/dt><dd>历史连接测试成功<\/dd>/);
  assert.match(picker, /type="range"/);
  assert.doesNotMatch(picker, /<input[^>]*disabled/);
});

test('a connection in progress does not show errors or offer unavailable roles even with a previous failed probe', () => {
  const views = surfaces(recovering);
  for (const html of Object.values(views)) {
    assert.match(html, /恢复/);
    assert.doesNotMatch(html, /连接不可用|测试失败|role="alert"|（不可用）/);
  }
  const expanded = details(recovering);
  assert.match(expanded, /role="status">正在恢复连接/);
  assert.doesNotMatch(expanded, /连接不可用|role="alert"|is-failed/);
  assert.match(expanded, /aria-label="测试连接"[^>]*disabled/);
  assert.match(expanded, /data-model-origin="edit-saved"[^>]*disabled/);
  assert.match(views.picker, /type="range"[^>]*disabled/);
  assert.equal(agentUsable(settings({ ...recovering, locked: false }), defaultAgentProfiles()[0]), false);
});

test('failed automatic restoration retains its model, reports the failed connection and keeps it disabled', () => {
  const views = surfaces(unavailable);
  assert.match(views.library, /title="查看模型详情 · example\.invalid"/);
  assert.match(views.library, /data-available="false">连接不可用/);
  assert.match(views.library, /aria-expanded="false">检查连接<\/button>/);
  assert.match(views.library, /class="model-disclosure" aria-expanded="false"[^>]*>.*管理模型与代理<\/button>/);
  for (const fromAccountServices of [false, true]) {
    const expanded = details(unavailable, fromAccountServices);
    assert.match(expanded, /class="pi-settings-tag is-unavailable">连接不可用/);
    assert.doesNotMatch(expanded, /data-available="true"|上次连接成功/);
    assert.match(expanded, /<button aria-label="测试连接" aria-busy="false">测试连接<\/button>/);
    assert.match(expanded, /<button data-model-origin="edit-saved">编辑<\/button>/);
  }
  assert.match(views.picker, /type="range"[^>]*disabled/);
  assert.match(views.picker, /role="status">连接不可用，请检查模型设置。/);
  assert.match(views.picker, /aria-label="选择模型 · stored-model/);
  assert.match(views.reviewer, /<option value="saved" disabled="" selected="">stored-model（连接不可用）/);
  assert.match(views.assistant, /<button type="button">管理模型 /);
  assert.match(views.assistant, /aria-label="助理模型" aria-description="stored-model/);
  assert.match(views.assistant, /aria-label="任务模型" aria-description="stored-model/);
  assert.match(views.assistant, /<option value="custom" disabled="" selected="">自定义/);
  assert.match(views.assistant, /role="status">请在模型设置中测试连接或编辑配置/);
  assert.match(views.agents, /role="status">请在模型设置中测试连接或编辑配置/);
  assert.match(views.agents, /aria-label="和 [^"]+ 对话" disabled=""/);
  assert.match(views.role, /value="" disabled="" data-role="general"[^>]*>恢复通用助理/);
  assert.match(views.role, /<option value="explore" disabled="" data-role="explore" selected="">[^<]+（不可用）/);
});
