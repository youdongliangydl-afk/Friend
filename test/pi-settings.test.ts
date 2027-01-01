import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPiSettings } from '../src/pi/settings';
import { PiCatalog } from '../src/pi/catalog';

const MODEL_KEY = 'fixture-model-key-not-a-secret';
const WEB_KEY = 'fixture-web-key-not-a-secret';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-pi-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const encrypted = new Map<string, string>();
  let reads = 0;
  let changes = 0;
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value: string) {
      const buffer = Buffer.from(randomUUID());
      encrypted.set(buffer.toString(), value);
      return buffer;
    },
    async decryptStringAsync(buffer: Buffer) {
      reads++;
      const value = encrypted.get(buffer.toString());
      if (!value) throw new Error('missing fixture ciphertext');
      return { result: value, shouldReEncrypt: false };
    },
  };
  const start = (env: NodeJS.ProcessEnv = {}) => {
    const settings = createPiSettings(
      dir,
      () => {
        changes++;
      },
      { safeStorage, env },
    );
    t.after(() => settings.close());
    return settings;
  };
  return { dir, start, safeStorage, reads: () => reads, changes: () => changes };
}

test('Pi settings use a separate directory and preserve valid public preferences without exposing credentials', async (t) => {
  const f = fixture(t);
  const legacyFile = join(f.dir, 'model-settings.json');
  const legacyWebFile = join(f.dir, 'web-settings.json');
  writeFileSync(legacyFile, 'legacy-model-data');
  writeFileSync(legacyWebFile, 'legacy-web-data');

  const settings = f.start();
  assert.deepEqual(settings.get(), {
    defaultMode: 'steer',
    permission: 'allPermissions',
    profiles: [],
    webProvider: 'duckduckgo',
    webConfigured: true,
  });
  assert.throws(() => settings.model(), /配置模型/);
  await settings.act({ type: 'settings', patch: { defaultMode: 'followUp', permission: 'auto' } });
  await settings.act({ type: 'web', provider: 'tavily', apiKey: WEB_KEY });
  await settings.act({
    type: 'model',
    op: 'save',
    baseUrl: 'https://api.example.com/v1',
    model: 'fixture',
    apiKey: MODEL_KEY,
  });
  assert.equal(f.changes(), 3);
  const publicState = settings.get();
  const [profile] = publicState.profiles;
  assert.equal(profile.locked, true);
  assert.equal(profile.active, false);
  assert.equal(f.reads(), 0);
  assert.equal(publicState.webProvider, 'tavily');
  assert.equal(publicState.webConfigured, true);
  assert.doesNotMatch(JSON.stringify(publicState), /fixture-(model|web)-key/);
  assert.deepEqual(Object.keys(profile).sort(), ['active', 'baseUrl', 'id', 'locked', 'model']);

  const modelFile = join(f.dir, 'pi-settings', 'model-settings.json');
  assert.doesNotMatch(readFileSync(modelFile, 'utf8'), /fixture-model-key/);
  assert.equal(statSync(modelFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.dir, 'pi-settings', 'web-settings.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(legacyFile, 'utf8'), 'legacy-model-data');
  assert.equal(readFileSync(legacyWebFile, 'utf8'), 'legacy-web-data');
  await settings.close();

  const restarted = f.start();
  assert.deepEqual(restarted.get(), publicState);
  assert.equal(f.reads(), 0);
  await assert.rejects(
    restarted.act({ type: 'settings', patch: { permission: 'bad' as never } }),
    /权限模式/,
  );
  assert.equal(restarted.get().permission, 'auto');
  await restarted.act({ type: 'web', provider: 'tavily' });
  assert.equal(restarted.web().apiKey, WEB_KEY);
  await restarted.act({ type: 'web', provider: 'duckduckgo' });
  assert.deepEqual(restarted.web(), { provider: 'duckduckgo' });
});

test('new temporary and project sessions use the current default and reopened sessions retain their own permission', async t => {
  const f = fixture(t);
  const dir = join(f.dir, 'pi-settings');
  const file = join(dir, 'preferences.json');
  const root = join(f.dir, 'catalog');
  const project = join(f.dir, 'project');
  mkdirSync(dir);
  mkdirSync(project);
  const saved = JSON.stringify({ permission: 'ask', defaultMode: 'followUp' });
  writeFileSync(file, saved);
  const settings = f.start();
  assert.equal(settings.get().permission, 'ask');
  assert.equal(readFileSync(file, 'utf8'), saved);

  const catalog = new PiCatalog(root);
  try {
    const strict = catalog.create(settings.get(), { workspace: project });
    assert.equal(strict.permission, 'ask');
    await settings.act({ type: 'settings', patch: { permission: 'auto' } });
    const smart = catalog.create(settings.get());
    assert.equal(smart.permission, 'auto');

    writeFileSync(file, JSON.stringify({ defaultMode: 'followUp' }));
    const defaults = f.start().get();
    assert.equal(defaults.permission, 'allPermissions');
    assert.equal(defaults.defaultMode, 'followUp');
    assert.equal(catalog.create(defaults).permission, 'allPermissions');
    assert.equal(catalog.create(defaults, { workspace: project }).permission, 'allPermissions');
    assert.equal(catalog.create(defaults, { workspace: project, projectDiagnosis: { readFiles: [] } }).permission, 'ask');
    assert.equal(strict.permission, 'ask');
    assert.equal(smart.permission, 'auto');
    catalog.db.close();

    const reopened = new PiCatalog(root);
    try {
      assert.equal(reopened.get(strict.id).permission, 'ask');
      assert.equal(reopened.get(smart.id).permission, 'auto');
    } finally {
      reopened.db.close();
    }
  } finally {
    if (catalog.db.isOpen) catalog.db.close();
  }
});

test('Pi model runtime resolves exact profile IDs and restores saved credentials once without probing the model', async (t) => {
  const f = fixture(t);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(request.headers.authorization ?? '');
    if (request.headers.authorization !== `Bearer ${MODEL_KEY}`) {
      response.writeHead(401).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const env = {
    FRIEND_BASE_URL: baseUrl,
    FRIEND_MODEL: 'environment-model',
    FRIEND_API_KEY: 'fixture-environment-key',
  };
  const settings = f.start(env);
  assert.equal(settings.model().model, 'environment-model');
  assert.equal(settings.model('environment').apiKey, 'fixture-environment-key');
  assert.throws(() => settings.model('environment-model'), /不可用/);
  await settings.act({ type: 'model', op: 'save', model: 'saved-model', baseUrl, apiKey: MODEL_KEY });
  const id = settings.get().profiles.find((profile) => profile.model === 'saved-model')!.id;
  assert.throws(() => settings.model(id), /连接测试/);
  await assert.rejects(settings.act({ type: 'model', op: 'select', profileId: id }), /连接测试/);
  assert.equal(f.reads(), 0);
  const tested = await settings.act({ type: 'model', op: 'test', profileId: id });
  assert.match(tested.message ?? '', /测试通过/);
  assert.deepEqual(requests, [`Bearer ${MODEL_KEY}`]);
  assert.equal(f.reads(), 1);
  assert.equal(settings.model(id).model, 'saved-model');
  assert.equal(settings.model().model, 'environment-model');
  await settings.act({ type: 'model', op: 'select', profileId: id });
  assert.equal(settings.model().modelProfileId, id);
  await settings.close();

  const restarted = f.start(env);
  assert.equal(restarted.get().profiles.find((profile) => profile.id === id)?.locked, true);
  assert.throws(() => restarted.model(id), /正在恢复/);
  assert.throws(() => restarted.model(), /正在恢复/);
  await restarted.ready;
  assert.equal(restarted.model().modelProfileId, id);
  assert.deepEqual(requests, [`Bearer ${MODEL_KEY}`]);
  assert.equal(restarted.model(id).apiKey, MODEL_KEY);
  assert.equal(f.reads(), 2);
  await restarted.act({ type: 'model', op: 'remove', profileId: id });
  assert.throws(() => restarted.model(id), /不可用/);
  assert.equal(restarted.model().model, 'environment-model');
});

test('standalone Pi connection test verifies streaming completion, withholds failed credentials and never follows redirects', async (t) => {
  const f = fixture(t);
  let mode: 'ok' | 'broken' | 'rejected' | 'redirect' = 'broken';
  let redirected = false;
  let valid = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/redirected') {
      redirected = true;
      response.writeHead(200).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    valid =
      request.url === '/v1/chat/completions' &&
      request.headers.authorization === `Bearer ${MODEL_KEY}` &&
      body.model === 'fixture' &&
      body.stream === true &&
      body.max_tokens === 128 &&
      !body.tools;
    if (mode === 'redirect') {
      response.writeHead(302, { Location: '/redirected' }).end();
      return;
    }
    if (mode === 'rejected') {
      response.writeHead(401).end(`private error ${MODEL_KEY}`);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"OK"}');
    response.end(mode === 'ok' ? ',"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : '}]}\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const settings = f.start();
  await settings.act({ type: 'model', op: 'save', model: 'fixture', baseUrl, apiKey: MODEL_KEY });
  const id = settings.get().profiles[0].id;
  await assert.rejects(settings.act({ type: 'model', op: 'test', profileId: id }), /完整.*流式/);
  assert.equal(valid, true);
  assert.equal(settings.get().profiles[0].locked, true);
  assert.throws(() => settings.model(id), /连接测试/);
  mode = 'redirect';
  await assert.rejects(settings.act({ type: 'model', op: 'test', profileId: id }), /HTTP 302/);
  assert.equal(redirected, false);
  mode = 'rejected';
  await assert.rejects(settings.act({ type: 'model', op: 'test', profileId: id }), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /private error|fixture-model-key/);
    return true;
  });
  assert.equal(settings.get().profiles[0].locked, true);
  mode = 'ok';
  await settings.act({ type: 'model', op: 'test', profileId: id });
  assert.equal(settings.model().apiKey, MODEL_KEY);
  assert.equal(settings.get().profiles[0].locked, false);
  assert.equal(f.reads(), 1);
});

