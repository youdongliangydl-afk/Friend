import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { AccountInfo } from '../src/pi/account-contract';
import type { CompanionCommand } from '../src/pi/companion-contract';
import { CompanionMaterials as MaterialStore } from '../src/pi/companion-materials';
import { modelIdentity } from '../src/pi/companion-policy';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PersonalQuota } from '../src/pi/personal-quota';
import type { UsageEvent } from '../src/pi/provider-usage';
import { materialRecipient, type RecipientSettings } from '../src/pi/renderer/personal-recipient';
import { PiSchedule } from '../src/pi/schedule';
import type { Session, Settings } from '../src/pi/shared';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const [{ CompanionMaterials }, { PersonalAccessRequest, PersonalFeeRequest, personalFeeNotice }] = await Promise.all([
  import('../src/pi/renderer/CompanionMaterials'), import('../src/pi/renderer/PersonalConsent'),
]).finally(() => styles.deregister());

async function local(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-personal-consent-')));
  const folder = join(root, 'demo');
  mkdirSync(folder);
  writeFileSync(join(folder, 'chosen.md'), 'B 厅有 40 个座位');
  writeFileSync(join(folder, 'excluded.md'), '另一份未选资料');
  const profile = { id: 'p', baseUrl: 'https://example.invalid/v1', model: 'fixture', active: true, locked: false };
  const settings: Settings = {
    profiles: [profile], defaultMode: 'followUp', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
  };
  const connection = { apiKey: 'inert-demo' };
  const host = new PiHost(join(root, 'profile'), '', {
    get: () => settings, model: () => ({ ...profile, ...connection, modelProfileId: profile.id }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const session = host.create({ kind: 'assistant', profileId: profile.id });
  const owner = session.id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => false, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => folder,
  });
  host.companionAllows = service.allows;
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  const run = (command: CompanionCommand) => service.command({ owner, command, revision: service.policy.revision(owner) });
  const identity = modelIdentity(host, profile.id);
  await run({ op: 'model', identity, allow: ['chat'] });
  const connect = async () => {
    await run({ op: 'pickSourceScope', kind: 'files' });
    await run({ op: 'source', kind: 'files', scope: folder, enabled: true, watch: false });
  };
  const preview = async () => {
    const { materials } = await run({ op: 'materialPreview', kinds: ['files'], busyOnly: false });
    assert.ok(materials);
    const item = materials.items.find(row => row.title === 'chosen.md');
    assert.ok(item);
    return { op: 'materialSelect' as const, token: materials.token, ids: [item.id], onceFor: identity };
  };
  const select = async () => {
    const { selection } = await run(await preview());
    assert.ok(selection);
    return selection;
  };
  return { owner, service, host, session, run, profile, connection, settings, connect, preview, select, identity, folder };
}

test('P05 only the previewed text reaches the designated request, never a general apps grant', async t => {
  const { run, owner, service, session, host, identity, preview, connect } = await local(t);
  await assert.rejects(preview());
  await connect();
  const before = service.prefs();
  const command = await preview();
  await assert.rejects(run({ ...command, onceFor: undefined }));
  await assert.rejects(run({ ...command, onceFor: 'another-service' }));
  await assert.rejects(run({ ...command, ids: [randomUUID()] }));
  const { selection } = await run(command);
  assert.ok(selection);
  const request = randomUUID();
  const send = () => service.send(owner, request, '只核对座位数', () => {}, { materialToken: selection.token });
  send();
  assert.equal(service.transient(session, randomUUID()), undefined);
  const context = service.transient(session, request);
  assert.ok(context);
  assert.ok(context.current());
  assert.match(context.text, /chosen.md.*B 厅有 40 个座位/);
  assert.doesNotMatch(context.text, /excluded|另一份未选资料/);
  assert.equal(service.transient(session, request), undefined);
  assert.throws(send);
  assert.equal(host.companionModelAllowed(session, session.profileId, ['apps']), false);
  assert.throws(() => service.send(owner, randomUUID(), '再取一条', assert.fail,
    { chip: { categories: ['apps'], text: 'other', current: () => true } }), /未获准/);
  const result = await run({ op: 'view' });
  assert.deepEqual(result.prefs, before);
  assert.deepEqual(result.prefs.modelGrants[identity], ['chat']);
  assert.equal(result.prefs.grants.files.watch, undefined); // Disabled grants omit this optional marker.
  assert.doesNotMatch(JSON.stringify(result), /B 厅有 40 个座位|另一份未选资料/);
  await run({ op: 'source', kind: 'files', scope: '', enabled: false });
  assert.equal(context.current(), false);
});

test('P05 clearing, source edits and an account replacement at the same address invalidate consent', async t => {
  const { connect, select, run, owner, service, connection, folder } = await local(t);
  await connect();
  const send = (materialToken: string) => service.send(owner, randomUUID(), '核对', assert.fail, { materialToken });
  const declined = await select();
  await run({ op: 'materialClear', token: declined.token });
  assert.throws(() => send(declined.token), /已失效/);
  const old = await select();
  writeFileSync(join(folder, 'chosen.md'), '数量已修改');
  assert.throws(() => send(old.token), /已失效/);
  const changed = await select();
  connection.apiKey = 'other-demo';
  assert.throws(() => send(changed.token), /已失效/);
});

test('P05 a separate explicit chat turn can accompany the one excerpt without persisting either right', async t => {
  const { connect, run, owner, identity, profile, service, host, session, preview } = await local(t);
  await connect();
  const view = await run({ op: 'model', identity, allow: [] });
  const req = randomUUID();
  const turn = service.selectChatOnce(owner, profile.id, {
    identity, revision: view.revision, requestId: req, attachments: [],
  });
  await host.update(owner, { profileId: profile.id }, turn);
  const cmd = await preview();
  await assert.rejects(run(cmd));
  await assert.rejects(run({ ...cmd, chatRequest: randomUUID() }));
  const { selection } = await run({ ...cmd, chatRequest: req });
  assert.ok(selection);
  service.send(owner, req, '核对', () => turn.claim(session, {
    type: 'send', id: owner, requestId: req, text: '核对', personalChat: true,
  }, false), { materialToken: selection.token });
  assert.match(service.transient(session, req)?.text ?? '', /chosen.md/);
  assert.deepEqual(service.prefs().modelGrants, {});
  assert.throws(() => service.send(owner, randomUUID(), '下一轮', assert.fail), /外部模型/);
});

test('P05 expiration and non-apps restrictions also apply to an explicit one-time choice', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const store = new MaterialStore();
  const preview = await store.list('owner', 1, 'model', ['files'], false, () => true,
    async kind => [{ kind, key: 'f', at: Date.now(), title: 'name', text: 'preview', categories: ['apps', 'vision'] }]);
  const choose = () => store.select('owner', preview.token, [preview.items[0].id],
    classes => !classes.includes('vision'), 'model');
  assert.throws(choose, /外部模型/);
  t.mock.timers.tick(300000);
  assert.throws(choose, /已失效/);
});

