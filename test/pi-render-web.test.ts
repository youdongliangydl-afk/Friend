import assert from 'node:assert/strict';
import { test } from 'node:test';

test('render policy allows only public HTTPS GET/HEAD resources without credentials', async () => {
  const policy = await import('../src/pi/interactive-browser');
  assert.equal(policy.isAllowedRenderRequest('https://example.com/page', 'GET'), true);
  assert.equal(policy.isAllowedRenderRequest('https://example.com/page', 'head'), true);
  assert.equal(policy.isAllowedRenderRequest('https://example.com/page', 'POST'), false);
  assert.equal(policy.isAllowedRenderRequest('https://example.com/page', 'PUT'), false);
  assert.equal(policy.isAllowedRenderRequest('http://example.com/page', 'GET'), false);
  for (const url of [
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'javascript:alert(1)',
    'about:blank',
    'blob:https://example.com/id',
    'ws://example.com/socket',
    'wss://example.com/socket',
    'chrome://version',
    'devtools://devtools/bundled/inspector.html',
    'https://user:pass@example.com/',
    'https://user@example.com/',
    'https://example.com/has space',
  ]) {
    assert.equal(policy.isAllowedRenderUrl(url), false, url);
    assert.equal(policy.isAllowedRenderRequest(url, 'GET'), false, url);
  }
  assert.equal(policy.isAllowedRenderUrl('https://example.com/page#section'), true);

  const origins = new Set(['https://example.com']);
  assert.equal(policy.isAllowedRenderFrame('https://example.com/frame', origins), true);
  assert.equal(policy.isAllowedRenderFrame('https://cdn.example.com/frame', origins), false);
  assert.equal(policy.isAllowedRenderFrame('https://example.com:8443/frame', origins), false);
  assert.equal(policy.isAllowedRenderFrame('http://example.com/frame', origins), false);
  assert.equal(policy.isAllowedRenderFrame('https://user:pass@example.com/frame', origins), false);

  assert.equal(policy.parseRenderUrl('https://example.com/page#part').href, 'https://example.com/page');
  assert.throws(() => policy.parseRenderUrl('http://example.com/'), /HTTPS/);
  assert.throws(() => policy.parseRenderUrl('file:///etc/passwd'), /只支持/);
  assert.throws(() => policy.parseRenderUrl('https://user:pass@example.com/'), /用户名|密码/);

  await assert.rejects(policy.assertRenderUrl('http://example.com/'), /HTTPS/);
  await assert.rejects(policy.assertRenderUrl('https://localhost/'), /本机|内网/);
  await assert.rejects(policy.assertRenderUrl('https://127.0.0.1/'), /本机|内网/);
  await assert.rejects(policy.assertRenderUrl('https://[::1]/'), /本机|内网/);
  await assert.rejects(policy.assertRenderUrl('https://192.168.1.1/'), /本机|内网/);
});

test('guarded page load times out and cancels without touching the network or retrying', async () => {
  const { loadPageGuarded } = await import('../src/pi/interactive-browser');
  const pending = () => new Promise<void>(() => {});
  let timedOutLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/slow',
      render: false,
      load: () => {
        timedOutLoads++;
        return pending();
      },
      currentUrl: () => '',
      isLoading: () => false,
      timeoutMs: 20,
      maxRetries: 2,
      retryDelayMs: 1,
    }),
    /页面加载超时/,
  );
  assert.equal(timedOutLoads, 1);

  const abortError = () => Object.assign(new Error('已取消'), { name: 'AbortError' });
  const controller = new AbortController();
  const guard = () => {
    if (controller.signal.aborted) throw abortError();
  };
  const abortTimer = setTimeout(() => controller.abort(), 20);
  let cancelledLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/slow',
      render: true,
      load: () => {
        cancelledLoads++;
        return pending();
      },
      currentUrl: () => '',
      isLoading: () => false,
      guard,
      timeoutMs: 5_000,
      maxRetries: 2,
      retryDelayMs: 200,
    }),
    (error: unknown) => (error as { name?: string }).name === 'AbortError',
  );
  clearTimeout(abortTimer);
  assert.equal(cancelledLoads, 1);

  let abortAfterFailure = false;
  let cancelledRetries = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/page',
      render: false,
      load: async () => {
        cancelledRetries++;
        abortAfterFailure = true;
        throw Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'ERR_CONNECTION_RESET' });
      },
      currentUrl: () => '',
      isLoading: () => false,
      guard: () => {
        if (abortAfterFailure) throw abortError();
      },
      maxRetries: 2,
      retryDelayMs: 1,
    }),
    (error: unknown) => (error as { name?: string }).name === 'AbortError',
  );
  assert.equal(cancelledRetries, 1);
});

