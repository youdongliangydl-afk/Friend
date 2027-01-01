import { createRequire } from 'node:module';
import type { EnvHttpProxyAgent } from 'undici';
import { normalizeModelProxy } from './model-proxy-url';

const bypass = 'localhost,127.0.0.1,::1';

/** Whether undici's noProxy configuration sends this hostname directly. */
export function modelProxyBypasses(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
}
let cachedProxy = '';
let cachedDispatcher: EnvHttpProxyAgent | undefined;

function dispatcherFor(proxy: string) {
  if (cachedDispatcher && cachedProxy === proxy) return cachedDispatcher;
  // Keep proxy creation synchronous. Direct model calls need no external HTTP stack.
  const load = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  const { EnvHttpProxyAgent } = load('undici') as typeof import('undici');
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxy,
    httpsProxy: proxy,
    noProxy: bypass,
  });
  cachedProxy = proxy;
  cachedDispatcher = dispatcher;
  return dispatcher;
}

/** Wrap a fetch implementation so only this model operation goes through the configured proxy.
 * Loopback model hosts stay direct via noProxy (including local models with an unreachable proxy). */
export function withModelProxy<T extends typeof fetch>(proxy: string | undefined, fetcher: T): T {
  const value = normalizeModelProxy(proxy ?? '');
  if (!value) return fetcher;
  const dispatcher = dispatcherFor(value);
  return ((input: Parameters<T>[0], init?: Parameters<T>[1]) =>
    fetcher(input, { ...(init as object), dispatcher } as Parameters<T>[1])) as T;
}
