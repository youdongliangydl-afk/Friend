import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ModelRoute } from '../src/pi/account-contract';
import { requestDirectory } from '../src/pi/account-directory';
import type { ChatGPTGrant } from '../src/pi/chatgpt-auth';
import { createModelAccounts, type AccountGuard } from '../src/pi/model-accounts';
import { sameAccountRoute } from '../src/pi/model-services';

type Options = Parameters<typeof createModelAccounts>[0];
const official: ModelRoute = { provider: 'openai', baseUrl: 'https://api.openai.com/v1',
  api: 'openai-responses', label: 'OpenAI', region: '测试' };
const other: ModelRoute = { ...official, provider: 'fixture', baseUrl: 'https://fixture.invalid/v1' };
const model = 'gpt-4o', keyA = 'synthetic-key-alpha', keyB = 'synthetic-key-bravo';
const header = 'synthetic-private-header';
const forbidden = async (): Promise<never> => assert.fail('不应调用此依赖');

async function fixture(t: TestContext, overrides: Pick<Options, 'login'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-accounts-'));
  const file = join(dir, 'model-accounts.json'), vault = new Map<string, string>();
  const legacy: ReturnType<Options['legacy']> = [], requests: Request[] = [];
  let failWrite = false, probes = 0;
  const wire: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    assert.equal(req.method, 'GET');
    assert.ok([official, other].some(r => req.url === `${r.baseUrl}/models`));
    return Response.json({ object: 'list', data: [{ id: model, object: 'model', owned_by: 'fixture' }] });
  };
  t.mock.method(globalThis, 'fetch', wire);
  const options: Options = {
    dir, legacy: () => legacy, proxy: () => '', changed: () => {}, withAccess: async run => run(),
    open: forbidden, login: forbidden, renew: forbidden, revoke: forbidden, ...overrides,
    directory: requestDirectory, probe: async () => { probes++; return forbidden(); },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async text => {
        if (failWrite) throw Error('synthetic storage failure');
        const index = randomBytes(32);
        vault.set(index.toString('hex'), text);
        return index;
      },
      decryptStringAsync: async bytes => {
        const result = vault.get(bytes.toString('hex'));
        assert.notEqual(result, undefined, '重启必须使用已写入的索引');
        assert.ok(typeof result === 'string');
        return { result, shouldReEncrypt: false };
      },
    },
  };
  let app = createModelAccounts(options);
  t.after(async () => { try { await app.dispose(); } finally { rmSync(dir, { recursive: true, force: true }); } });
  await app.ready;
  const act: typeof app.act = (...args) => app.act(...args);
  const begin = (attempt: string, route: ModelRoute, apiKey: string, replace?: string, guard?: AccountGuard) =>
    act({ type: 'account', op: 'begin', method: 'key', attempt, route, apiKey,
      headers: { 'x-fixture': header }, ...(replace === undefined ? {} : { replace }) }, guard);
  const catalog = (attempt: string) => act({ type: 'account', op: 'catalog', attempt });
  const save = (attempt: string, guard?: AccountGuard) => act({ type: 'account', op: 'save', attempt,
    models: [{ model }], personal: model, work: model }, guard);
  const cancel = (attempt: string) => act({ type: 'account', op: 'cancel', attempt });
  async function connect(attempt: string, route: ModelRoute, key: string) {
    await begin(attempt, route, key);
    assert.ok((await catalog(attempt)).catalog?.some(item => item.id === model));
    const { account } = await save(attempt);
    const id = account?.profiles[0]?.id;
    assert.ok(account && id);
    return { account, id };
  }
  return { dir, file, vault, legacy, requests, act, begin, catalog, save, cancel, connect,
    get app() { return app; }, get probes() { return probes; }, fail: (v: boolean) => { failWrite = v; },
    restart: async () => { await app.dispose(); app = createModelAccounts(options); await app.ready; } };
}

test('同名服务按授权路由隔离；只读目录不推理，重启保留绑定且不改旧资料', async t => {
  const f = await fixture(t), a = await f.connect('a', official, keyA);
  const template = f.app.profiles([]).find(p => p.id === a.id);
  assert.ok(template);
  const old = { ...template, id: 'legacy-profile', provider: other.provider, baseUrl: other.baseUrl, active: true };
  delete old.accountId;
  f.legacy.push(old);
  const original = structuredClone(old), settings = join(f.dir, 'model-settings.json');
  mkdirSync(join(f.dir, 'sessions'));
  const archive = join(f.dir, 'sessions', 'archived.jsonl'), history = '{"profileId":"legacy-profile"}\n';
  const settingsText = JSON.stringify({ profiles: [old] });
  writeFileSync(settings, settingsText);
  writeFileSync(archive, history);
  const b = await f.connect('b', other, keyB), snapshot = structuredClone(f.app.snapshot());
  assert.equal(snapshot.services.length, 2);
  assert.notEqual(a.account.company, b.account.company);
  const renamed = { ...a.account, label: '别名', region: '别处' };
  assert.ok(sameAccountRoute(a.account, renamed));
  assert.ok(!sameAccountRoute(a.account, { ...renamed, baseUrl: other.baseUrl }));
  assert.ok(!sameAccountRoute(a.account, { ...renamed, accountId: b.account.accountId }));
  assert.deepEqual(f.requests.map(r => [r.method, r.url]), [official, other].map(r => ['GET', `${r.baseUrl}/models`]));
  assert.equal(f.probes, 0);
  assert.equal(b.account.profiles[0]?.verified, false);
  const bytes = readFileSync(f.file);
  assert.ok(f.vault.has(bytes.toString('hex')));
  for (const secret of [keyA, keyB, header]) {
    assert.ok(!JSON.stringify(snapshot).includes(secret));
    assert.ok(!bytes.includes(secret));
  }
  await f.restart();
  assert.deepEqual(f.app.snapshot(), snapshot);
  for (const [id, route, key] of [[a.id, official, keyA], [b.id, other, keyB]] as const) {
    const config = f.app.resolve(id);
    assert.ok(config);
    assert.deepEqual([config.provider, config.api, config.baseUrl, config.apiKey, config.headers],
      [route.provider, route.api, route.baseUrl, key, { 'x-fixture': header }]);
  }
  const row = f.app.profiles(f.legacy).find(p => p.id === old.id);
  assert.ok(row?.locked && !row.active);
  assert.deepEqual(f.legacy, [original]);
  assert.equal(readFileSync(settings, 'utf8'), settingsText);
  assert.equal(readFileSync(archive, 'utf8'), history);
});