test('importing an environment model verifies the original destination, persists its runtime options and restores without a second request', async (t) => {
  const f = fixture(t);
  const requests: { url: string; model: string; disabled: boolean }[] = [];
  let fail = true;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url!, model: body.model, disabled: body.thinking?.type === 'disabled' });
    if (fail || req.headers.authorization !== 'Bearer ' + MODEL_KEY) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  const settings = f.start({
    FRIEND_BASE_URL: baseUrl,
    FRIEND_MODEL: 'ep-acceptance',
    FRIEND_API_KEY: MODEL_KEY,
    FRIEND_DISABLE_THINKING: '1',
    FRIEND_CONTEXT_WINDOW: '65536',
  });
  const action = {
    type: 'model' as const,
    op: 'importEnvironment' as const,
    baseUrl: 'http://127.0.0.1:1',
    model: 'other',
    apiKey: 'never-use-this',
  };
  await assert.rejects(settings.act(action), /HTTP 401/);
  assert.equal(settings.get().profiles.length, 1);
  assert.equal(settings.get().profiles[0].id, 'environment');
  fail = false;
  await settings.act(action);
  const original = settings.get().profiles.find((p) => p.active)!;
  assert.notEqual(original.id, 'environment');
  assert.equal(original.locked, false);
  assert.equal('unlockOnStart' in original, false);
  assert.equal(f.reads(), 0);
  await assert.rejects(settings.act(action), /已保存/);
  assert.equal(requests.length, 2);
  assert.ok(
    requests.every((r) => r.url === '/v1/chat/completions' && r.model === 'ep-acceptance' && r.disabled),
  );
  const file = join(f.dir, 'pi-settings', 'model-settings.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes(MODEL_KEY));
  assert.ok(!JSON.stringify(settings.get()).includes(MODEL_KEY));
  await settings.close();
  const restarted = f.start();
  assert.equal(restarted.get().profiles.length, 1);
  assert.equal(restarted.get().profiles[0].unlocking, true);
  await restarted.ready;
  assert.equal(restarted.model().apiKey, MODEL_KEY);
  assert.equal(restarted.model().contextWindow, 65536);
  assert.equal(restarted.model().disableThinking, true);
  assert.equal(f.reads(), 1);
  assert.equal(requests.length, 2);
  await restarted.close();
  const again = f.start();
  await again.ready;
  assert.equal(again.model().modelProfileId, original.id);
  assert.equal(f.reads(), 2);
  assert.equal(requests.length, 2);
  await assert.rejects(again.act(action), /未找到环境模型/);
});

