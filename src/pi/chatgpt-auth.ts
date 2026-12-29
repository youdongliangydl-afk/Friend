// src/pi/chatgpt-auth.ts
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';

export type ChatGPTGrant = {
  clientId: string; subject: string; email?: string; idToken: string;
  accessToken: string; refreshToken?: string; expiresAt: number; scopes: string[];
};

type Options = {
  hostId: string; open: (url: string) => Promise<void>; signal: AbortSignal;
  previous?: ChatGPTGrant; fetch?: typeof fetch;
};
type Obj = Record<string, unknown>;
const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const dynamic = 'dynamic_agent_client';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const hostIdPattern = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AuthError extends Error {}
function check(ok: unknown, message = '认证响应无效'): asserts ok {
  if (!ok) throw new AuthError(message);
}
function safe(e: unknown): Error {
  return e instanceof AuthError ? e : new AuthError('认证请求失败');
}
function obj(v: unknown): Obj {
  check(v !== null && typeof v === 'object' && !Array.isArray(v));
  return v as Obj;
}
function text(v: unknown): string {
  check(typeof v === 'string' && v.length > 0);
  return v;
}
function issuedId(v: unknown): string {
  const id = text(v);
  check(/^[!-~]+$/.test(id) && id !== dynamic, '客户端标识无效');
  return id;
}
const random = () => randomBytes(32).toString('base64url');

