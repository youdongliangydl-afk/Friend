// test/pi-chatgpt-auth.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { get } from 'node:http';
import { authorizeChatGPT, refreshChatGPT, revokeChatGPT, canUsePlan, type ChatGPTGrant } from '../src/pi/chatgpt-auth';

const issuer = 'https://auth.openai.com', resource = 'https://api.openai.com/v1';
const hostId = 'urn:uuid:157a7530-f8ad-40ea-9159-7a573bb0abb1';
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

// 仅在内存中构造自签名 X.509 测试证书，不读写密钥或更改 TLS 信任设置。
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256' };
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

function callback(u: URL, headers: Record<string, string> = {}): Promise<number | undefined> {
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.protocol, 'http:');
  return new Promise((resolve, reject) => {
    get(u, { agent: false, headers }, r => {
      r.on('error', reject).on('end', () => resolve(r.statusCode)).resume();
    }).on('error', reject);
  });
}

function fixture() {
  const m = {
    auth: new URLSearchParams(), subject: 'account-1', scope: scopes as string | undefined,
    refreshId: false, corrupt: false, overrides: {} as Record<string, unknown>,
    revokeUri: `${issuer}/test/revoke`, revoked: '', exchanges: 0,
  };
  const f: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, issuer);
    assert.equal(init?.redirect, 'error');
    if (url.pathname === '/.well-known/openid-configuration')
      return Response.json({ issuer, jwks_uri: `${issuer}/test/keys`, revocation_endpoint: m.revokeUri });
    if (url.pathname === '/test/keys') return Response.json({ keys: [jwk] });
    assert.equal(init?.method, 'POST');
    assert.ok(init.body instanceof URLSearchParams);
    const p = init.body;
    assert.equal(p.get('client_id'), 'issued');
    if (url.pathname === '/test/revoke') {
      assert.deepEqual([...p.keys()].sort(), ['client_id', 'token', 'token_type_hint']);
      assert.equal(p.get('token_type_hint'), 'refresh_token');
      m.revoked = p.get('token') ?? '';
      return new Response(null, { status: 200 });
    }
    assert.equal(url.pathname, '/api/accounts/oauth/token');
    m.exchanges++;
    assert.equal(p.get('resource'), resource);
    const refresh = p.get('grant_type') === 'refresh_token';
    if (refresh) {
      assert.deepEqual([...p.keys()].sort(), ['client_id', 'grant_type', 'refresh_token', 'resource']);
      assert.equal(p.get('refresh_token'), 'r1');
    } else {
      assert.deepEqual([...p.keys()].sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'resource']);
      assert.equal(p.get('grant_type'), 'authorization_code');
      assert.equal(p.get('code'), 'single-code');
      assert.equal(p.get('redirect_uri'), m.auth.get('redirect_uri'));
      assert.equal(createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url'), m.auth.get('code_challenge'));
    }
    const payload = { iss: issuer, aud: 'issued', exp: Math.floor(Date.now() / 1000) + 300,
      sub: m.subject, email: 'user@example.invalid', ...(!refresh && { nonce: m.auth.get('nonce') }), ...m.overrides };
    const data = `${enc({ alg: 'RS256', kid: 'k' })}.${enc(payload)}`;
    const sig = sign('RSA-SHA256', Buffer.from(data), privateKey);
    if (m.corrupt) sig[0] = (sig[0] ?? 0) ^ 1;
    return Response.json({ access_token: refresh ? 'a2' : 'a1', refresh_token: refresh ? 'r2' : 'r1',
      expires_in: 300, token_type: 'Bearer', scope: m.scope,
      ...((!refresh || m.refreshId) && { id_token: `${data}.${sig.toString('base64url')}` }) });
  };
  const login = (previous?: ChatGPTGrant, edit?: (u: URL) => void, headers?: Record<string, string>) =>
    authorizeChatGPT({ hostId, signal: new AbortController().signal, fetch: f, ...(previous && { previous }),
      open: async raw => {
        const u = new URL(raw), p = m.auth = u.searchParams;
        assert.equal(u.origin + u.pathname, `${issuer}/api/accounts/authorize`);
        assert.equal(p.get('client_id'), previous ? 'issued' : 'dynamic_agent_client');
        assert.equal(p.get('agent_name_hint'), previous ? null : 'Friend');
        assert.deepEqual(['ext_agent_host_id', 'scope', 'resource', 'response_type', 'code_challenge_method']
          .map(k => p.get(k)), [hostId, scopes, resource, 'code', 'S256']);
        const cb = new URL(p.get('redirect_uri') ?? '');
        cb.search = new URLSearchParams({ state: p.get('state') ?? '', code: 'single-code', client_id: 'issued' }).toString();
        edit?.(cb);
        await callback(cb, headers);
      } });
  return { m, f, login };
}

