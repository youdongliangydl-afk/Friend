import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { sources, type DataClass, type SourceKind } from '../src/pi/companion-contract';
import {
  CompanionPolicy, modelIdentity, modelIdentityForConfig, permits, profiles, selectProfile, shouldNotify,
} from '../src/pi/companion-policy';
import { PiHost } from '../src/pi/host';
import type { OpenAIConfig } from '../src/pi/model-config';
import type { Profile, Settings } from '../src/pi/shared';

const owner = 'test-owner';
const destination = {
  modelProfileId: 'environment',
  provider: 'test-provider',
  baseUrl: 'https://models.example.invalid/v1',
  model: 'test-model',
  apiKey: 'example-test-key',
};
const identity = modelIdentityForConfig(destination);

test('onboarding, proactive choice and model access are independent and owner-scoped', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const initial = policy.get(owner);
  assert.equal(initial.welcome, 'new');
  assert.equal(initial.proactive, false);
  assert.ok(!('mode' in initial));
  assert.equal(initial.sensing, false);
  assert.equal(initial.monthlyLimit, undefined);
  assert.ok(sources.every((kind) => !initial.grants[kind].enabled));
  assert.equal(policy.revision(owner), 0);

  policy.update(owner, { welcome: 'complete', name: '  小林  ', recentGoal: '准备评审', focus: ['工作', '工作'] });
  policy.update('another-owner', { welcome: 'skipped', proactiveConsent: 'declined' });
  assert.deepEqual(policy.get(owner).focus, ['工作']);
  assert.equal(policy.get(owner).name, '小林');
  assert.equal(policy.get(owner).recentGoal, '准备评审');
  assert.equal(policy.get('another-owner').welcome, 'skipped');
  assert.equal(policy.get('another-owner').proactiveConsent, 'declined');
  assert.equal(policy.get(owner).proactive, false);
  assert.equal(permits(policy.get(owner), identity, ['chat']), false);
  assert.equal(permits(policy.get(owner), identity, []), false);

  policy.update(owner, { proactive: true });
  assert.equal(policy.get(owner).proactiveConsent, 'granted');
  assert.equal(policy.get(owner).proactive, true);
  assert.equal(policy.get(owner).sensing, false);
  assert.ok(sources.every((kind) => !policy.get(owner).grants[kind].enabled));
  assert.equal(permits(policy.get(owner), identity, ['apps']), false);
  policy.update(owner, { proactiveConsent: 'declined' });
  assert.equal(policy.get(owner).proactive, false);
});

test('preferences and grants survive a SQLite reopen and clear advances the owner revision', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-companion-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'policy.sqlite');
  {
    using db = new DatabaseSync(path);
    const policy = new CompanionPolicy(db, () => 42);
    policy.update(owner, { name: '示例', monthlyLimit: 400_000 });
    policy.source(owner, 'files', true, '/tmp/companion-review', true);
    policy.model(owner, identity, ['apps', 'chat', 'apps']);
    policy.update('another-owner', { name: '同行' });
    assert.equal(policy.revision(owner), 3);
  }
  {
    using db = new DatabaseSync(path);
    const policy = new CompanionPolicy(db);
    const prefs = policy.get(owner);
    assert.equal(prefs.monthlyLimit, 400_000);
    assert.deepEqual(prefs.grants.files, { enabled: true, watch: true, scope: '/tmp/companion-review', updatedAt: 42 });
    assert.deepEqual(prefs.modelGrants[identity], ['chat', 'apps']);
    assert.equal(permits(prefs, identity, ['chat', 'apps']), true);
    assert.equal(permits(prefs, identity, ['chat', 'memory']), false);
    assert.equal(permits(policy.get('another-owner'), identity, ['chat']), false);
    policy.clear(owner);
    assert.equal(policy.revision(owner), 4);
    assert.equal(policy.get(owner).name, '');
    assert.equal(policy.get(owner).grants.files.enabled, false);
    assert.equal(permits(policy.get(owner), identity, ['apps']), false);
    assert.equal(policy.get('another-owner').name, '同行');
  }
});

