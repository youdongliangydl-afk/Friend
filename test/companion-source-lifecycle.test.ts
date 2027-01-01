import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompanionCommand, MaterialPreview } from '../src/pi/companion-contract';
import { modelIdentity } from '../src/pi/companion-policy';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

const url = 'https://example.org/exhibition';
type Kind = 'files' | 'work' | 'browser';

async function setup(t: TestContext, kind: Kind) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-source-')));
  const folder = join(root, 'selected');
  const outside = join(root, 'other');
  mkdirSync(folder);
  mkdirSync(outside);
  writeFileSync(join(folder, 'v1.md'), 'Wednesday');
  writeFileSync(join(folder, 'v2.md'), 'Friday');
  writeFileSync(join(outside, 'separate.md'), 'not-in-scope');
  symlinkSync(join(outside, 'separate.md'), join(folder, 'linked.md'));
  const state = { current: true, picked: folder, page: url, loading: false, reads: 0, locked: false, pageIdentity: Symbol() };
  const profile = { id: 'local', baseUrl: 'https://example.invalid/v1', model: 'fixture', active: true, locked: false };
  const settings: Settings = {
    profiles: [profile], defaultMode: 'followUp', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(join(root, 'profile'), '', {
    get: () => settings,
    model: () => ({ ...profile, modelProfileId: profile.id, apiKey: 'synthetic' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const session = host.create({ kind: 'assistant', profileId: profile.id });
  const owner = session.id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => state.locked, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => state.picked,
    projectCurrent: path => state.current && path === folder,
    browser: {
      target: id => { assert.equal(id, owner); return state.page; },
      companionPageCurrent: () => !state.loading,
      companionPageIdentity: () => state.pageIdentity,
      open: async (id, requested, guard) => {
        guard();
        assert.equal(id, owner);
        state.page = requested;
        state.pageIdentity = Symbol();
      },
      readCompanionPage: async (id, requested, check) => {
        check();
        assert.equal(id, owner);
        assert.equal(requested, url);
        state.reads++;
        return { url, title: 'Museum', text: 'North entrance' };
      },
    },
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  const scope = kind === 'browser' ? url : folder;
  const run = (command: CompanionCommand) => service.command({ owner, command, revision: service.policy.revision(owner) });
  await run({ op: 'model', identity: modelIdentity(host, profile.id), allow: ['chat', 'apps'] });
  const pick = async () => {
    if (kind !== 'browser') await run({ op: 'pickSourceScope', kind });
  };
  const grant = (watch?: boolean, workFiles?: boolean) =>
    run({ op: 'source', kind, enabled: true, scope, watch, workFiles });
  const preview = async () => {
    const { materials } = await run({ op: 'materialPreview', kinds: [kind], busyOnly: false });
    assert.ok(materials);
    return materials;
  };
  const select = async (view: MaterialPreview) => {
    const { selection } = await run({ op: 'materialSelect', token: view.token, ids: view.items.map(i => i.id) });
    assert.ok(selection);
    return selection.token;
  };
  const send = (materialToken: string) => {
    const id = randomUUID();
    service.send(owner, id, 'Compare', () => {}, { materialToken });
    const result = service.transient(session, id);
    assert.ok(result);
    return result;
  };
  const revoke = () => run({ op: 'source', kind, enabled: false, scope: '' });
  await pick();
  await grant(false);
  return { state, run, pick, grant, revoke, preview, select, send, folder, outside };
}

test('本地目录限制在选择器确认范围，替换同名目录不会继承主动关注或旧资料', async t => {
  const { run, pick, grant, preview, select, send, state, folder, outside } = await setup(t, 'files');
  await assert.rejects(run({ op: 'source', kind: 'files', enabled: true, scope: outside }));
  await assert.rejects(grant(false, true));
  await grant(true);
  const result = send(await select(await preview()));
  assert.match(result.text, /Wednesday/);
  assert.match(result.text, /Friday/);
  assert.doesNotMatch(result.text, /not-in-scope|linked/);
  const prior = await select(await preview());
  renameSync(folder, folder + '-old');
  mkdirSync(folder);
  writeFileSync(join(folder, 'later.md'), 'replacement');
  assert.equal(result.current(), false);
  assert.throws(() => send(prior));
  await assert.rejects(preview());
  await assert.rejects(grant(true));
  state.picked = folder;
  await pick();
  const fresh = await grant();
  assert.equal(fresh.prefs.grants.files.watch, undefined);
  assert.deepEqual((await preview()).items.map(i => i.summary), ['replacement']);
});

test('本地已失效目录仍能暂停和撤权，暂停不会让同名新目录自动获得授权', async t => {
  const { grant, revoke, preview, select, send, folder } = await setup(t, 'files');
  await grant(true);
  const selected = await select(await preview());
  rmSync(folder, { recursive: true });
  const stopped = await grant(false);
  assert.equal(stopped.prefs.grants.files.watch, undefined);
  assert.throws(() => send(selected));
  mkdirSync(folder);
  await assert.rejects(grant(true));
  await assert.rejects(preview());
  await revoke();
  await assert.rejects(preview());
});

for (const kind of ['files', 'work'] as const) {
  test(kind + ' 单份文件有变动，预览选取、发送和实际分发前都拒绝旧内容', async t => {
    const { grant, preview, select, send, folder } = await setup(t, kind);
    if (kind === 'work') await grant(undefined, true);
    const file = join(folder, 'v2.md');
    const list = await preview();
    writeFileSync(file, 'changed');
    await assert.rejects(select(list));
    const result = send(await select(await preview()));
    assert.ok(result.current());
    const token = await select(await preview());
    rmSync(file);
    assert.throws(() => send(token));
    assert.equal(result.current(), false);
  });
}

test('Work 文件仅在单独授权后可读，切换权限后重新选择主动关注，项目移除、撤权后禁止派发', async t => {
  const { state, run, grant, revoke, preview, select, send, outside, folder } = await setup(t, 'work');
  writeFileSync(join(folder, 'build.log'), 'not-in-documents');
  assert.deepEqual((await preview()).items, []);
  await grant(true);
  const withFiles = await grant(undefined, true);
  assert.equal(withFiles.prefs.grants.work.watch, undefined);
  assert.equal(withFiles.prefs.grants.work.workFiles, true);
  const result = send(await select(await preview()));
  assert.match(result.text, /Wednesday/);
  assert.match(result.text, /Friday/);
  assert.doesNotMatch(result.text, /not-in-|linked/);
  const old = await select(await preview());
  await grant(undefined, false);
  assert.equal(result.current(), false);
  assert.throws(() => send(old));
  assert.deepEqual((await preview()).items, []);
  await grant(undefined, true);
  await grant(true);
  const pending = await select(await preview());
  state.current = false;
  assert.throws(() => send(pending));
  await assert.rejects(preview());
  await grant(false);
  await assert.rejects(grant(true));
  state.picked = outside;
  await assert.rejects(run({ op: 'pickSourceScope', kind: 'work' }));
  await revoke();
  state.current = true;
  await assert.rejects(preview());
});

test('浏览器页面切换或加载中阻断旧摘录，允许暂停和撤权，未授权页面无读取', async t => {
  const { grant, revoke, state, preview, select, send } = await setup(t, 'browser');
  await grant(true);
  const output = send(await select(await preview()));
  assert.match(output.text, /North entrance/);
  const next = await select(await preview());
  state.loading = true;
  assert.equal(output.current(), false);
  await assert.rejects(preview());
  state.loading = false;
  state.page = url + '/other';
  assert.throws(() => send(next));
  await assert.rejects(preview());
  const stopped = await grant(false);
  assert.equal(stopped.prefs.grants.browser.watch, undefined);
  await assert.rejects(grant(true));
  state.page = url;
  const selection = await select(await preview());
  state.page = '';
  await revoke();
  state.page = url;
  assert.throws(() => send(selection));
  await assert.rejects(preview());
  assert.equal(state.reads, 3);
});

test('明确打开网页只导航，不授权，离开再返回同网址也要重新选择摘录', async t => {
  const { run, grant, revoke, state, preview, select, send } = await setup(t, 'browser');
  const open = (scope: string) => run({ op: 'openSourcePage', scope });
  await revoke();
  await assert.rejects(open('file:///example'));
  await assert.rejects(open(url + '#part'));
  state.locked = true;
  await assert.rejects(open(url));
  state.locked = false;
  const view = await open(url);
  assert.equal(view.prefs.grants.browser.enabled, false);
  await assert.rejects(preview());
  await grant();
  const old = await select(await preview());
  await open(url + '/other');
  await open(url);
  assert.throws(() => send(old));
  assert.match(send(await select(await preview())).text, /North entrance/);
});

test('a failed source check replaces the previous readable result and revocation clears the status', async t => {
  const { run, state, revoke } = await setup(t, 'browser');
  const sample = () => run({op:'sample', kind:'browser'});
  const checked = await sample();
  assert.deepEqual(checked.sourceChecks?.browser, {checked:[0],failed:[]});
  assert.match(checked.sourceStatus?.browser ?? '', /已核对 1 条/);
  state.page = url + '/changed';
  await assert.rejects(sample(), /确切页面/);
  const failed = await run({op:'view'});
  assert.equal(failed.sourceChecks?.browser, undefined);
  assert.match(failed.sourceStatus?.browser ?? '', /确切页面/);
  const revoked = await revoke();
  assert.equal(revoked.sourceStatus?.browser, undefined);
  assert.equal(revoked.sourceChecks?.browser, undefined);
  assert.equal(state.reads, 1);
});

test('saved proactive consent can be reused only while the same grant is valid', async t => {
  const { run } = await setup(t, 'browser');
  const reuse = { op: 'update', patch: { proactive: true }, reuseProactiveGrant: true } as const;
  await assert.rejects(run(reuse), /主动工作授权已变更/);

  const first = await run({ op: 'update', patch: { proactive: true, proactiveConsent: 'granted' } });
  assert.equal(first.prefs.proactive, true);
  const paused = await run({ op: 'update', patch: { proactive: false } });
  assert.equal(paused.prefs.proactiveConsent, 'granted');
  assert.equal((await run(reuse)).prefs.proactive, true);

  await run({ op: 'update', patch: { proactive: false, proactiveConsent: 'declined' } });
  await assert.rejects(run(reuse), /主动工作授权已变更/);
  const current = await run({ op: 'view' });
  assert.equal(current.prefs.proactive, false);
  assert.equal(current.prefs.proactiveConsent, 'declined');
});