function billing() {
  const service: AccountInfo = {
    accountId: 'a', method: 'chatgpt', identity: 'a•••@example.invalid', state: 'limited', company: 'openai',
    label: '示例服务', region: '测试区', baseUrl: 'https://example.invalid/v1', provider: 'friend-chatgpt',
    api: 'openai-responses', profiles: [{ model: 'fixture', id: 'p' }],
  };
  const paid: AccountInfo = {
    ...service, accountId: 'b', method: 'key', state: 'active', label: '按量服务', company: 'other',
    provider: 'other', identity: 'API Key · ••••TEST', profiles: [{ model: 'other', id: 'p2' }],
  };
  const services = [service, paid];
  const settings: RecipientSettings = {
    modelAccounts: { services, defaults: { personal: 'p' } },
    profiles: services.map(a => ({ ...a.profiles[0], baseUrl: a.baseUrl, accountId: a.accountId, active: false, locked: false })),
  };
  const session = {
    id: 'chat', kind: 'assistant', profileId: 'p', model: 'fixture', status: 'failed', archived: false,
  } as Session;
  return { session, settings, service, paid };
}

test('P05 display binds the configured recipient and limits one-time follow-up choices to the supplied targets', async t => {
  const { connect, run, select, folder } = await local(t);
  await connect();
  const view = await run({ op: 'view' });
  const { settings, service } = billing();
  const noop = () => assert.fail('a preview must not execute anything');
  const props = { view, settings, onClose: noop, onSettings: noop, onManual: noop, onSelect: noop, run: async () => noop() };
  const choices = render(h(CompanionMaterials, { ...props, targets: [{ kind: 'files', object: folder }] }));
  assert.match(choices, /aria-label="本地文件" checked/);
  assert.doesNotMatch(choices, /飞书|系统日历|Work 项目|aria-label="只看忙闲时间" checked/);
  const selection = await select();
  const answer = render(h(CompanionMaterials, { ...props, selection }));
  assert.match(answer, /chosen.md.*随下一条消息发给.*示例服务.*a•••@example.invalid.*fixture.*移除本次资料/);
  assert.doesNotMatch(answer, /另一份未选资料|已失效/);
  const stale = render(h(CompanionMaterials, { ...props, selection: { ...selection, expires: Date.now() - 1 } }));
  assert.match(stale, /已失效.*移除本次资料/);
  assert.doesNotMatch(stale, /chosen.md|示例服务/);
  const notice = render(h(PersonalAccessRequest, {
    view, settings, review: { title: '场地确认', missing: '应用信息' }, manage: noop, pick: noop, keep: noop,
  }));
  assert.match(notice, /场地确认.*接收方.*示例服务.*未授权.*应用信息.*核对本次资料.*先用现有资料.*查看模型授权/);
  assert.doesNotMatch(notice, /其余内容|可以单独|保留草稿/);
  service.company = 'custom:https://gateway.invalid';
  service.baseUrl = 'https://gateway.invalid/plain';
  assert.match(materialRecipient(view.profiles[0], settings) ?? '', /gateway.invalid/);
  service.accountId = 'replacement';
  assert.equal(materialRecipient(view.profiles[0], settings), undefined);
});