test('替换在保存成功前不失效；忙时不能提交；撤销跨重启生效', async t => {
  const f = await fixture(t), { id, account } = await f.connect('first', official, keyA);
  const before = structuredClone(f.app.snapshot()), bytes = readFileSync(f.file);
  const unchanged = () => {
    assert.deepEqual(f.app.snapshot(), before);
    assert.deepEqual(readFileSync(f.file), bytes);
    assert.equal(f.app.resolve(id)?.apiKey, keyA);
  };
  const replace = (attempt: string, guard?: AccountGuard) => f.begin(attempt, official, keyB, account.accountId, guard);
  const busy: AccountGuard = (ids, stop) => { assert.deepEqual(ids, [id]); assert.equal(stop, false); return true; };
  assert.equal((await replace('busy', busy)).state, 'busy');
  await replace('cancel');
  assert.equal((await f.cancel('cancel')).state, 'cancelled');
  await assert.rejects(f.save('cancel'));
  unchanged();
  await replace('swap');
  await f.catalog('swap');
  assert.equal((await f.save('swap', busy)).state, 'busy');
  unchanged();
  f.fail(true);
  await assert.rejects(f.save('swap'), /未更改原连接/);
  unchanged();
  f.fail(false);
  const { account: next } = await f.save('swap'), nextId = next?.profiles[0]?.id;
  assert.ok(next && nextId);
  assert.notEqual(next.accountId, account.accountId);
  assert.notEqual(nextId, id);
  assert.equal(f.app.resolve(id), undefined);
  assert.equal(f.app.resolve(nextId)?.apiKey, keyB);
  assert.deepEqual(f.app.snapshot().defaults, { personal: nextId, work: nextId });
  await f.act({ type: 'account', op: 'revoke', accountId: next.accountId, confirmed: true });
  assert.throws(() => f.app.resolve(nextId), /不可用/);
  await f.restart();
  assert.equal(f.app.snapshot().services[0]?.state, 'revoked');
  assert.throws(() => f.app.resolve(nextId), /不可用/);
  assert.equal(f.app.resolve(id), undefined);
  assert.ok(f.app.profiles([]).find(p => p.id === nextId)?.locked);
});

test('官方显示名不能授权其他目的地；身份不等于套餐；取消后忽略迟到的登录结果', { timeout: 5000 }, async t => {
  let enter!: () => void, release!: () => void, calls = 0;
  const entered = new Promise<void>(r => { enter = r; }), gate = new Promise<void>(r => { release = r; });
  const grant: ChatGPTGrant = { clientId: 'test-client', subject: 'test-subject', idToken: 'synthetic-id-token',
    accessToken: '', scopes: ['openid', 'email'], expiresAt: Date.now() + 3600000 };
  let signal: AbortSignal | undefined;
  const f = await fixture(t, { login: async opts => {
    if (++calls === 2) { signal = opts.signal; enter(); await gate; }
    return grant;
  } });
  const plan = (attempt: string, route: ModelRoute) => f.act({ type: 'account', op: 'begin', method: 'chatgpt', attempt, route });
  await assert.rejects(plan('wrong-host', { ...official, baseUrl: other.baseUrl }), /官方/);
  await assert.rejects(plan('wrong-provider', { ...official, provider: other.provider }), /官方/);
  assert.equal(calls, 0);
  assert.equal((await plan('identity', official)).state, 'identity');
  await assert.rejects(f.save('identity'), /已结束/);
  const pending = plan('late', official);
  await entered;
  assert.equal((await f.cancel('late')).state, 'cancelled');
  assert.ok(signal?.aborted);
  const live = await f.connect('live', official, keyA), before = structuredClone(f.app.snapshot());
  release();
  await assert.rejects(pending, /已结束/);
  assert.deepEqual(f.app.snapshot(), before);
  assert.equal(f.app.resolve(live.id)?.apiKey, keyA);
});