async function request(f: typeof fetch, url: string, signal: AbortSignal, form?: Obj) {
  const body = form && new URLSearchParams(Object.entries(form).map(([k, v]) => [k, text(v)]));
  const res = await f(url, {
    method: body ? 'POST' : 'GET', ...(body && { body }),
    redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
  });
  check(res.ok && !res.redirected, '认证服务拒绝请求');
  return res;
}
async function endpoint(f: typeof fetch, signal: AbortSignal, field: 'jwks_uri' | 'revocation_endpoint') {
  const res = await request(f, `${issuer}/.well-known/openid-configuration`, signal);
  const meta = obj(await res.json());
  check(meta.issuer === issuer, '发现文档的签发方无效');
  const url = new URL(text(meta[field]));
  check(url.origin === issuer && !url.username && !url.password && !url.hash, '发现文档的端点不可信');
  return url.href;
}
function bytes(s: string): Buffer {
  const b = Buffer.from(s, 'base64url');
  check(s.length && b.toString('base64url') === s, '身份令牌编码无效');
  return b;
}
function claims(s: string): Obj {
  return obj(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes(s))));
}
async function identity(token: string, clientId: string, nonce: string | undefined,
                        previous: ChatGPTGrant | undefined, f: typeof fetch, signal: AbortSignal) {
  const parts = token.split('.');
  const [h, p, s] = parts;
  check(parts.length === 3 && h && p && s, '身份令牌格式无效');
  const header = claims(h);
  check(header.alg === 'RS256' && header.crit === undefined && header.b64 === undefined, '签名算法无效');
  const kid = text(header.kid);
  const uri = await endpoint(f, signal, 'jwks_uri');
  const { keys } = obj(await (await request(f, uri, signal)).json());
  check(Array.isArray(keys), '签名密钥集无效');
  const matches = (keys as unknown[]).map(obj).filter(k => k.kid === kid);
  check(matches.length === 1, '无法确定签名密钥');
  const k = obj(matches[0]);
  check(k.kty === 'RSA' && (k.alg === undefined || k.alg === 'RS256') &&
    (k.use === undefined || k.use === 'sig') &&
    (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes('verify'))),
    '签名密钥用途无效');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: text(k.n), e: text(k.e) } });
  check((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 &&
    verify('RSA-SHA256', Buffer.from(`${h}.${p}`, 'ascii'), key, bytes(s)), '身份令牌签名无效');

  const c = claims(p);
  const aud: unknown[] = Array.isArray(c.aud) ? c.aud : [c.aud];
  check(c.iss === issuer && aud.every(a => typeof a === 'string') && aud.includes(clientId) &&
    (aud.length === 1 || c.azp === clientId) && (c.azp === undefined || c.azp === clientId),
    '身份令牌签发方或受众无效');
  const now = Date.now() / 1000;
  check(typeof c.exp === 'number' && Number.isSafeInteger(c.exp) && c.exp > now &&
    (c.nbf === undefined || (typeof c.nbf === 'number' && c.nbf <= now)), '身份令牌不在有效期内');
  if (nonce !== undefined) check(c.nonce === nonce, '随机数校验失败');
  else if (c.nonce !== undefined) {
    // 刷新可以省略 nonce；若返回，则只能沿用之前已验证的值。
    check(previous && text(c.nonce) === claims(text(previous.idToken.split('.')[1])).nonce, '随机数校验失败');
  }
  const subject = text(c.sub);
  check(!previous || subject === previous.subject, '账号身份发生变化');
  return { subject, ...(c.email === undefined ? {} : { email: text(c.email) }) };
}
async function exchange(form: Record<string, string>, clientId: string, nonce: string | undefined,
                        previous: ChatGPTGrant | undefined, f: typeof fetch, signal: AbortSignal): Promise<ChatGPTGrant> {
  const res = await request(f, `${issuer}/api/accounts/oauth/token`, signal, { ...form, client_id: clientId, resource });
  const t = obj(await res.json());
  check(t.error === undefined && (t.client_id === undefined || t.client_id === clientId));
  check(t.token_type === undefined || text(t.token_type).toLowerCase() === 'bearer', '访问令牌类型无效');
  const accessToken = text(t.access_token);
  check(typeof t.expires_in === 'number' && Number.isSafeInteger(t.expires_in) && t.expires_in > 0);
  const expiresAt = Date.now() + t.expires_in * 1000;
  check(Number.isSafeInteger(expiresAt));
  const refreshing = form.grant_type === 'refresh_token';
  let scopes = refreshing && previous ? [...previous.scopes] : [];
  if (t.scope !== undefined) {
    check(typeof t.scope === 'string' && /^(?:[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*)?$/.test(t.scope),
      '授权范围格式无效');
    scopes = [...new Set(t.scope.split(' ').filter(Boolean))];
  }
  const refreshToken = t.refresh_token === undefined
    ? (refreshing ? previous?.refreshToken : undefined) : text(t.refresh_token);
  if (refreshing && previous && t.id_token === undefined) {
    return { ...previous, accessToken, expiresAt, scopes, ...(refreshToken && { refreshToken }) };
  }
  const idToken = text(t.id_token);
  const who = await identity(idToken, clientId, nonce, previous, f, signal);
  return { ...who, clientId, idToken, accessToken, expiresAt, scopes, ...(refreshToken && { refreshToken }) };
}

export async function authorizeChatGPT(opts: Options): Promise<ChatGPTGrant> {
  const server = createServer();
  const ac = new AbortController();
  const cancel = () => ac.abort(new AuthError('授权已取消'));
  const timer = setTimeout(() => ac.abort(new AuthError('授权超时')), 180_000);
  const stopped = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
  });
  async function run() {
    ac.signal.throwIfAborted();
    check(hostIdPattern.test(opts.hostId), '主机标识无效');
    const previous = opts.previous;
    const requestedId = previous ? issuedId(previous.clientId) : dynamic;
    const [state, nonce, verifier] = [random(), random(), random()];
    let origin = '', redirect = '';
    const result = await new Promise<{ code: string; clientId: string }>((resolve, reject) => {
      let used = false;
      server.on('error', reject);
      server.on('request', (req, res) => {
        res.setHeader('Connection', 'close');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (used) { res.writeHead(410).end('回调已结束'); return; }
        used = true;
        try {
          check(req.method === 'GET' && req.socket.remoteAddress === '127.0.0.1' &&
            req.headersDistinct.host?.length === 1 && `http://${req.headers.host}` === origin &&
            req.url?.startsWith('/auth/callback?'), '回调地址无效');
          const allowed = (o: string) => o === issuer || o === origin;
          check((req.headers.origin === undefined || allowed(req.headers.origin)) &&
            (req.headers.referer === undefined || allowed(new URL(req.headers.referer).origin)), '回调来源无效');
          const url = new URL(text(req.url), origin);
          const q = url.searchParams;
          check(url.origin === origin && url.pathname === '/auth/callback' && !url.hash);
          const names = [...q.keys()];
          check(new Set(names).size === names.length, '回调参数重复');
          check(q.get('state') === state && (!q.has('iss') || q.get('iss') === issuer), '回调校验失败');
          check(!q.has('error'), '授权被拒绝');
          const clientId = issuedId(!previous || q.has('client_id') ? q.get('client_id') : requestedId);
          check(!previous || clientId === requestedId, '客户端标识发生变化');
          const code = text(q.get('code'));
          res.end('已收到授权回调，可以关闭此页面。');
          resolve({ code, clientId });
        } catch (e) {
          res.writeHead(400).end('授权回调无效');
          reject(safe(e));
        } finally { server.close(); }
      });
      server.listen({ host: '127.0.0.1', port: 0, signal: ac.signal }, () => {
        void (async () => {
          ac.signal.throwIfAborted();
          const addr = server.address();
          check(addr && typeof addr !== 'string', '无法启动本机监听');
          origin = `http://127.0.0.1:${addr.port}`;
          redirect = `${origin}/auth/callback`;
          const url = new URL('/api/accounts/authorize', issuer);
          url.search = new URLSearchParams({
            client_id: requestedId, ...(!previous && { agent_name_hint: 'Friend' }),
            ext_agent_host_id: opts.hostId, resource, response_type: 'code', scope,
            redirect_uri: redirect, state, nonce, code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          }).toString();
          await opts.open(url.href);
        })().catch(reject);
      });
    });
    ac.signal.throwIfAborted();
    return exchange({ grant_type: 'authorization_code', code: result.code, redirect_uri: redirect,
      code_verifier: verifier }, result.clientId, nonce, previous, opts.fetch ?? fetch, ac.signal);
  }
  try {
    opts.signal.addEventListener('abort', cancel, { once: true });
    if (opts.signal.aborted) cancel();
    return await Promise.race([stopped, run()]);
  } catch (e) { throw safe(ac.signal.aborted ? ac.signal.reason : e); }
  finally {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', cancel);
    server.close();
    server.closeAllConnections();
    ac.abort();
  }
}

export async function refreshChatGPT(grant: ChatGPTGrant, fetcher: typeof fetch = fetch): Promise<ChatGPTGrant> {
  try {
    check(grant.refreshToken, '没有可刷新的令牌');
    return await exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken },
      issuedId(grant.clientId), undefined, grant, fetcher, AbortSignal.timeout(30_000));
  } catch (e) { throw safe(e); }
}
export async function revokeChatGPT(grant: ChatGPTGrant, fetcher: typeof fetch = fetch): Promise<void> {
  try {
    check(grant.refreshToken, '没有可撤销的刷新令牌');
    const signal = AbortSignal.timeout(30_000);
    const uri = await endpoint(fetcher, signal, 'revocation_endpoint');
    const res = await request(fetcher, uri, signal, {
      client_id: issuedId(grant.clientId), token: grant.refreshToken, token_type_hint: 'refresh_token',
    });
    await res.body?.cancel();
  } catch (e) { throw safe(e); }
}
export function canUsePlan(grant: ChatGPTGrant): boolean {
  return grant.expiresAt > Date.now() && grant.scopes.includes('resource.invoke') &&
    grant.scopes.includes('chatgpt.tokens.use.direct');
}