function gateFor<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function deferredRestore(t: TestContext) {
  const f = fixture(t);
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const setup = f.start();
  await setup.act({
    type: 'model',
    op: 'save',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'mock',
    apiKey: MODEL_KEY,
  });
  const path = join(f.dir, 'pi-settings', 'model-settings.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  const id = saved.profiles[0].id;
  Object.assign(saved.profiles[0], { status: 'passed', unlockOnStart: true });
  saved.selected = id;
  writeFileSync(path, JSON.stringify(saved));
  await setup.close();
  const decrypt = f.safeStorage.decryptStringAsync;
  const gate = gateFor<boolean>();
  let calls = 0;
  f.safeStorage.decryptStringAsync = async (buffer) => {
    if (++calls === 1 && !(await gate.promise)) throw Error('PRIVATE KEYCHAIN FAILURE');
    return decrypt(buffer);
  };
  const settings = f.start();
  return { id, settings, path, release: gate.resolve, calls: () => calls };
}

test('startup restores every tested model regardless of legacy flags, without promoting drafts', async (t) => {
  const f = fixture(t);
  const setup = f.start();
  for (const model of ['advisor', 'broken', 'main', 'draft', 'failed', 'pinned'])
    await setup.act({ type: 'model', op: 'save', model, baseUrl: 'https://api.example.com/v1', apiKey: MODEL_KEY });
  const path = join(f.dir, 'pi-settings', 'model-settings.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const [advisor, broken, main, draft, failed, pinned] = state.profiles;
  for (const profile of [advisor, broken, main, pinned]) profile.status = 'passed';
  advisor.unlockOnStart = true;
  main.unlockOnStart = false;
  broken.baseUrl = 'https://other.example.com/v1';
  failed.status = 'failed';
  failed.failure = 'network';
  state.selected = main.id;
  writeFileSync(path, JSON.stringify(state));
  await setup.close();
  const initial = readFileSync(path);
  const started = f.start();
  await started.ready;
  assert.equal(started.model().model, 'main');
  assert.equal(started.model(advisor.id).model, 'advisor');
  assert.equal(started.model(pinned.id).model, 'pinned');
  assert.throws(() => started.model(broken.id), /暂不可用/);
  for (const profile of [draft, failed]) assert.throws(() => started.model(profile.id), /连接测试/);
  assert.equal(f.reads(), 4);
  assert.deepEqual(readFileSync(path), initial);
  assert.ok(!JSON.stringify(started.get()).includes(MODEL_KEY));
  assert.ok(!JSON.stringify(started.get()).includes('unlockOnStart'));
});

test('slow Keychain grants cannot revive a removed, retargeted, invalidated model or a closed app', async (t) => {
  for (const action of ['remove', 'retarget', 'invalidate', 'close']) {
    const { settings, release, calls, id, path } = await deferredRestore(t);
    assert.ok(settings.get().profiles[0].unlocking);
    assert.throws(() => settings.model(), /正在恢复/);
    if (action === 'remove') await settings.act({ type: 'model', op: 'remove', profileId: id });
    else if (action === 'close') await settings.close();
    else {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (action === 'retarget') saved.profiles[0].baseUrl = 'https://other.example.com/v1';
      else saved.profiles[0].status = 'untested';
      writeFileSync(path, JSON.stringify(saved));
    }
    release(true);
    await settings.ready;
    assert.throws(() => settings.model(id));
    assert.equal(calls(), 1);
  }
});

test('startup reads are single-flight, a denied grant stays locked until one explicit retry', async (t) => {
  const { id, settings, calls, release, path } = await deferredRestore(t);
  const initial = readFileSync(path);
  const retry = settings.act({ type: 'model', op: 'test', profileId: id });
  release(false);
  await assert.rejects(
    retry,
    (e) => e instanceof Error && /重试连接/.test(e.message) && !/PRIVATE/.test(e.message),
  );
  await settings.ready;
  for (let i = 0; i < 5; i++) {
    assert.ok(settings.get().profiles[0].locked);
    assert.equal(settings.get().profiles[0].unlocking, undefined);
    assert.throws(() => settings.model(), /暂不可用/);
  }
  assert.equal(calls(), 1);
  assert.deepEqual(readFileSync(path), initial);
  await settings.act({ type: 'model', op: 'test', profileId: id });
  assert.equal(calls(), 2);
  assert.equal(settings.model().apiKey, MODEL_KEY);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).selected, id);
});

