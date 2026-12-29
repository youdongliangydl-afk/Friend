import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'friend-live-context-'));
  const workspace = join(home, 'workspace');
  const dataDir = join(home, 'sessions');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'large.txt'), 'Retained tool result: PDF and CSV.\n'.repeat(440));
  writeFileSync(join(workspace, 'small.txt'), 'second tool receipt');
  const responses = [];
  const requests = [];
  const children = new Set();
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const action = responses.shift();
    if (!action) return res.writeHead(400).end('Unexpected model request');
    await action.hold;
    if (action.status) {
      return res.writeHead(action.status, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: { message: action.error ?? 'Server unavailable' } }),
      );
    }
    const id = 'call_fixture_' + requests.length;
    const chunk = (choices, usage) => {
      res.write('data: ' + JSON.stringify({ id, model: body.model, choices, usage }) + '\n\n');
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk([{
      index: 0,
      delta: action.tool
        ? {
            role: 'assistant',
            tool_calls: [{
              id, index: 0, type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: action.tool }) },
            }],
          }
        : { role: 'assistant', content: action.text },
      finish_reason: null,
    }]);
    chunk([{ index: 0, delta: {}, finish_reason: action.tool ? 'tool_calls' : 'stop' }]);
    if (action.tokens) chunk([], { prompt_tokens: action.tokens, completion_tokens: 50, total_tokens: action.tokens + 50 });
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await Promise.all([...children].map(async (child) => {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  function start(options = {}) {
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: { HOME: home, PATH: process.env.PATH },
    });
    children.add(child);
    child.on('exit', () => children.delete(child));
    const events = [];
    child.on('message', (event) => events.push(event));
    const send = (cmd) => child.send(cmd);
    send({
      type: 'init', workspace, dataDir, id: 'live-context-test', kind: 'task',
      web: { provider: 'duckduckgo' },
      config: {
        model: 'fixture', apiKey: 'fixture-key', contextWindow: 16384, maxOutputTokens: 1024,
        baseUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
      },
      compactionThreshold: 75,
      ...options,
    });
    async function wait(predicate, after = 0) {
      const signal = AbortSignal.timeout(12000);
      while (true) {
        const fatal = events.find((event) => event.type === 'fatal');
        if (fatal) throw Error(fatal.error);
        const match = events.find((event, index) => index >= after && predicate(event));
        if (match) return match;
        if (child.exitCode !== null) throw Error('Worker exited before expected event');
        await once(child, 'message', { signal });
      }
    }
    function prompt(id, text, context, mode = 'steer', recall) {
      send({ type: 'send', id, text, mode, context, recall });
    }
    async function close() {
      const exit = once(child, 'exit');
      send({ type: 'close' });
      await exit;
    }
    return { close, events, prompt, send, wait };
  }
  async function awaitRequest(index) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (requests[index]) return requests[index];
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw Error(`Fixture did not receive request ${index + 1}`);
  }
  return { home, requests, responses, start, awaitRequest };
}

const requestText = (body) => JSON.stringify(body.messages);
const factsIn = (body) => requestText(body).match(/live-fact-[a-z]+/g) ?? [];
const transcript = (file) => readFileSync(file, 'utf8').trimEnd().split('\n').map((row) => JSON.parse(row));
const settled = (event) => event.type === 'settled';
const ready = (event) => event.type === 'ready';