test('P05 a missing chat grant offers only draft and settings actions, even with a missing review scope', async t => {
  const { run, identity } = await local(t);
  const view = await run({ op: 'model', identity, allow: [] });
  const { settings } = billing();
  const noop = () => assert.fail('a notice cannot request access');
  const props = { view, settings, manage: noop, pick: noop, keep: noop };
  const chat = render(h(PersonalAccessRequest, props));
  assert.match(chat, /本轮对话与附件未授权.*接收方.*示例服务.*保留草稿.*查看模型授权/);
  const review = render(h(PersonalAccessRequest, { ...props, review: { title: '场地确认', missing: '对话与附件、应用信息' } }));
  assert.match(review, /场地确认.*示例服务.*未授权.*对话与附件、应用信息.*保留草稿.*查看模型授权/);
  assert.doesNotMatch(chat + review, /先用现有资料|核对本次资料|草稿会保留/);
  assert.equal(render(h(PersonalAccessRequest, { ...props, selecting: true })), '');
  assert.equal(render(h(PersonalAccessRequest, { ...props, chatRequest: 'once' })), '');
  assert.deepEqual(view.prefs.modelGrants, {});
});

test('P14 needs a current zero balance and 429 on the same interactive request, not a network or rate error', () => {
  const quota = new PersonalQuota();
  const { session } = billing();
  const now = 1_000_000;
  const receipt = {
    phase: 'finish', httpStatus: 429, source: 'agent', sequence: 1, streamId: 's', requestId: 'r',
    revision: 1, operationId: 'o', transportRetry: false, startedAt: now - 500, elapsedMs: 500,
    balance: { sampledAt: now, week: { remaining: 0, resetAt: now + 90000 } },
  } satisfies UsageEvent;
  for (const sample of [
    { ...receipt, httpStatus: undefined }, { ...receipt, httpStatus: 402 }, { ...receipt, httpStatus: 200 },
    { ...receipt, balance: undefined }, { ...receipt, balance: { sampledAt: now, week: { remaining: 0.01 } } },
    { ...receipt, balance: { ...receipt.balance, sampledAt: now - 600 } },
    { ...receipt, source: 'advisor' as const }, { ...receipt, requestId: 'old' },
  ]) {
    quota.record(session, 'r', sample, now);
    assert.equal(quota.current(session, 'r', now), undefined);
  }
  quota.record(session, 'r', receipt, now);
  assert.equal(quota.current(session, 'r', now), now + 90000);
  assert.equal(quota.current(session, 'r', now + 90000), undefined);
  assert.equal(quota.current(session, 'other', now), undefined);
  assert.equal(quota.current({ ...session, id: 'other' }, 'r', now), undefined);
  session.profileId = 'changed';
  assert.equal(quota.current(session, 'r', now), undefined);
  session.profileId = 'p';
  quota.record(session, 'r', { ...receipt, httpStatus: 200 }, now + 2);
  assert.equal(quota.current(session, 'r', now + 2), undefined);
});