test('动态注册、复用客户端和独立的每次授权随机量', async () => {
  const { login, m } = fixture(), g = await login(), first = m.auth;
  assert.deepEqual([g.clientId, g.subject, g.email, canUsePlan(g)], ['issued', 'account-1', 'user@example.invalid', true]);
  await login(g, u => u.searchParams.delete('client_id'));
  for (const k of ['state', 'nonce', 'code_challenge']) assert.notEqual(first.get(k), m.auth.get(k));
  assert.equal(canUsePlan({ ...g, expiresAt: 0 }), false);
});
test('未返回套餐范围时仅保留身份', async () => {
  const { login, m } = fixture();
  for (const s of [undefined, 'openid resource.invoke', 'openid chatgpt.tokens.use.direct']) {
    m.scope = s;
    const g = await login();
    assert.equal(g.subject, 'account-1');
    assert.equal(canUsePlan(g), false);
  }
});
test('拒绝账号或客户端替换', async () => {
  const { login, m } = fixture(), g = await login();
  m.subject = 'account-2';
  await assert.rejects(login(g), /身份发生变化/);
  await assert.rejects(login(g, u => u.searchParams.set('client_id', 'other')), /客户端标识发生变化/);
});
test('回调在交换前校验，并处理用户拒绝', async () => {
  const { login, m } = fixture();
  await assert.rejects(login(undefined, u => u.searchParams.delete('client_id')));
  await assert.rejects(login(undefined, u => u.searchParams.set('state', 'other')), /回调校验/);
  await assert.rejects(login(undefined, u => u.searchParams.append('code', 'second')), /参数重复/);
  await assert.rejects(login(undefined, u => { u.pathname = '/wrong'; }), /回调地址/);
  await assert.rejects(login(undefined, undefined, { Host: 'localhost' }), /回调地址/);
  await assert.rejects(login(undefined, undefined, { Origin: 'null' }), /回调来源/);
  await assert.rejects(login(undefined, u => u.searchParams.set('error', 'access_denied')), /授权被拒绝/);
  assert.equal(m.exchanges, 0);
});
test('已打开浏览器后取消，监听端口随即关闭', async () => {
  const ac = new AbortController(), { f } = fixture();
  let redirect = '';
  await assert.rejects(authorizeChatGPT({ hostId, signal: ac.signal, fetch: f, open: async raw => {
    redirect = new URL(raw).searchParams.get('redirect_uri') ?? '';
    ac.abort();
  } }), /取消/);
  await assert.rejects(callback(new URL(redirect)), { code: 'ECONNREFUSED' });
});
test('签名和声明必须都有效', async () => {
  const { login, m } = fixture();
  for (const overrides of [{ iss: 'other' }, { aud: 'other' }, { nonce: 'other' }, { exp: 0 }]) {
    m.overrides = overrides;
    await assert.rejects(login(), /签发方|随机数|有效期/);
  }
  m.overrides = {}; m.corrupt = true;
  await assert.rejects(login(), /签名无效/);
});
test('刷新轮转、范围保留与缩减、新身份校验及吊销', async () => {
  const { login, m, f } = fixture(), g = await login();
  m.scope = undefined;
  const r = await refreshChatGPT(g, f);
  assert.deepEqual([r.accessToken, r.refreshToken, r.idToken, r.scopes], ['a2', 'r2', g.idToken, g.scopes]);
  m.refreshId = true; m.scope = 'openid';
  assert.equal(canUsePlan(await refreshChatGPT(g, f)), false);
  m.subject = 'account-2';
  await assert.rejects(refreshChatGPT(g, f), /身份发生变化/);
  await revokeChatGPT(r, f);
  assert.equal(m.revoked, 'r2');
  m.revokeUri = 'https://other.invalid/revoke';
  await assert.rejects(revokeChatGPT(r, f), /端点不可信/);
});