test('guarded page load retries bounded transient failures for safe read-only GET only', async () => {
  const { isRetryableLoadError, isSafeReadOnlyRetryUrl, loadPageGuarded } = await import(
    '../src/pi/interactive-browser'
  );
  const transient = (code: string) => Object.assign(new Error(`net::${code}`), { code });

  let recoveredLoads = 0;
  await loadPageGuarded({
    url: 'https://example.com/page',
    render: false,
    load: async () => {
      recoveredLoads++;
      if (recoveredLoads < 3) throw transient('ERR_CONNECTION_RESET');
    },
    currentUrl: () => 'about:blank',
    isLoading: () => false,
    maxRetries: 2,
    retryDelayMs: 1,
  });
  assert.equal(recoveredLoads, 3);

  let exhaustedLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/page',
      render: true,
      load: async () => {
        exhaustedLoads++;
        throw transient('ERR_TIMED_OUT');
      },
      currentUrl: () => '',
      isLoading: () => false,
      maxRetries: 1,
      retryDelayMs: 1,
    }),
    /ERR_TIMED_OUT/,
  );
  assert.equal(exhaustedLoads, 2);

  let nonTransientLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/page',
      render: true,
      load: async () => {
        nonTransientLoads++;
        throw transient('ERR_CERT_AUTHORITY_INVALID');
      },
      currentUrl: () => '',
      isLoading: () => false,
      maxRetries: 2,
      retryDelayMs: 1,
    }),
    /ERR_CERT_AUTHORITY_INVALID/,
  );
  assert.equal(nonTransientLoads, 1);

  let alreadyNavigatedLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'https://example.com/page',
      render: false,
      load: async () => {
        alreadyNavigatedLoads++;
        throw transient('ERR_CONNECTION_REFUSED');
      },
      currentUrl: () => 'https://example.com/page',
      isLoading: () => false,
      maxRetries: 2,
      retryDelayMs: 1,
    }),
    /ERR_CONNECTION_REFUSED/,
  );
  assert.equal(alreadyNavigatedLoads, 1);

  let insecureRenderLoads = 0;
  await assert.rejects(
    loadPageGuarded({
      url: 'http://example.com/insecure',
      render: true,
      load: async () => {
        insecureRenderLoads++;
        throw transient('ERR_CONNECTION_RESET');
      },
      currentUrl: () => '',
      isLoading: () => false,
      maxRetries: 2,
      retryDelayMs: 1,
    }),
    /ERR_CONNECTION_RESET/,
  );
  assert.equal(insecureRenderLoads, 1);

  assert.equal(isRetryableLoadError(transient('ERR_NAME_NOT_RESOLVED')), true);
  assert.equal(isRetryableLoadError(transient('ERR_ABORTED')), false);
  assert.equal(isRetryableLoadError(Object.assign(new Error('x'), { name: 'AbortError' })), false);
  assert.equal(isSafeReadOnlyRetryUrl('https://example.com/page', true), true);
  assert.equal(isSafeReadOnlyRetryUrl('http://example.com/page', true), false);
  assert.equal(isSafeReadOnlyRetryUrl('https://user:pass@example.com/', false), false);
  assert.equal(isSafeReadOnlyRetryUrl('file:///etc/passwd', false), false);
});

