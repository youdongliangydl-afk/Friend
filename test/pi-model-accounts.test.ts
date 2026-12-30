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

async function fixture(t: TestContext, overrides: Pick<Options, 'login'|'probe'|'directory'|'renew'> = {}) {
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
    open: forbidden, login: forbidden, renew: forbidden, revoke: forbidden,
    directory: requestDirectory, probe: async () => { probes++; return forbidden(); }, ...overrides,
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
  await assert.rejects(f.save('swap'), /系统密钥存储或本机文件不可用/);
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

test('a gateway using the openai template has independent credentials, profile identity and context at the same model name',async t=>{
  const f=await fixture(t);
  const {contextBinding}=await import('../src/pi/context-binding');
  const {modelIdentityForConfig}=await import('../src/pi/companion-policy');
  const officialA=await f.connect('official',official,keyA);
  const gateway=await f.connect('custom',{...other,provider:'openai'},keyB);
  assert.equal(gateway.account.company,'custom:https://fixture.invalid');
  assert.equal(f.requests[0].headers.get('authorization'),'Bearer '+keyA);
  assert.equal(f.requests[1].headers.get('authorization'),'Bearer '+keyB);
  const first=f.app.resolve(officialA.id)!;
  await f.begin('other-account',official,keyB,officialA.account.accountId);
  await f.catalog('other-account');
  const updated=(await f.save('other-account')).account!;
  const second=f.app.resolve(updated.profiles[0].id)!;
  assert.notEqual(contextBinding(first)?.service,contextBinding(second)?.service);
  assert.notEqual(modelIdentityForConfig(first),modelIdentityForConfig(second));
  assert.equal(f.app.resolve(officialA.id),undefined);
  assert.equal(f.app.resolve(gateway.id)?.apiKey,keyB);
  assert.equal(f.app.snapshot().archived?.[0]?.profiles[0].id,officialA.id);
  assert.ok(!JSON.stringify(f.app.snapshot()).includes(header));
});

test('concurrent evidence for two models is merged, and disconnect wins over queued observations',async t=>{
  const f=await fixture(t);
  await f.begin('one',official,keyA);await f.catalog('one');
  const {account}=await f.act({type:'account',op:'save',attempt:'one',models:[{model},{model:'second'}],work:model,personal:'second'});
  assert.ok(account);
  for(const profile of account.profiles)f.app.report(profile.id,200,100);
  await f.act({type:'account',op:'default',mode:'work',profileId:account.profiles[0].id});
  assert.deepEqual(f.app.snapshot().services[0].profiles.map(p=>p.verified),[true,true]);
  f.app.report(account.profiles[0].id,429);
  await f.act({type:'account',op:'disconnect',accountId:account.accountId,confirmed:true});
  f.app.report(account.profiles[0].id,200,1000);
  await f.restart();
  assert.equal(f.app.snapshot().services[0].state,'off');
  assert.ok(f.app.profiles([]).every(p=>p.locked));
});

test('directory rejection invalidates a successful probe and forbids replacing the original connection',async t=>{
  let expired=false;
  const g=await fixture(t,{probe:async()=>undefined,directory:async()=>expired?{catalog:[],state:'expired'}:{catalog:[{id:model}]}});
  const live=await g.connect('live',official,keyA);
  await g.begin('staged',official,keyB,live.account.accountId);
  expired=true;
  const probe=await g.act({type:'account',op:'probe',attempt:'staged',confirmed:true,model:{model}});
  assert.equal(probe.state,'verified');
  assert.equal((await g.catalog('staged')).state,'expired');
  await assert.rejects(g.save('staged'),/授权已失效/);
  assert.equal(g.app.snapshot().services.length,1);
  assert.equal(g.app.resolve(live.id)?.apiKey,keyA);
});

test('a delayed refresh cannot revive a disconnected plan or start another refresh', {timeout:9000},async t=>{
  let count=0;
  let signalStarted!:()=>void,signalRelease!:()=>void;
  const started=new Promise<void>(r=>signalStarted=r),release=new Promise<void>(r=>signalRelease=r);
  const grant:ChatGPTGrant={clientId:'fixture',subject:'person-one',idToken:'synthetic-first-id',accessToken:'synthetic-first-access',
    scopes:['resource.invoke','chatgpt.tokens.use.direct'],expiresAt:Date.now()+2700,refreshToken:'synthetic-refresh'};
  const f=await fixture(t,{login:async()=>grant,renew:async prior=>{
    count++;signalStarted();await release;
    return {...prior,expiresAt:Date.now()+300000,accessToken:'synthetic-late'};
  },directory:async()=>({catalog:[{id:model}]})});
  await f.act({type:'account',op:'begin',attempt:'plan',method:'chatgpt',route:official});
  await f.catalog('plan');const {account}=await f.save('plan');
  assert.ok(account);
  await started;
  await f.act({type:'account',op:'default',mode:'work',profileId:account.profiles[0].id});
  await new Promise(r=>setTimeout(r,1100));
  assert.equal(count,1);
  await f.act({type:'account',op:'disconnect',accountId:account.accountId,confirmed:true});
  signalRelease();await new Promise(r=>setImmediate(r));
  assert.equal(f.app.snapshot().services[0].state,'off');
  await f.restart();assert.equal(f.app.snapshot().services[0].state,'off');
});

const models401 = [model, 'synthetic-second-model'];
const settled401 = <T,>(p: Promise<T>) => p.catch(() => undefined);
function latch401() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

async function setup401(t: TestContext) {
  let status = 200, probes = 0, pause: (() => Promise<void>) | undefined;
  const deliver = async () => {
    const code = status, hold = pause;
    pause = undefined;
    if (hold) await hold();
    return code;
  };
  const f = await fixture(t, { probe: async () => {
    probes++;
    const code = await deliver();
    return code === 200 ? undefined : { httpStatus: code };
  } });
  const wire = globalThis.fetch; // fixture 的离线 fetch，保留请求记录及 URL、方法断言
  const local: typeof fetch = async (...args) => {
    await wire(...args);
    const code = await deliver();
    return code === 200 ? Response.json({ object: 'list', data: models401.map(id =>
      ({ id, object: 'model', owned_by: 'fixture' })) }) : new Response(null, { status: code });
  };
  t.mock.method(globalThis, 'fetch', local);
  const manage = (attempt: string, accountId: string) => f.act({ type: 'account', op: 'manage', attempt, accountId });
  const send = (op: 'probe' | 'catalog', attempt: string, name = model) => op === 'catalog'
    ? f.catalog(attempt) : f.act({ type: 'account', op, attempt, model: { model: name }, confirmed: true });
  const counts = () => [f.requests.length, probes] as const;
  const once = async (op: 'probe' | 'catalog', attempt: string) => {
    const [c, p] = counts();
    const response = await send(op, attempt);
    if (status === 401) assert.equal(response.state, 'expired');
    assert.deepEqual(counts(), [c + Number(op === 'catalog'), p + Number(op === 'probe')]);
  };
  const state = async (id: string) => (await f.app.snapshot()).services.find(a => a.accountId === id)?.state;
  const states = async () => {
    const s = await f.app.snapshot();
    const pairs = (xs: typeof s.services) => xs.map(a => [a.accountId, a.state]);
    return [pairs(s.services), pairs(s.archived ?? [])];
  };
  const install = async (attempt: string, replace?: string) => {
    await f.begin(attempt, official, replace === undefined ? keyA : keyB, replace);
    const { catalog } = await f.catalog(attempt);
    assert.ok(models401.every(id => catalog?.some(item => item.id === id)));
    const { account } = await f.act({ type: 'account', op: 'save', attempt, models: models401.map(model => ({ model })) });
    assert.ok(account);
    assert.deepEqual(new Set(account.profiles.map(p => p.model)), new Set(models401));
    assert.equal(await state(account.accountId), 'active');
    return account.accountId;
  };
  const usable = async (attempt: string, id: string, key: string) => {
    assert.equal(await state(id), 'active');
    await manage(attempt, id);
    const [c, p] = counts();
    assert.ok((await f.catalog(attempt)).catalog?.some(item => item.id === model));
    assert.deepEqual(counts(), [c + 1, p]);
    assert.equal(f.requests[c]?.headers.get('authorization'), `Bearer ${key}`);
    await f.cancel(attempt);
  };
  return { f, manage, send, counts, once, state, states, install, usable,
    code: (n: number) => { status = n; }, hold: (h: () => Promise<void>) => { pause = h; } };
}

for (const op of ['catalog', 'probe'] as const) {
  test(`manage ${op} 401：整号锁定，重启保持隔离，换号恢复`, async t => {
    const x = await setup401(t), peer = await x.f.connect('peer', other, 'synthetic-peer-key');
    const id = await x.install('original');
    await x.manage('managed', id);
    x.code(401);
    await x.once(op, 'managed');
    for (const restart of [false, true]) {
      if (restart) await x.f.restart();
      assert.equal(await x.state(id), 'expired');
      assert.equal(await x.state(peer.account.accountId), 'active');
      const affected=x.f.app.profiles([]).filter(p=>p.accountId===id);
      assert.equal(affected.length,2);
      for(const p of affected) {
        assert.equal(p.locked,true);
        assert.throws(()=>x.f.app.resolve(p.id));
      }
      const before = x.counts(), attempt = restart ? 'reopened' : 'managed';
      if (restart) await settled401(x.manage(attempt, id));
      for (const name of models401) assert.notEqual((await settled401(x.send('probe', attempt, name)))?.state, 'verified');
      assert.ok(!(await settled401(x.f.catalog(attempt)))?.catalog?.length);
      assert.deepEqual(x.counts(), before);
    }
    x.code(200);
    await x.usable('peer-check', peer.account.accountId, 'synthetic-peer-key');
    await x.usable('repair-check', await x.install('repair', id), keyB);
  });

  for (const candidate of [false, true]) test(`${op}：${candidate ? '候选 401' : '管理 403'} 不误伤原账号`, async t => {
    const x = await setup401(t), id = await x.install('original');
    if (candidate) await x.f.begin('check', official, keyB, id);
    else await x.manage('check', id);
    x.code(candidate ? 401 : 403);
    await x.once(op, 'check');
    assert.equal(await x.state(id), 'active');
    x.code(200);
    await x.usable('original-check', id, keyA);
  });

  for (const replace of [false, true]) test(`${op} 旧 401 晚于${replace ? '换号' : '断开'}`, { timeout: 5000 }, async t => {
    const x = await setup401(t), id = await x.install('original');
    await x.manage('old', id);
    const entered = latch401(), release = latch401();
    x.code(401);
    x.hold(() => { entered.open(); return release.wait; });
    const late = settled401(x.send(op, 'old'));
    try {
      await Promise.race([entered.wait, late.then(() => assert.fail('旧请求未投递'))]);
      x.code(200);
      let current: string | undefined;
      if (replace) current = await x.install('replacement', id);
      else {
        await x.f.act({ type: 'account', op: 'disconnect', accountId: id, confirmed: true });
        assert.notEqual(await x.state(id), 'active');
      }
      const before = await x.states(), calls = x.counts();
      release.open();
      await late;
      assert.deepEqual(await x.states(), before);
      assert.deepEqual(x.counts(), calls);
      if (current !== undefined) await x.usable('replacement-check', current, keyB);
    } finally { release.open(); await late; }
  });
}

test('主凭据 401 后加密写入失败，禁止用上次有效的本地快照恢复投递',async t=>{
  const x=await setup401(t),id=await x.install('initial');
  await x.manage('edit',id);
  x.f.fail(true);
  x.code(401);
  await assert.rejects(x.f.catalog('edit'));
  assert.equal(await x.state(id),'expired');
  x.f.fail(false);
  await x.f.restart();
  assert.equal(await x.state(id),'expired');
  assert.ok(x.f.app.profiles([]).every(p=>p.locked));
});
