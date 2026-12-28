import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PiHost } from '../src/pi/host';
import type { Profile, Settings } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { needsFirstConnection } = await import('../src/pi/renderer/FirstConnection');
const { ModelPicker } = await import('../src/pi/renderer/ModelPicker').finally(() => styles.deregister());

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-first-binding-')));
  const settings: Settings = {
    profiles: [], defaultMode: 'steer', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  const primary: Profile = {
    id: 'main', model: 'new-profile', active: true, locked: false, baseUrl: 'http://127.0.0.1:1/v1',
    api: 'openai-completions', thinkingMode: 'reasoning-effort', reasoningEffort: 'low',
    reasoningEffortLevels: ['low', 'high', 'max'],
  };
  const second: Profile = {
    ...primary, id: 'secondary', active: false, baseUrl: 'http://127.0.0.1:2/v1',
  };
  const make = () => new PiHost(join(root, 'data'), '', {
    get: () => settings,
    model: (id) => ({ ...settings.profiles.find(p => p.id === id)!, apiKey: 'fixture' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let host = make();
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const projects = ['left', 'right'].map(name => join(root, name));
  for (const path of projects) mkdirSync(path);
  // Startup can create both the ordinary session and the Personal owner before any connection exists.
  const work = host.create({ workspace: projects[0] });
  const other = host.create({ workspace: projects[1] });
  const owner = host.create({ kind: 'assistant' });
  host.update(work.id, { draft: 'keep this draft' });
  settings.profiles.push(primary, second);
  return {
    get host() { return host; },
    primary, second, work, owner, other, projects,
    async restart() { await host.close(); host = make(); },
  };
}

test('only a workspace with no configured profiles opens the initial connection form', () => {
  assert.equal(needsFirstConnection({ profiles: [] }), true);
  const saved: Profile = {
    id: 'saved', model: 'existing', baseUrl: 'https://example.com/v1', active: true, locked: true,
  };
  for (const profile of [
    saved,
    { ...saved, unlocking: true },
    { ...saved, locked: false },
    { ...saved, active: false },
    { ...saved, id: 'environment', locked: false },
  ]) {
    assert.equal(needsFirstConnection({ profiles: [profile] }), false);
  }
});

test('before the first send the displayed default is adjustable in Work and Personal without selecting it twice', () => {
  const primary: Profile = {
    id: 'primary', model: 'first', baseUrl: 'http://127.0.0.1:1/v1', locked: false, active: true,
    thinkingMode: 'reasoning-effort', reasoningEffort: 'low', reasoningEffortLevels: ['low', 'high'],
  };
  const unexpected = () => assert.fail('displaying the default must not bind or submit it');
  for (const label of ['会话模型', '助理模型'] as const) {
    const render = (profile: Profile, model = '', disabled = false) =>
      renderToStaticMarkup(createElement(ModelPicker, {
        label, active: true, profiles: [profile], binding: { model }, disabled,
        adjust: unexpected, choose: unexpected, manage: unexpected,
      }));
    const open = render(primary);
    assert.match(open, /type="range"/);
    assert.doesNotMatch(open, /<input[^>]*disabled/);
    assert.doesNotMatch(render(primary, primary.model), /<input[^>]*disabled/);
    assert.match(render({ ...primary, locked: true }), /<input[^>]*disabled/);
    assert.match(render(primary, '', true), /<input[^>]*disabled/);
    assert.doesNotMatch(render(primary, 'stale'), /type="range"/);
    const flags = render({ ...primary, thinkingMode: 'enable-thinking', reasoningEffort: undefined,
      reasoningEffortLevels: undefined });
    assert.match(flags, /class="pmp-flags"/);
    assert.doesNotMatch(flags, /<button[^>]*disabled/);
  }
});

test('first adjustment binds only the intended session and keeps its draft, advisor, workspace and peers', async t => {
  const f = fixture(t);
  const { work, other, owner, primary, second, projects } = f;
  assert.equal(work.profileId, undefined);
  const untouched = structuredClone(other);
  const originalOwner = structuredClone(owner);
  await f.host.setAdvisor(work.id, second.id, 'high');
  assert.equal(work.profileId, undefined);
  assert.equal(work.advisorThinkingChoice, 'high');
  await f.host.setThinking(work.id, primary.id, 'max');
  assert.equal(work.profileId, primary.id);
  assert.equal(work.model, primary.model);
  assert.equal(work.thinkingChoice, 'max');
  assert.equal(work.advisorProfileId, second.id);
  assert.equal(work.advisorThinkingChoice, 'high');
  assert.equal(work.draft, 'keep this draft');
  assert.equal(work.workspace, projects[0]);
  assert.deepEqual(other, untouched);
  assert.deepEqual(owner, originalOwner);
  await f.host.setThinking(owner.id, primary.id, 'high');
  assert.equal(owner.thinkingChoice, 'high');
  assert.equal(owner.workspace, originalOwner.workspace);
  assert.equal(work.thinkingChoice, 'max');
  assert.equal(primary.reasoningEffort, 'low');
  assert.equal(second.active, false);
  await f.restart();
  assert.equal(f.host.view(work.id).session.thinkingChoice, 'max');
  assert.equal(f.host.view(work.id).session.advisorThinkingChoice, 'high');
  assert.equal(f.host.view(other.id).session.profileId, undefined);
  assert.equal(f.host.view(owner.id).session.thinkingChoice, 'high');
});

test('a stale first adjustment cannot adopt a different same-name service or a different model', async t => {
  const { host, work, primary, second, owner } = fixture(t);
  await assert.rejects(host.setThinking(work.id, second.id, 'max'), /已变化/);
  await assert.rejects(host.setThinking(work.id, '', 'max'), /已变化/);
  await assert.rejects(host.setThinking(work.id, primary.id, 'unsupported'));
  primary.active = false;
  second.active = true;
  await assert.rejects(host.setThinking(work.id, primary.id, 'max'), /已变化/);
  const beforeUnavailable = structuredClone(work);
  second.locked = true;
  await assert.rejects(host.setThinking(work.id, second.id, 'max'));
  assert.deepEqual(work, beforeUnavailable);
  second.locked = false;
  second.unlocking = true;
  await assert.rejects(host.setThinking(work.id, second.id, 'max'));
  assert.deepEqual(work, beforeUnavailable);
  second.unlocking = false;
  work.model = 'old-model';
  await assert.rejects(host.setThinking(work.id, second.id, 'max'), /已变化/);
  assert.equal(work.profileId, undefined);
  assert.equal(work.thinkingChoice, undefined);
  await host.setThinking(owner.id, second.id, 'high');
  primary.active = true;
  second.active = false;
  await assert.rejects(host.setThinking(owner.id, primary.id, 'low'), /已变化/);
  await host.setThinking(owner.id, second.id, '');
  assert.equal(owner.profileId, second.id);
  assert.equal(owner.thinkingChoice, undefined);
});