test('P14 only displays read-only, available billing options for a confirmed failure on the active Personal account', () => {
  const { session, settings, paid } = billing();
  assert.equal(personalFeeNotice(session, settings), undefined);
  session.personalQuotaUntil = Date.now() + 20000;
  const before = structuredClone({ session, settings });
  const html = render(h(PersonalFeeRequest, { session, settings }));
  assert.match(html, /示例服务.*额度已用尽.*先停在这里.*<details><summary>核对付费选项.*收费方.*按量服务.*••••TEST/);
  assert.match(html, /发送范围.*当前对话.*引用.*附件.*已授权资料.*金额、费率和上限未知/);
  assert.doesNotMatch(html, /API Key|确认付费|立即继续|切换到|还没有切换|等你重新开始|请先向/);
  assert.equal(html.match(/按量服务/g)?.length, 1);
  assert.deepEqual({ session, settings }, before);
  paid.state = 'expired';
  assert.deepEqual(personalFeeNotice(session, settings)?.options, []);
  const unavailable = render(h(PersonalFeeRequest, { session, settings }));
  assert.match(unavailable, /先停在这里.*核对付费选项.*暂无可用的按量付费账号/);
  assert.doesNotMatch(unavailable, /按量服务|••••TEST|发送范围|费率/);
  for (const skip of [
    { ...session, kind: 'chat' as const }, { ...session, status: 'idle' as const },
    { ...session, archived: true }, { ...session, profileId: 'other' },
    { ...session, personalQuotaUntil: Date.now() - 10 },
  ]) assert.equal(personalFeeNotice(skip, settings), undefined);
});

test('P14 distinguishes an official locked plan window from an ambiguous MiniMax throttle', () => {
  const { session, service, settings } = billing();
  service.method = 'mmx';
  service.plan = { region: 'cn', unavailable: ['fixture'], hints: [], exhausted: {}, general: true };
  settings.profiles[0].locked = true;
  for (const reason of ['额度不足或暂时受限', '请稍后重试', '429', '额度已用尽']) {
    service.plan.exhausted.fixture = reason;
    assert.equal(personalFeeNotice(session, settings), undefined);
  }
  service.plan.exhausted.fixture = '5 小时及本周额度已用尽';
  assert.ok(personalFeeNotice(session, settings));
  settings.profiles[0].locked = false;
  assert.equal(personalFeeNotice(session, settings), undefined);
});

test('P05 switching away and back invalidates both pending previews and already selected excerpts', async t => {
  const { connect, preview, run, service, owner, select } = await local(t);
  await connect();
  const pending = await preview();
  service.invalidateMaterials();
  await assert.rejects(run(pending), /已失效/);
  const chosen = await select();
  service.invalidateMaterials();
  assert.throws(() => service.send(owner, randomUUID(), '核对', assert.fail, { materialToken: chosen.token }), /已失效/);
});

test('P14 the host pauses confirmed exhaustion, keeps an ordinary rate limit on its own recovery path and never switches', async t => {
  const { host, owner, service } = await local(t);
  const session = host.catalog.get(owner);
  const profile = session.profileId;
  const runner = {
    userRequestId: randomUUID(), ready: true, messages: [], delta: '', callbacks: new Map(), pending: new Map(),
    tools: [], questionTimers: new Map(), remotes: new Map(), outgoing: [], revision: 0,
    reaper: undefined as NodeJS.Timeout | undefined,
  };
  const internals = host as unknown as {
    live: Map<string, unknown>;
    receive(s: typeof session, r: unknown, event: import('../src/pi/wire').FromWorker): void;
  };
  const received = (event: import('../src/pi/wire').FromWorker) => internals.receive(session, runner, event);
  internals.live.set(owner, runner);
  try {
    const prefs = service.prefs();
    const now = Date.now();
    const receipt = {
      phase: 'finish', httpStatus: 429, source: 'agent', sequence: 1, streamId: 's', requestId: runner.userRequestId,
      revision: 1, operationId: 'o', transportRetry: false, startedAt: now - 100, elapsedMs: 100,
      balance: { sampledAt: now, five: { remaining: 0, resetAt: now + 90000 } },
    } satisfies UsageEvent;
    const stop = { type: 'settled', aborted: false, error: '429', quotaResetAt: now + 90000, entryId: 'row' } as const;
    received({ type: 'modelUsage', event: receipt });
    received(stop);
    assert.equal(session.status, 'failed');
    assert.equal(session.quota, undefined);
    assert.equal(host.describe(session).personalQuotaUntil, now + 90000);
    assert.equal(session.personalQuotaUntil, undefined);
    runner.userRequestId = randomUUID();
    received({ type: 'modelUsage', event: { ...receipt, requestId: runner.userRequestId, balance: undefined } });
    received(stop);
    assert.equal(host.describe(session).personalQuotaUntil, undefined);
    assert.equal(host.describe(session).quota?.state, 'waiting');
    assert.equal(session.profileId, profile);
    assert.deepEqual(service.prefs(), prefs);
    assert.deepEqual(runner.outgoing, []);
  } finally {
    clearTimeout(runner.reaper);
    internals.live.delete(owner);
  }
});