test('active task facts survive Pi threshold compaction and SDK retry without entering persisted history', async (t) => {
  const { home, requests, responses, start } = await fixture(t);
  const worker = start();
  const { file, piSessionId } = await worker.wait(ready);
  responses.push(
    { tool: 'large.txt', tokens: 13200 },
    { text: 'Pi compacted this task' },
    { status: 503 },
    { tool: 'small.txt' },
    { text: 'PDF verification complete' },
  );
  const original = 'Original PDF request entry';
  worker.prompt('original', original, 'live-fact-selection', 'steer', 'live-fact-recall');
  const result = await worker.wait(settled);
  assert.ifError(result.error);
  assert.equal(result.autoCompacted, true);
  assert.equal(requests.length, 5);
  const facts = ['live-fact-selection', 'live-fact-recall'];
  assert.deepEqual(requests.map(factsIn), [facts, [], facts, facts, facts]);
  assert.match(requestText(requests[1]), /Original Request/);
  for (const body of requests.slice(2)) {
    const text = requestText(body);
    assert.match(text, /Pi compacted this task/);
    assert.doesNotMatch(text, new RegExp(original));
    assert.match(text, /Retained tool result/);
  }
  assert.match(requestText(requests.at(-1)), /second tool receipt/);
  assert.equal(worker.events.filter((e) => e.type === 'retry').length, 1);
  const history = transcript(file);
  const originalIndex = history.findIndex((e) => e.message?.role === 'user');
  const compaction = history.find((e) => e.type === 'compaction');
  assert.ok(compaction, 'Pi must persist a compaction entry');
  assert.ok(originalIndex >= 0 && originalIndex < history.findIndex((e) => e.id === compaction.firstKeptEntryId));
  assert.doesNotMatch(JSON.stringify(history), /live-fact-|friend_task_facts/);
  assert.doesNotMatch(JSON.stringify(worker.events), /live-fact-/);

  responses.push({ text: 'new turn' }, { text: 'reopened turn' }, { text: 'forked turn' });
  const afterFirstTurn = worker.events.length;
  worker.prompt('fresh', 'Follow-up for another task');
  assert.ifError((await worker.wait(settled, afterFirstTurn)).error);
  const forkDir = join(home, 'fork');
  worker.send({ type: 'fork', id: 'fork', targetDir: forkDir });
  const forked = await worker.wait((e) => e.type === 'forked');
  assert.doesNotMatch(readFileSync(forked.file, 'utf8'), /live-fact-|friend_task_facts/);
  await worker.close();
  const reopened = start({ file, piSessionId });
  await reopened.wait(ready);
  reopened.prompt('reopen', 'Fresh input after reopening');
  assert.ifError((await reopened.wait(settled)).error);
  const branch = start({ file: forked.file, piSessionId: forked.piSessionId, dataDir: forkDir });
  await branch.wait(ready);
  branch.prompt('branch', 'Fresh input in the fork');
  assert.ifError((await branch.wait(settled)).error);
  assert.deepEqual(requests.slice(5).map(factsIn), [[], [], []]);
});

test('a same-text steer queued during compaction keeps the already selected follow-up facts separate', async (t) => {
  const { awaitRequest, requests, responses, start } = await fixture(t);
  const initial = Promise.withResolvers();
  const compaction = Promise.withResolvers();
  const worker = start();
  await worker.wait(ready);
  responses.push(
    { text: 'Output before compaction. '.repeat(580), tokens: 13200, hold: initial.promise },
    { text: 'Queued-turn checkpoint', hold: compaction.promise },
    { text: 'follow-up accepted' },
    { text: 'steer accepted' },
  );
  worker.prompt('first', 'Initial input before waiting', 'live-fact-original');
  await awaitRequest(0);
  worker.prompt('follow', 'Duplicate user input', 'live-fact-follow', 'followUp');
  await worker.wait((e) => e.type === 'ack' && e.id === 'follow' && e.status === 'queued');
  initial.resolve();
  await awaitRequest(1);
  assert.match(requestText(requests[1]), /conversation to summarize|Original Request/);
  worker.prompt('steer', 'Duplicate user input', 'live-fact-steer');
  await worker.wait((e) => e.type === 'ack' && e.id === 'steer' && e.status === 'queued');
  compaction.resolve();
  assert.ifError((await worker.wait(settled)).error);
  assert.deepEqual(requests.map(factsIn), [['live-fact-original'], [], ['live-fact-follow'], ['live-fact-steer']]);
  assert.deepEqual(
    worker.events.filter((e) => e.type === 'ack' && e.status === 'consumed').map((e) => e.id),
    ['first', 'follow', 'steer'],
  );
});

test('Pi overflow recovery reprojects the active facts and a different task receives only its own', async (t) => {
  const { requests, responses, start } = await fixture(t);
  const worker = start();
  const otherTask = start({ id: 'different-task' });
  const { file } = await worker.wait(ready);
  await otherTask.wait(ready);
  responses.push(
    { tool: 'large.txt', tokens: 4000 },
    { status: 400, error: "Input length exceeds model's maximum context length (16384)." },
    { text: 'Pi overflow checkpoint' },
    { text: 'Recovered after overflow' },
    { text: 'Other task complete' },
  );
  const original = 'Check the current export';
  worker.prompt('original', original, 'live-fact-overflow');
  const recovered = await worker.wait(settled);
  assert.ifError(recovered.error);
  assert.equal(recovered.autoCompacted, true);
  const history = transcript(file);
  const entry = history.find((e) => e.customType === 'forest-compaction');
  assert.equal(entry?.data.reason, 'overflow');
  assert.match(requestText(requests[3]), /Pi overflow checkpoint/);
  assert.doesNotMatch(requestText(requests[3]), new RegExp(original));
  otherTask.prompt('independent', original, 'live-fact-independent');
  assert.ifError((await otherTask.wait(settled)).error);
  assert.deepEqual(requests.map(factsIn), [
    ['live-fact-overflow'], ['live-fact-overflow'], [], ['live-fact-overflow'], ['live-fact-independent'],
  ]);
});