test('the settings patch is atomic and cannot supply grants, malformed rules or unsafe accelerators', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  policy.update(owner, { name: '保留', monthlyLimit: 400_000, shortcut: 'Option+Space' });
  assert.equal(policy.get(owner).shortcut, 'Alt+Space');
  for (const patch of [
    null,
    ['name'],
    { name: '覆盖', grants: { work: { enabled: true, scope: '/tmp' } } },
    { modelGrants: { [identity]: ['chat'] } },
    JSON.parse('{"__proto__":{"proactive":true}}'),
    Object.create({ proactive: true }),
    { proactive: 'true' },
    { name: '覆盖', quietStart: 1320 },
    { quietStart: 1320, quietEnd: 1320 },
    { quietStart: 1440, quietEnd: 0 },
    { monthlyLimit: Number.POSITIVE_INFINITY },
    { monthlyLimit: -1 },
    { monthlyLimit: 1.2 },
    { monthlyLimit: 2 ** 53 },
    { monthlyLimit: '10' },
    { mode: 'active' },
    { dailyLimit: 100 },
    { suspendedUntil: -1 },
    { shortcut: 'Alt+Option+Space' },
    { shortcut: 'Space' },
    { shortcut: 'Shift+Space' },
    { shortcut: 'Alt+NotAKey' },
    { sceneReminders: { work: 'always' } },
    { apps: [{ bundle: 'com.example.test', name: '测试应用', level: 'everywhere', vision: false }] },
    { apps: [
      { bundle: 'com.example.test', name: '测试应用', level: 'deny', vision: false },
      { bundle: 'com.example.TEST', name: '测试应用', level: 'content', vision: true },
    ] },
  ]) assert.throws(() => policy.update(owner, patch));
  assert.equal(policy.revision(owner), 1);
  assert.equal(policy.get(owner).name, '保留');
  policy.update(owner, { monthlyLimit: undefined, shortcut: 'Option+Shift+Space' });
  assert.equal(policy.get(owner).monthlyLimit, undefined);
  assert.equal(policy.get(owner).shortcut, 'Alt+Shift+Space');
});

test('an expiring sensing pause does not survive as an indefinite pause after unrelated writes', () => {
  using db = new DatabaseSync(':memory:');
  let now = 1000;
  const policy = new CompanionPolicy(db, () => now);
  policy.update(owner, {
    sensing: true, suspendedUntil: 2000,
    apps: [
      { bundle: 'com.example.reader', name: '读者', level: 'window', vision: true },
      { bundle: 'com.example.secret', name: '隐私应用', level: 'deny', vision: true },
    ],
  });
  assert.equal(policy.get(owner).apps[0]?.vision, true);
  assert.equal(policy.get(owner).apps[1]?.vision, false);
  assert.equal(policy.get(owner).suspended, true);
  assert.equal(policy.get(owner).suspendedUntil, 2000);
  policy.update(owner, { name: '修改称呼' });
  now = 2000;
  assert.equal(policy.get(owner).suspended, false);
  assert.equal(policy.get(owner).suspendedUntil, undefined);
  policy.update(owner, { suspended: true });
  now = 3000;
  assert.equal(policy.get(owner).suspended, true);
  policy.update(owner, { suspended: false, suspendedUntil: undefined });
  assert.equal(policy.get(owner).suspended, false);
});

test('source scopes use exact selectors and watching requires a separate opt-in', () => {
  using db = new DatabaseSync(':memory:');
  let now = 10;
  const policy = new CompanionPolicy(db, () => now);
  const valid: Record<SourceKind, [string, string]> = {
    lark: [' oc_review1\nhttps://sample.feishu.cn/docx/Doc12345#block1 ', 'oc_review1\nhttps://sample.feishu.cn/docx/Doc12345#block1'],
    files: ['/tmp/examples/review/', '/tmp/examples/review'],
    browser: ['https://example.invalid/timetable?q=2#day1', 'https://example.invalid/timetable?q=2#day1'],
    calendar: [' 我的日历 ', '我的日历'],
    mail: ['Sample / Inbox', 'Sample / Inbox'],
    work: ['/tmp/examples/project', '/tmp/examples/project'],
  };
  const rejected: Record<SourceKind, string> = {
    lark: 'https://unrelated.invalid/docx/Doc12345',
    files: 'review',
    browser: 'https://example:password@example.invalid/',
    calendar: '',
    mail: 'Inbox',
    work: '/',
  };
  for (const kind of sources) {
    assert.throws(() => policy.source(owner, kind, true, rejected[kind]));
    const [input, expected] = valid[kind];
    policy.source(owner, kind, true, input);
    const prefs = policy.get(owner);
    assert.equal(prefs.grants[kind].scope, expected);
    assert.equal(prefs.grants[kind].enabled, true);
    assert.equal(prefs.grants[kind].watch, undefined);
  }
  assert.throws(() => policy.source(owner, 'unknown' as SourceKind, true, '/tmp'));
  assert.throws(() => policy.source(owner, 'calendar', false, '', true));
  assert.throws(() => policy.source(owner, 'calendar', true, '', true));
  policy.source(owner, 'files', true, valid.files[1], true);
  assert.equal(policy.get(owner).grants.files.watch, true);
  const watchingAt = policy.get(owner).grants.files.updatedAt;
  assert.equal(watchingAt, 11); // Different grants must not share an epoch within one millisecond.
  const revision = policy.revision(owner);
  now = 20;
  policy.source(owner, 'files', true, valid.files[1], true);
  assert.equal(policy.revision(owner), revision);
  assert.equal(policy.get(owner).grants.files.updatedAt, watchingAt);
  policy.source(owner, 'files', true, '/tmp/another-scope');
  assert.equal(policy.get(owner).grants.files.watch, undefined);
  policy.source(owner, 'files', false, '');
  assert.deepEqual(policy.get(owner).grants.files, { enabled: false, scope: '', updatedAt: 21 });
});

