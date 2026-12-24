import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createBrowserSettings } from '../src/pi/browser-settings';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-pi-browser-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createBrowserSettings(root);
  return { root, store };
}

test('browser preferences persist, default to privacy, and validate option updates', (t) => {
  const { root, store } = fixture(t);
  assert.equal(store.agentEnabled(), true);
  assert.equal('history' in store.get(), false);
  assert.equal('retentionDays' in store.get().preferences, false);
  store.update({ agentEnabled: false, linkMode: 'internal' });
  assert.equal(store.agentEnabled(), false);
  assert.throws(() => store.update({ linkMode: 'file' as never }), /选项无效/);
  assert.throws(() => store.update({ retentionDays: 30 } as never), /选项无效/);
  const file = join(root, 'pi-settings', 'browser-settings.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /https?:|EXAMPLE_QUERY|EXAMPLE_FRAGMENT/);
  const restarted = createBrowserSettings(root);
  assert.deepEqual(restarted.get(), store.get());
});

test('browser tool exposure and authorization track live preference, including workers with old tools and confirmations', async (t) => {
  const { store } = fixture(t);
  const { DesktopActions } = await import('../src/pi/desktop-actions');
  type Dependencies = ConstructorParameters<typeof DesktopActions>;
  let resolve!: (allowed: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  let confirmations = 0;
  let opens = 0;
  let reads = 0;
  const host = {
    confirm: () => {
      confirmations++;
      return promise;
    },
  } as unknown as Dependencies[0];
  const browser = {
    target: () => 'https://example.com',
    open: async (_id: string, _url: string, guard?: () => void) => {
      guard?.();
      opens++;
    },
    snapshot: async () => {
      reads++;
      return 'fixture';
    },
  } as unknown as Dependencies[1];
  const actions = new DesktopActions(host, browser, store.agentEnabled);
  const session = { id: 's', kind: 'chat' } as import('../src/pi/shared').Session;
  const args = { url: 'https://example.com' };
  const signal = new AbortController().signal;
  assert.deepEqual(
    actions.tools(session).map((tool) => tool.name),
    ['browser_open', 'browser_read', 'browser_find', 'browser_fields', 'browser_fill', 'browser_click_link'],
  );
  assert.deepEqual(actions.tools({ ...session, kind: 'assistant' }), actions.tools(session));
  const running = actions.call(session, 'browser_open', args, signal);
  assert.equal(confirmations, 1);
  store.update({ agentEnabled: false });
  assert.deepEqual(actions.tools(session), []);
  resolve(true);
  await assert.rejects(running, /停用/);
  await assert.rejects(actions.call(session, 'browser_read', {}, signal), /停用/);
  assert.equal(confirmations, 1);
  assert.equal(opens, 0);
  assert.equal(reads, 0);
  store.update({ agentEnabled: true });
  assert.equal(await actions.call(session, 'browser_open', args, signal), 'fixture');
  assert.equal(confirmations, 2);
  assert.equal(opens, 1);
  assert.equal(reads, 1);
});