test('editing a queued request during compaction cannot attach the edit’s recall to the old input', async (t) => {
  const { awaitRequest, requests, responses, start } = await fixture(t);
  const initial = Promise.withResolvers();
  const compaction = Promise.withResolvers();
  const worker = start();
  await worker.wait(ready);
  responses.push(
    { text: 'Output before compaction. '.repeat(580), tokens: 13200, hold: initial.promise },
    { text: 'Checkpoint before queued edit', hold: compaction.promise },
    { text: 'Selected input response' },
    { text: 'Edited input response' },
  );
  worker.prompt('first', 'Initial input before waiting');
  await awaitRequest(0);
  worker.prompt('follow', 'Original follow-up input', undefined, 'followUp', 'live-fact-unedited');
  await worker.wait((e) => e.type === 'ack' && e.id === 'follow' && e.status === 'queued');
  initial.resolve();
  await awaitRequest(1);
  worker.send({
    type: 'queueEdit', editId: 'edit', op: 'edit', requestId: 'follow',
    text: 'Edited follow-up input', recall: 'live-fact-edited',
  });
  const edited = await worker.wait((e) => e.type === 'queueEdited' && e.id === 'edit');
  assert.equal(edited.ok, true);
  compaction.resolve();
  assert.ifError((await worker.wait(settled)).error);
  assert.match(requestText(requests[2]), /Original follow-up input/);
  assert.match(requestText(requests[3]), /Edited follow-up input/);
  assert.deepEqual(requests.map(factsIn), [[], [], [], ['live-fact-edited']]);
});

test('a selected follow-up keeps its receipt and tool scope across later duplicate queue heads', async t => {
  const { awaitRequest, requests, responses, start } = await fixture(t);
  const initial = Promise.withResolvers();
  const compaction = Promise.withResolvers();
  t.after(() => { initial.resolve(); compaction.resolve(); });
  const worker = start();
  const { file } = await worker.wait(ready);
  responses.push(
    { text: 'Output before compaction. '.repeat(580), tokens: 13200, hold: initial.promise },
    { text: 'Checkpoint for queued duplicates', hold: compaction.promise },
    ...Array.from({ length: 5 }, () => ({ text: 'ok' })),
  );
  const text = '/skill:unknown literal text\nSame input, including whitespace.  ';
  const enqueue = async (id, mode, noTerminal = false) => {
    worker.send({
      type: 'send', id, text, mode, noTerminal, inputRevision: 1, inputOperation: 'op-' + id,
      context: 'live-fact-' + id,
    });
    await worker.wait(e => e.type === 'ack' && e.id === id && e.status === 'queued');
  };
  worker.prompt('initial', 'Initial input before waiting');
  await awaitRequest(0);
  await enqueue('selected', 'followUp', true);
  await enqueue('pending', 'followUp');
  initial.resolve();
  await awaitRequest(1);
  await enqueue('first', 'steer');
  await enqueue('last', 'followUp');
  await enqueue('second', 'steer', true);
  compaction.resolve();
  assert.ifError((await worker.wait(settled)).error);
  const order = ['selected', 'first', 'second', 'pending', 'last'];
  const turns = requests.slice(2);
  assert.deepEqual(turns.map(factsIn), order.map(id => ['live-fact-' + id]));
  assert.deepEqual(turns.map(r => r.tools.some(t => t.function.name === 'run_shell')),
    [false, true, false, true, true]);
  const rows = transcript(file).filter(e => e.message?.role === 'user').slice(1);
  assert.deepEqual(rows.map(row => row.message.forestInput.requestId), order);
  assert.deepEqual(rows.map(row => row.message.content), order.map(() => [{ type: 'text', text }]));
  assert.deepEqual(worker.events.filter(e => e.type === 'ack' && e.status === 'consumed').slice(1)
    .map(e => [e.id, e.inputOperation, e.entryId]), order.map((id, i) => [id, 'op-' + id, rows[i].id]));
  assert.doesNotMatch(JSON.stringify(requests), /forestInput|op-selected|op-pending/);
  assert.doesNotMatch(readFileSync(file, 'utf8') + JSON.stringify(worker.events), /live-fact-/);
});
