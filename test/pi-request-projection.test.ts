import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { SessionManager, type AgentSession } from '@earendil-works/pi-coding-agent';
import { connectSession, disposeSession, type BeforeStream, type ExtensionFactory } from '../src/pi/engine-session';
import { requestProjection } from '../src/pi/request-projection';

const config = { model: 'fixture', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1/chat/completions' };

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise Pi's real extension runner, clone, conversion and provider routing.
// A synthetic transport injected at our provider never reaches the network.
async function fixture(t: TestContext, project: Parameters<typeof requestProjection>[1], after?: ExtensionFactory) {
  const home = mkdtempSync(join(tmpdir(), 'friend-projection-'));
  const dir = join(home, 'transcript');
  mkdirSync(dir);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const received: string[] = [];
  let session: AgentSession;
  const projection = requestProjection(() => session, project);
  const beforeStream: BeforeStream = (context, options) => {
    const bound = projection.beforeStream(context, options);
    return {
      ...bound,
      fetch: async () => {
        received.push(JSON.stringify(context.messages));
        const choices = [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }];
        return new Response('data: ' + JSON.stringify({ id: 'test', model: 'fixture', choices }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    };
  };
  session = await connectSession(SessionManager.create(home, dir), config, [], () => 'fixture',
    [projection.extension, ...(after ? [after] : [])], undefined, false, undefined, 'auto', false, false,
    undefined, undefined, undefined, undefined, undefined, beforeStream);
  t.after(() => disposeSession(session));
  return { session, received, projection };
}

test('a projection exception cannot fall through to Pi’s original context and the next turn still runs', async t => {
  let fail = true;
  const { session, received } = await fixture(t, messages => {
    if (fail) throw Error('synthetic unavailable context');
    return { messages: messages.slice(-1) };
  });
  await session.prompt('private-old-turn');
  assert.deepEqual(received, []);
  assert.match(JSON.stringify(session.messages.at(-1)), /synthetic unavailable context/);
  fail = false;
  await session.prompt('next-turn');
  assert.equal(received.length, 1);
  assert.match(received[0], /next-turn/);
  assert.doesNotMatch(received[0], /private-old-turn/);
});

test('a simultaneous title call and a stale signal cannot consume the prepared turn', { timeout: 10000 }, async t => {
  const ready = gate();
  const release = gate();
  const { session, received, projection } = await fixture(t, messages => ({ messages }), pi => {
    pi.on('context_with_system', async () => { ready.resolve(); await release.promise; });
  });
  const run = session.prompt('active-turn');
  await ready.promise;
  try {
    assert.throws(() => projection.beforeStream(normalizeContext({ messages: [] }),
      { sessionId: session.sessionId, signal: new AbortController().signal }), /上下文已变化/);
    await session.modelRuntime.completeSimple(session.model!, {
      messages: [{ role: 'user', content: 'independent-title', timestamp: 2 }],
    });
    assert.equal(received.length, 1);
    assert.match(received[0], /independent-title/);
    assert.doesNotMatch(received[0], /active-turn/);
  } finally {
    release.resolve();
    await run;
  }
  assert.equal(received.length, 2);
  assert.match(received[1], /active-turn/);
  assert.doesNotMatch(received[1], /independent-title/);
});

test('an abort between extension and dispatch leaves no reusable context grant', { timeout: 10000 }, async t => {
  const ready = gate();
  const release = gate();
  const { session, received } = await fixture(t, messages => ({ messages }), pi => {
    pi.on('context_with_system', async () => { ready.resolve(); await release.promise; });
  });
  const run = session.prompt('stopped');
  await ready.promise;
  const aborted = session.abort();
  release.resolve();
  await Promise.all([aborted, run]);
  assert.deepEqual(received, []);
  await session.prompt('new-turn');
  assert.equal(received.length, 1);
  assert.match(received[0], /new-turn/);
});