test('exit waits for the active credential query and permits new queries only after cancel', async (t) => {
  const { id, settings, calls, release, path } = await deferredRestore(t);
  const waiting = settings.pauseCredentialAccess();
  assert.ok(waiting);
  let idle = false;
  void waiting.then(() => {
    idle = true;
  });
  assert.equal(settings.pauseCredentialAccess(), waiting);
  const updated = readFileSync(path);
  assert.equal(idle, false);
  assert.equal(settings.pauseCredentialAccess(), waiting);
  assert.equal(calls(), 1);
  release(false);
  await waiting;
  await settings.ready;
  assert.equal(idle, true);
  assert.equal(settings.pauseCredentialAccess(), undefined);
  await assert.rejects(settings.act({ type: 'model', op: 'test', profileId: id }), /取消退出/);
  assert.equal(calls(), 1);
  assert.deepEqual(readFileSync(path), updated);
  settings.resumeCredentialAccess();
  await settings.act({ type: 'model', op: 'test', profileId: id });
  assert.equal(calls(), 2);
  assert.equal(settings.model().apiKey, MODEL_KEY);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).selected, id);
});

test('exit tracks encryption across native availability and encryption without opening a new request', async (t) => {
  const f = fixture(t);
  const settings = f.start();
  const availabilityEntered = gateFor<void>(),
    availability = gateFor<boolean>();
  const encryptionEntered = gateFor<void>(),
    encryption = gateFor<void>();
  const encrypt = f.safeStorage.encryptStringAsync;
  let calls = 0;
  f.safeStorage.isAsyncEncryptionAvailable = async () => {
    ++calls;
    availabilityEntered.resolve();
    return availability.promise;
  };
  f.safeStorage.encryptStringAsync = async (s) => {
    encryptionEntered.resolve();
    await encryption.promise;
    return encrypt(s);
  };
  const save = settings.act({
    type: 'model',
    op: 'save',
    baseUrl: 'https://api.example.com/v1',
    model: 'first',
    apiKey: MODEL_KEY,
  });
  await availabilityEntered.promise;
  const waiting = settings.pauseCredentialAccess();
  assert.ok(waiting);
  availability.resolve(true);
  await encryptionEntered.promise;
  assert.equal(settings.pauseCredentialAccess(), waiting);
  await assert.rejects(
    settings.act({
      type: 'model',
      op: 'save',
      baseUrl: 'https://api.example.com/v1',
      model: 'second',
      apiKey: MODEL_KEY,
    }),
    /取消退出/,
  );
  assert.equal(calls, 1);
  encryption.resolve();
  await waiting;
  await save;
  assert.equal(settings.pauseCredentialAccess(), undefined);
  assert.deepEqual(
    settings.get().profiles.map((p) => p.model),
    ['first'],
  );
});