test('corrupt persisted authorization fields fail closed while valid sibling grants remain usable', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  db.prepare('INSERT INTO pi_companion_prefs(owner, data, revision) VALUES (?, ?, 1)').run(owner, JSON.stringify({
    proactive: true,
    grants: {
      calendar: { enabled: true, scope: '', updatedAt: 1, watch: true },
      files: { enabled: true, scope: '/tmp/example', updatedAt: 1 },
    },
    modelGrants: { [identity]: ['chat', 'unexpected'] },
  }));
  const prefs = policy.get(owner);
  assert.equal(prefs.proactive, false);
  assert.equal(prefs.grants.calendar.enabled, false);
  assert.equal(prefs.grants.files.enabled, true);
  assert.equal(permits(prefs, identity, ['chat']), false);
  assert.throws(() => policy.model(owner, identity, ['unexpected' as DataClass]));
  assert.throws(() => policy.model(owner, identity, new Array<DataClass>(1)));
  assert.throws(() => policy.model(owner, '__proto__', ['chat']));
  policy.model(owner, identity, ['chat']);
  policy.model(owner, identity, []);
  assert.equal(Object.hasOwn(policy.get(owner).modelGrants, identity), false);
});

test('a stale grant write cannot replace concurrently saved settings', () => {
  using db = new DatabaseSync(':memory:');
  const other = new CompanionPolicy(db);
  other.update(owner, { name: '保留称呼' });
  const policy = new CompanionPolicy(db, () => {
    other.update(owner, { role: '同时保存的角色' });
    return 10;
  });
  assert.throws(() => policy.source(owner, 'calendar', true, '测试日历'), /已有更新|已经更新/);
  assert.equal(policy.get(owner).role, '同时保存的角色');
  assert.equal(policy.get(owner).grants.calendar.enabled, false);
});

test('model identity follows the native route and profile while excluding API credentials and headers', () => {
  for (const changed of [
    { modelProfileId: 'second' },
    { provider: 'different-supplier' },
    { baseUrl: 'https://models.example.invalid/another-route' },
    { model: 'new-model' },
    { api: 'openai-responses' as const },
    { modelProxy: 'https://proxy.example.invalid:8443' },
  ]) assert.notEqual(modelIdentityForConfig({ ...destination, ...changed }), identity);
  const changedCred: OpenAIConfig = {
    ...destination,
    apiKey: 'rotated-test-key',
    baseUrl: 'https://MODELS.example.invalid:443/v1/chat/completions/',
    headers: { 'authorization': 'ignored-test-secret' },
  };
  assert.equal(modelIdentityForConfig(changedCred), identity);
  assert.equal(modelIdentityForConfig({ ...destination, baseUrl: 'https://user:password@models.example.invalid' }), '');
  const local = { ...destination, baseUrl: 'http://localhost:1234/v1' };
  assert.equal(modelIdentityForConfig({ ...local, modelProxy: 'https://proxy.example.invalid:8443' }),
    modelIdentityForConfig(local));
});

