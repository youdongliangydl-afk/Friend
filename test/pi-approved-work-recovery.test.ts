import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';
import { stoppedChat, stoppedCount } from '../src/pi/renderer/stopped-chat';

async function waitFor(predicate: () => boolean) {
  const timeout = AbortSignal.timeout(20_000);
  while (!predicate()) await delay(10, undefined, { signal: timeout });
}

test('a real stop leaves only rejected input recoverable, including a revision edited in the Pi queue', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-stop-queue-')));
  const wrapper = join(root, 'local.mjs');
  const entry = new URL('../src/pi/worker.ts', import.meta.url);
  writeFileSync(wrapper, 'process.env.HOME = ' + JSON.stringify(root) + ';\n' +
    'await import(' + JSON.stringify(import.meta.resolve('tsx')) + ');\n' +
    'await import(' + JSON.stringify(entry.href) + ');');
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': hold\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1/chat/completions';
  const settings: Settings = {
    profiles: [{ id: 'test', model: 'sample', baseUrl, active: true, locked: false }],
    defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
  };
  const host = new PiHost(root, wrapper, {
    get: () => settings,
    model: () => ({ model: 'sample', baseUrl, apiKey: 'fixture-only' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id } = host.catalog.create(settings, { kind: 'chat' });
  for (const [i, remove] of [true, false].entries()) {
    host.send({ type: 'send', id, requestId: 'original' + i, text: '查看本轮状态', mode: 'steer' });
    await waitFor(() => requests.length > i);
    const requestId = 'later' + i;
    host.send({ type: 'send', id, requestId, text: '原文仅在队列', mode: 'followUp' });
    await host.queueEdit(id, requestId, remove ? 'remove' : 'edit', remove ? undefined : '最新文本', 1);
    host.stop(id);
    await waitFor(() => host.catalog.get(id).status === 'interrupted');
    const view = host.view(id);
    assert.equal(stoppedChat(view), true, view.session.error);
    assert.equal(stoppedCount(view.queue), remove ? '没有待发消息' : '1 条消息未发出');
    if (!remove) {
      assert.equal(view.queue[0].text, '最新文本');
      assert.equal(view.queue[0].revision, 2);
      const restore = {
        opId: 'restore-one', requestId, draft: '草稿', draftRevision: view.session.draftRevision ?? 0, queueRevision: 2,
      };
      assert.equal(host.restoreDraft(id, restore).draft, '草稿\n\n最新文本');
      assert.equal(host.restoreDraft(id, restore).draft, '草稿\n\n最新文本');
      assert.equal(stoppedCount(host.view(id).queue), '没有待发消息');
    }
  }
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests.join(''), /原文仅在队列|最新文本/);
});