test('a second save cannot overwrite a newer profile while waiting for the key store', async (t) => {
  const f = fixture(t);
  const settings = f.start();
  const entered = gateFor<void>(),
    pending = gateFor<void>();
  const encrypt = f.safeStorage.encryptStringAsync;
  f.safeStorage.encryptStringAsync = async (s) => {
    if (JSON.parse(s).baseUrl === 'https://first.example.com') {
      entered.resolve();
      await pending.promise;
    }
    return encrypt(s);
  };
  const first = settings.act({
    type: 'model',
    op: 'save',
    model: 'first',
    baseUrl: 'https://first.example.com',
    apiKey: MODEL_KEY,
  });
  await entered.promise;
  await settings.act({
    type: 'model',
    op: 'save',
    model: 'second',
    baseUrl: 'https://second.example.com',
    apiKey: MODEL_KEY,
  });
  pending.resolve();
  await assert.rejects(first, /列表已改变/);
  assert.deepEqual(
    settings.get().profiles.map((p) => p.model),
    ['second'],
  );
});

test('legacy compression fields are ignored on startup and retired on the next write', async t => {
  const f = fixture(t);
  const file = join(f.dir, 'pi-settings', 'preferences.json');
  mkdirSync(join(f.dir, 'pi-settings'));
  const original = JSON.stringify({ desktop: { compressionProfileId: 'legacy-choice', earlyAutoCompaction: true } });
  writeFileSync(file, original);
  const settings = f.start();
  assert.deepEqual(settings.desktop(), {});
  assert.equal(readFileSync(file, 'utf8'), original);
  await settings.act({ type: 'settings', patch: { desktop: { showUsage: false } } });
  const persisted = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(persisted.desktop, { showUsage: false });
  await settings.close();
  const restart = f.start();
  assert.deepEqual(restart.desktop(), persisted.desktop);
});