test('browser_open exposes render as an optional boolean and preserves existing required fields', async () => {
  const { interactiveBrowserTools } = await import('../src/pi/interactive-browser');
  const tool = interactiveBrowserTools.find((entry) => entry.name === 'browser_open');
  assert.ok(tool);
  const schema = tool.schema as unknown as {
    properties: Record<string, { type?: string; default?: unknown }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  assert.equal(schema.properties.url?.type, 'string');
  assert.equal(schema.properties.render?.type, 'boolean');
  assert.equal(schema.properties.render?.default, false);
  assert.deepEqual(schema.required, ['url']);
  assert.equal(schema.additionalProperties, false);
});

test('desktop browser_open forwards render, defaults to false, and keeps settings, approval and guard checks', async () => {
  const { DesktopActions } = await import('../src/pi/desktop-actions');
  type Dependencies = ConstructorParameters<typeof DesktopActions>;
  let allowed = true;
  let confirmations = 0;
  let reads = 0;
  let browserEnabled = true;
  const opens: unknown[][] = [];
  const snapshot = {
    url: 'https://example.com/',
    finalUrl: 'https://example.com/',
    rendered: true,
    truncated: false,
    title: 'Example',
    text: 'rendered fixture',
    links: [],
  };
  const host = {
    confirm: async () => {
      confirmations++;
      return allowed;
    },
  } as unknown as Dependencies[0];
  const browser = {
    target: () => 'https://example.com/',
    open: async (...args: unknown[]) => {
      opens.push(args);
      const guard = args[2] as (() => void) | undefined;
      guard?.();
    },
    snapshot: async () => {
      reads++;
      return snapshot;
    },
  } as unknown as Dependencies[1];
  const actions = new DesktopActions(host, browser, () => browserEnabled);
  const session = { id: 's', kind: 'chat' } as import('../src/pi/shared').Session;
  const signal = new AbortController().signal;

  assert.deepEqual(
    await actions.call(session, 'browser_open', { url: 'https://example.com/', render: true }, signal),
    snapshot,
  );
  assert.equal(opens.length, 1);
  assert.equal(opens[0]?.[0], 's');
  assert.equal(opens[0]?.[1], 'https://example.com/');
  assert.equal(typeof opens[0]?.[2], 'function');
  assert.equal(opens[0]?.[3], true);
  assert.equal(confirmations, 1);
  assert.equal(reads, 1);

  await actions.call(session, 'browser_open', { url: 'https://example.com/' }, signal);
  assert.equal(opens[1]?.[3], false);

  confirmations = 0;
  await assert.rejects(
    actions.call(session, 'browser_open', { url: 'https://example.com/', render: 'true' }, signal),
    /render 参数无效/,
  );
  assert.equal(confirmations, 0);
  await assert.rejects(
    actions.call(session, 'browser_open', { url: 'http://example.com/', render: true }, signal),
    /HTTPS/,
  );
  await assert.rejects(
    actions.call(session, 'browser_open', { url: 'file:///etc/passwd', render: true }, signal),
    /只支持/,
  );
  assert.equal(confirmations, 0);

  allowed = false;
  const beforeDenied = opens.length;
  await assert.rejects(
    actions.call(session, 'browser_open', { url: 'https://example.com/', render: true }, signal),
    /用户拒绝/,
  );
  assert.equal(opens.length, beforeDenied);

  allowed = true;
  browserEnabled = false;
  confirmations = 0;
  await assert.rejects(
    actions.call(session, 'browser_open', { url: 'https://example.com/', render: true }, signal),
    /停用/,
  );
  assert.equal(confirmations, 0);
  assert.equal(opens.length, beforeDenied);

  browserEnabled = true;
  const switchingActions = new DesktopActions(
    host,
    browser,
    () => true,
    () => true,
  );
  confirmations = 0;
  await assert.rejects(
    switchingActions.call(session, 'browser_open', { url: 'https://example.com/', render: true }, signal),
    /切换/,
  );
  assert.equal(confirmations, 0);

  const controller = new AbortController();
  const abortingBrowser = {
    target: () => 'https://example.com/',
    open: async (_id: string, _url: string, guard?: () => void) => {
      controller.abort();
      guard?.();
    },
    snapshot: async () => {
      throw new Error('不应读取已取消的页面');
    },
  } as unknown as Dependencies[1];
  const abortingActions = new DesktopActions(host, abortingBrowser);
  await assert.rejects(
    abortingActions.call(
      session,
      'browser_open',
      { url: 'https://example.com/', render: true },
      controller.signal,
    ),
    (error: unknown) => (error as { name?: string }).name === 'AbortError',
  );

  const failingBrowser = {
    target: () => 'https://example.com/',
    open: async () => {
      throw new Error('动态页面渲染超时');
    },
    snapshot: async () => {
      throw new Error('不应读取失败的页面');
    },
  } as unknown as Dependencies[1];
  const failingActions = new DesktopActions(host, failingBrowser);
  await assert.rejects(
    failingActions.call(session, 'browser_open', { url: 'https://example.com/', render: true }, signal),
    /渲染超时/,
  );
});