test('profile projection uses actual ready configurations and explicit missing profiles never use the default', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-companion-profiles-'));
  const {
    modelProfileId: id, apiKey, ...profileMetadata
  } = destination;
  const primary: Profile = { ...profileMetadata, id, active: true, locked: false };
  const locked: Profile = { ...primary, id: 'locked', active: false, locked: true };
  const secondary: Profile = { ...primary, id: 'secondary', active: false };
  const settings: Settings = {
    profiles: [primary, locked, secondary], defaultMode: 'steer',
    permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  let redirected = false;
  const host = new PiHost(dir, '', {
    get: () => settings,
    web: () => ({ provider: 'duckduckgo' }),
    model: (id) => {
      const entry = settings.profiles.find((model) => model.id === id);
      if (!entry || entry.locked) throw Error('not available');
      return {
        ...destination, modelProfileId: entry.id, apiKey, headers: { 'x-test': 'private-test-header' },
        baseUrl: redirected ? 'https://unexpected.example.invalid/v1' : entry.baseUrl,
      };
    },
  }, () => {});
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const options = profiles(host);
  assert.deepEqual(options.map((option) => option.id), ['environment', 'secondary']);
  assert.deepEqual(selectProfile(host), options[0]);
  assert.equal(modelIdentity(host), identity);
  assert.notEqual(modelIdentity(host, secondary.id), identity);
  assert.equal(modelIdentity(host, locked.id), '');
  assert.equal(modelIdentity(host, 'deleted'), '');
  assert.doesNotMatch(JSON.stringify(options), /example-test-key|private-test-header|https:\/\//);
  redirected = true;
  assert.deepEqual(profiles(host), []);
  assert.equal(modelIdentity(host), '');
});

test('notification level, scene and local quiet hours compose across midnight', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const at = (hours: number, minutes = 0) => new Date(2026, 6, 1, hours, minutes).getTime();
  assert.equal(shouldNotify(policy.get(owner), 'urgent', at(12)), false);
  policy.update(owner, {
    proactive: true, quietStart: 22 * 60, quietEnd: 8 * 60,
    sceneReminders: { work: 'urgent', life: 'none' },
  });
  const prefs = policy.get(owner);
  assert.equal(shouldNotify(prefs, 'normal', at(12)), false);
  assert.equal(shouldNotify(prefs, 'important', at(12)), true);
  assert.equal(shouldNotify(prefs, 'important', at(12), 'work'), false);
  assert.equal(shouldNotify(prefs, 'urgent', at(12), 'work'), true);
  assert.equal(shouldNotify(prefs, 'urgent', at(12), 'life'), false);
  assert.equal(shouldNotify(prefs, 'urgent', at(21, 59)), true);
  assert.equal(shouldNotify(prefs, 'urgent', at(22)), false);
  assert.equal(shouldNotify(prefs, 'urgent', at(0)), false);
  assert.equal(shouldNotify(prefs, 'urgent', at(7, 59)), false);
  assert.equal(shouldNotify(prefs, 'urgent', at(8)), true);
  policy.update(owner, { important: false, quietStart: 12 * 60, quietEnd: 14 * 60 });
  const daytime = policy.get(owner);
  assert.equal(shouldNotify(daytime, 'important', at(10)), false);
  assert.equal(shouldNotify(daytime, 'urgent', at(12)), false);
  assert.equal(shouldNotify(daytime, 'urgent', at(14)), true);
  policy.update(owner, { quietStart: undefined, quietEnd: undefined });
  assert.equal(shouldNotify(policy.get(owner), 'urgent', at(12)), true);
});

test('legacy intensity and daily cap restore conservatively without discarding grants or raising authority', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const seed = (id: string, saved: object) => db.prepare(
    'INSERT INTO pi_companion_prefs(owner, data, revision) VALUES (?, ?, 8)',
  ).run(id, JSON.stringify({ ...policy.get(id), name: '保留', proactive: true, proactiveConsent: 'granted',
    grants: {files: {enabled: true, watch: true, scope: '/tmp/synthetic', updatedAt: 1}},
    modelGrants: {[identity]: ['apps']}, ...saved }));
  seed(owner, {mode: 'active', dailyLimit: 125_001});
  const migrated = policy.get(owner);
  assert.equal(migrated.monthlyLimit, 125_001);
  assert.ok(!('dailyLimit' in migrated) && !('mode' in migrated));
  assert.equal(migrated.proactive, true);
  assert.equal(migrated.grants.files.watch, true);
  assert.ok(permits(migrated, identity, ['apps']));
  assert.equal(policy.revision(owner), 8);
  policy.update(owner, {quietStart: 780, quietEnd: 830});
  assert.equal(policy.get(owner).monthlyLimit, 125_001);
  const row = db.prepare('SELECT data FROM pi_companion_prefs WHERE owner=?').get(owner);
  assert.doesNotMatch(String(row?.data), /"mode"|"dailyLimit"/);
  seed('unlimited', {mode: 'light'});
  assert.equal(policy.get('unlimited').monthlyLimit, undefined);
  assert.equal(policy.get('unlimited').name, '保留');
  seed('zero', {mode: 'balanced', dailyLimit: 999, monthlyLimit: 0});
  assert.equal(policy.get('zero').monthlyLimit, 0);
  seed('no-consent', {mode: 'active', dailyLimit: 1, proactiveConsent: undefined});
  assert.equal(policy.get('no-consent').proactive, false);
});

test('newly connected model gets one scoped default without reviving explicit revocations', () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const grants = policy.get(owner).grants;
  policy.applyEnrollment(owner,[identity]);
  assert.deepEqual(policy.get(owner).modelGrants,{});
  policy.enrollNew([identity]);
  policy.applyEnrollment(owner,[identity]);
  assert.deepEqual(policy.get(owner).modelGrants[identity].slice().sort(), ['apps','chat','context','memory','vision']);
  assert.deepEqual(policy.get(owner).grants,grants);
  policy.model(owner,identity,[]);
  const restored = new CompanionPolicy(db);
  restored.enrollNew([identity]);restored.applyEnrollment(owner,[identity]);
  assert.deepEqual(restored.get(owner).modelGrants,{});
});
