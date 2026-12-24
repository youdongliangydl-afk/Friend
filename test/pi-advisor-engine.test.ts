import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { AdvisorConfig, FromWorker, ToWorker } from '../src/pi/wire';

type Init = Extract<ToWorker, { type: 'init' }>;
type AdvisorEvent = Extract<FromWorker, { type: 'advisor' }>;
type Call = { name: string; args: object };
type Action =
  | string
  | {
      text: string;
      thinking?: string;
      hold?: boolean;
    }
  | { calls: Call[] }
  | { httpError: number };
type Body = { model: string; messages: unknown[]; tools?: { function: { name: string } }[] };
type Recorded = { body: Body; auth?: string; closed: boolean };
const primaryKey = 'primary-private-fixture-key';
const advisorKey = 'advisor-private-fixture-key';
const compressionKey = 'compression-private-fixture-key';
const clear = '{"status":"clear"}';
const advice = (text: string) => JSON.stringify({ status: 'advice', advice: text });
const consult = (question: string): Action => ({ calls: [{ name: 'consult_advisor', args: { question } }] });
const toolNames = (request: Recorded) => request.body.tools?.map((tool) => tool.function.name) ?? [];

async function until(predicate: () => unknown, timeout = 15000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < end, 'expected fixture event did not arrive');
    await delay(10);
  }
}

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'friend-pi-advisor-'));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'one.txt'), 'first-tool-evidence');
  writeFileSync(join(workspace, 'two.txt'), 'second-tool-evidence');
  const actions: { main: Action[]; advisor: Action[] } = { main: [], advisor: [] };
  const requests: { main: Recorded[]; advisor: Recorded[] } = { main: [], advisor: [] };
  const server = createServer(async (req, res) => {
    const endpoint =
      req.url === '/main/v1/chat/completions'
        ? 'main'
        : req.url === '/advisor/v1/chat/completions'
          ? 'advisor'
          : undefined;
    if (!endpoint) return void res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: Body = JSON.parse(raw);
    const record: Recorded = { body, auth: req.headers.authorization, closed: false };
    requests[endpoint].push(record);
    res.on('close', () => {
      record.closed = true;
    });
    const action = actions[endpoint].shift() ?? (endpoint === 'main' ? 'unexpected-primary-response' : clear);
    if (typeof action === 'object' && 'httpError' in action) {
      res.writeHead(action.httpError, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ error: { message: 'fixture error ' + advisorKey } }));
    }
    const chunk = (delta: object, finish_reason: string | null = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'fixture-' + endpoint + '-' + requests[endpoint].length,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (typeof action === 'object' && 'calls' in action) {
      chunk({
        role: 'assistant',
        tool_calls: action.calls.map((call, index) => ({
          id: `${endpoint}_${requests[endpoint].length}_${index}`,
          index,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      });
      chunk({}, 'tool_calls');
    } else {
      const response = typeof action === 'string' ? { text: action } : action;
      if (response.thinking) chunk({ role: 'assistant', reasoning_content: response.thinking });
      chunk({ role: 'assistant', content: response.text });
      if (response.hold) return;
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const config = {
    baseUrl: baseUrl + '/main/v1/chat/completions',
    model: 'main-fixture',
    apiKey: primaryKey,
  };
  const advisorModel = {
    baseUrl: baseUrl + '/advisor/v1/chat/completions',
    model: 'advisor-fixture',
    apiKey: advisorKey,
    supportsImages: false,
  };
  const advisor = (mode: AdvisorConfig['mode'], interval = 1): AdvisorConfig => ({
    mode,
    interval,
    timeoutSeconds: 5,
    config: advisorModel,
  });
  const workers = new Set<ReturnType<typeof fork>>();
  let number = 0;
  t.after(async () => {
    await Promise.all(
      [...workers].map(async (child) => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
      }),
    );
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });

  function start(options: Partial<Init> = {}) {
    const dataDir = options.dataDir ?? join(home, 'session-' + ++number);
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: { HOME: home, PATH: process.env.PATH },
    });
    workers.add(child);
    child.on('exit', () => workers.delete(child));
    const events: FromWorker[] = [];
    child.on('message', (event: FromWorker) => events.push(event));
    const send = (cmd: ToWorker) => child.send(cmd);
    send({
      type: 'init',
      id: 'fixture',
      workspace,
      dataDir,
      kind: 'chat',
      config,
      web: { provider: 'duckduckgo' },
      ...options,
    });
    let cursor = 0;
    async function wait<K extends FromWorker['type']>(
      type: K,
      predicate?: (event: Extract<FromWorker, { type: K }>) => boolean,
    ) {
      const signal = AbortSignal.timeout(20000);
      for (;;) {
        while (cursor < events.length) {
          const event = events[cursor++];
          if (event.type === 'fatal') throw Error(event.error);
          if (event.type === type) {
            const matched = event as Extract<FromWorker, { type: K }>;
            if (!predicate || predicate(matched)) return matched;
          }
        }
        assert.equal(child.exitCode, null, 'worker exited prematurely');
        await once(child, 'message', { signal });
      }
    }
    const prompt = (text: string, id = text) => send({ type: 'send', text, id, mode: 'steer' });
    const reviews = () => events.filter((event): event is AdvisorEvent => event.type === 'advisor');
    const close = async () => {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      send({ type: 'close' });
      await exited;
    };
    return { child, dataDir, events, send, wait, prompt, reviews, close };
  }
  return { start, actions, requests, advisor, advisorModel, config };
}

test('demand uses the configured independent tool-free advisor and its complete public transcript', async (t) => {
  const { start, actions, requests, advisor, config } = await fixture(t);
  const system = 'main-hidden-system-marker';
  const w = start({ advisor: advisor('demand'), system, compression: { ...config, apiKey: compressionKey } });
  const ready = await w.wait('ready');
  assert.ok(ready.tools.includes('consult_advisor'));
  actions.main.push({ text: 'old-public-assistant-text', thinking: 'private-thinking-marker' });
  w.prompt('old-user-request-marker');
  await w.wait('settled');
  assert.equal(requests.advisor.length, 0, 'demand is initiated only by the main model');
  assert.match(readFileSync(ready.file, 'utf8'), /private-thinking-marker/);
  assert.match(JSON.stringify(requests.main[0].body.messages), /main-hidden-system-marker/);
  // The advisor must also see messages older than a recently retained dialogue window.
  for (let index = 0; index < 12; index++) {
    actions.main.push('history response ' + index);
    w.prompt('history user ' + index);
    await w.wait('settled');
  }

  actions.main.push(
    { calls: [{ name: 'read', args: { path: 'one.txt' } }] },
    consult('review this concrete concern ' + compressionKey),
    'corrected primary response',
  );
  actions.advisor.push(advice('verify the evidence before concluding ' + advisorKey));
  w.send({
    type: 'send',
    id: 'demand-turn',
    mode: 'steer',
    text: 'new-user-request ' + primaryKey,
    context: 'private-task-context-marker',
    images: [
      {
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
      },
    ],
  });
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.advisor.length, 1);
  const review = requests.advisor[0];
  assert.equal(review.body.model, 'advisor-fixture');
  assert.equal(review.auth, 'Bearer ' + advisorKey);
  assert.deepEqual(toolNames(review), []);
  assert.ok(
    requests.main.every(
      (request) => request.body.model === 'main-fixture' && request.auth === 'Bearer ' + primaryKey,
    ),
  );
  const transcript = JSON.stringify(review.body.messages);
  for (const marker of [
    'old-user-request-marker',
    'old-public-assistant-text',
    'new-user-request',
    'first-tool-evidence',
    'review this concrete concern',
    'consult_advisor',
  ])
    assert.ok(transcript.includes(marker), `advisor missed ${marker}`);
  assert.doesNotMatch(
    transcript,
    /main-hidden-system-marker|private-thinking-marker|private-task-context-marker|image_url|iVBORw0KGgo/,
  );
  assert.match(JSON.stringify(requests.main.at(-1)!.body.messages), /private-task-context-marker/);
  for (const secret of [primaryKey, advisorKey, compressionKey]) assert.ok(!transcript.includes(secret));
  assert.match(transcript, /图片未提供/);
  assert.match(JSON.stringify(requests.main.at(-1)!.body.messages), /verify the evidence before concluding/);
  assert.doesNotMatch(JSON.stringify(requests.main.at(-1)!.body.messages), /advisor-private-fixture-key/);
  assert.doesNotMatch(readFileSync(ready.file, 'utf8'), /advisor-private-fixture-key/);
  assert.deepEqual(
    w.reviews().map((event) => event.status),
    ['running', 'advice'],
  );
  const user = w.events.find(
    (event) => event.type === 'ack' && event.status === 'consumed' && event.id === 'demand-turn',
  );
  assert.ok(user?.type === 'ack');
  assert.ok(w.reviews().every((event) => event.userEntryId === user.entryId));
});

test('steps counts model responses rather than tool calls, reviews after the complete batch, and resets on user input', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: advisor('steps', 2) });
  const ready = await w.wait('ready');
  assert.ok(!ready.tools.includes('consult_advisor'));
  actions.main.push(
    {
      calls: [
        { name: 'read', args: { path: 'one.txt' } },
        { name: 'read', args: { path: 'two.txt' } },
      ],
    },
    { calls: [{ name: 'read', args: { path: 'two.txt' } }] },
    'corrected result',
  );
  actions.advisor.push(advice('validate that both input files are included'));
  w.prompt('read everything');
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.main.length, 3);
  assert.equal(requests.advisor.length, 1);
  assert.doesNotMatch(JSON.stringify(requests.main[1].body.messages), /validate that both/);
  assert.match(JSON.stringify(requests.main[2].body.messages), /validate that both input files are included/);
  const review = JSON.stringify(requests.advisor[0].body.messages);
  assert.match(review, /first-tool-evidence/);
  assert.match(review, /second-tool-evidence/);
  assert.deepEqual(toolNames(requests.advisor[0]), []);
  assert.ok(requests.main.every((request) => !toolNames(request).includes('consult_advisor')));
  const transcript = readFileSync(ready.file, 'utf8');
  assert.match(transcript, /"type":"custom_message".*"customType":"forest_advisor".*"display":false/);

  actions.main.push('new single-response turn');
  w.prompt('new task');
  await w.wait('settled');
  assert.equal(requests.advisor.length, 1, 'the preceding user turn cannot count toward this one');
});

test('a terminal advice gets one native corrective continuation and clear does not create another response', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: advisor('steps') });
  await w.wait('ready');
  actions.main.push('incomplete answer', 'one corrected answer', 'unreviewed new turn');
  actions.advisor.push(advice('include the missing verification'), clear);
  w.prompt('solve it');
  await w.wait('settled');
  assert.equal(requests.main.length, 2);
  assert.equal(requests.advisor.length, 1);
  assert.match(JSON.stringify(requests.main[1].body.messages), /include the missing verification/);
  w.prompt('a different problem');
  await w.wait('settled');
  assert.equal(requests.advisor.length, 2);
  assert.equal(requests.main.length, 3);
  assert.deepEqual(
    w.reviews().map((event) => event.status),
    ['running', 'advice', 'running', 'clear'],
  );
});

test('timer review runs concurrently during a pending tool batch, then advice follows both tool results', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: advisor('timer', 10) });
  const ready = await w.wait('ready');
  assert.ok(!ready.tools.includes('consult_advisor'));
  actions.main.push(
    {
      calls: [
        { name: 'ask_user', args: { question: 'first choice' } },
        { name: 'ask_user', args: { question: 'second choice' } },
      ],
    },
    'finished after both responses',
  );
  actions.advisor.push(advice('ensure both questions are answered before deciding'));
  w.prompt('understand my two preferences');
  const first = (await w.wait('request')).request;
  await w.wait('advisor', (event) => event.status === 'advice');
  assert.equal(
    requests.main.length,
    1,
    'review cannot interrupt the waiting tool or launch a parallel primary response',
  );
  assert.equal(requests.advisor.length, 1);
  const review = JSON.stringify(requests.advisor[0].body.messages);
  assert.match(review, /first choice/);
  assert.match(review, /second choice/);
  w.send({ type: 'answer', id: first.id, value: 'first-user-choice' });
  const second = (await w.wait('request')).request;
  assert.equal(second.title, 'second choice');
  w.send({ type: 'answer', id: second.id, value: 'second-user-choice' });
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.main.length, 2);
  const next = JSON.stringify(requests.main[1].body.messages);
  assert.match(next, /first-user-choice/);
  assert.match(next, /second-user-choice/);
  assert.match(next, /ensure both questions are answered/);
  assert.ok(next.indexOf('ensure both') > next.indexOf('second-user-choice'));
});

test('timer review still in flight is canceled when the main model naturally finishes', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: { ...advisor('timer', 10), timeoutSeconds: 120 } });
  await w.wait('ready');
  actions.main.push({ calls: [{ name: 'ask_user', args: { question: 'pending decision' } }] }, 'done');
  actions.advisor.push({ text: advice('late periodic advice'), hold: true });
  w.prompt('finish after I reply');
  const question = (await w.wait('request')).request;
  await w.wait('advisor', (event) => event.status === 'running');
  await until(() => requests.advisor.length === 1);
  w.send({ type: 'answer', id: question.id, value: 'done' });
  await until(() => requests.main.length === 2, 5000);
  assert.equal((await w.wait('settled')).error, undefined);
  await until(() => requests.advisor[0].closed);
  assert.deepEqual(
    w.reviews().map((event) => event.status),
    ['running', 'skipped'],
  );
  assert.equal(requests.main.length, 2);
  assert.equal(requests.advisor.length, 1);
  assert.doesNotMatch(JSON.stringify(requests.main[1].body.messages), /late periodic advice/);
});

test('timeout and advisor endpoint failure skip review without failing the main turn', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: advisor('steps') });
  await w.wait('ready');
  actions.main.push('first completed response', 'second completed response');
  actions.advisor.push({ text: 'unfinished advisory response', hold: true }, { httpError: 503 });
  w.prompt('timeout');
  await w.wait('advisor', (event) => event.status === 'running');
  await until(() => requests.advisor.length === 1);
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.main.length, 1);
  assert.ok(w.reviews().some((event) => event.status === 'skipped' && event.text.includes('超时')));
  await until(() => requests.advisor[0].closed);
  w.prompt('failure');
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.main.length, 2);
  assert.equal(requests.advisor.length, 2);
  assert.ok(w.reviews().some((event) => event.status === 'skipped' && event.text.includes('失败')));
  assert.doesNotMatch(JSON.stringify(w.events), /advisor-private-fixture-key|unfinished advisory response/);
});

test('user steering cancels the old review and starts the next count on the consumed correction', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const settings = { ...advisor('steps'), timeoutSeconds: 120 };
  const w = start({ advisor: settings });
  await w.wait('ready');
  actions.main.push('initial answer', 'updated answer');
  actions.advisor.push({ text: advice('stale advice must never be sent'), hold: true }, clear);
  w.prompt('original request');
  await w.wait('advisor', (event) => event.status === 'running');
  await until(() => requests.advisor.length === 1);
  w.prompt('user correction');
  await w.wait('advisor', (event) => event.status === 'skipped' && event.text.includes('纠偏'));
  await until(() => requests.main.length === 2, 5000);
  assert.equal((await w.wait('settled')).error, undefined);
  await until(() => requests.advisor[0].closed);
  assert.equal(requests.advisor.length, 2);
  assert.match(JSON.stringify(requests.main[1].body.messages), /user correction/);
  assert.doesNotMatch(JSON.stringify(requests.main[1].body.messages), /stale advice/);
  const reviews = w.reviews();
  assert.deepEqual(
    reviews.map((event) => event.status),
    ['running', 'skipped', 'running', 'clear'],
  );
  assert.equal(reviews[0].userEntryId, reviews[1].userEntryId);
  assert.equal(reviews[2].userEntryId, reviews[3].userEntryId);
  assert.notEqual(reviews[0].userEntryId, reviews[2].userEntryId);
  assert.match(JSON.stringify(requests.advisor[1].body.messages), /user correction/);
});

test('main abort cancels a blocking review, and a fabricated advisor tool call cannot execute', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const w = start({ advisor: { ...advisor('steps'), timeoutSeconds: 120 } });
  await w.wait('ready');
  actions.main.push('answer before abort', 'answer after abort');
  actions.advisor.push(
    { text: 'still reviewing', hold: true },
    { calls: [{ name: 'run_shell', args: { command: 'touch unexpected-file' } }] },
  );
  w.prompt('abort this turn');
  await w.wait('advisor', (event) => event.status === 'running');
  await until(() => requests.advisor.length === 1);
  w.send({ type: 'abort' });
  await until(() => requests.advisor[0].closed, 5000);
  assert.equal((await w.wait('settled')).aborted, true);
  w.prompt('next turn');
  assert.equal((await w.wait('settled')).error, undefined);
  assert.equal(requests.advisor.length, 2);
  assert.deepEqual(toolNames(requests.advisor[1]), []);
  assert.equal(requests.main.length, 2);
  assert.deepEqual(
    w.reviews().map((event) => event.status),
    ['running', 'skipped', 'running', 'skipped'],
  );
  assert.ok(!w.events.some((event) => event.type === 'request'));
  assert.ok(
    !w.events.some(
      (event) =>
        event.type === 'message' && event.message.role === 'tool' && event.message.tool === 'run_shell',
    ),
  );
});

test('advisorOff interrupts a demand request, removes the tool from the next model call, and persists across model switches', async (t) => {
  const { start, actions, requests, advisor, config } = await fixture(t);
  const w = start({ advisor: { ...advisor('demand'), timeoutSeconds: 120 }, workMode: 'plan' });
  assert.ok((await w.wait('ready')).tools.includes('consult_advisor'));
  actions.main.push(consult('check the plan'), 'continue the plan');
  actions.advisor.push({ text: advice('old-plan-review'), hold: true });
  w.prompt('make a plan');
  await w.wait('advisor', (event) => event.status === 'running');
  await until(() => requests.advisor.length === 1);
  w.send({ type: 'advisorOff' });
  assert.ok(!(await w.wait('tools')).tools.includes('consult_advisor'));
  await until(() => requests.main.length === 2, 5000);
  assert.equal((await w.wait('settled')).error, undefined);
  await until(() => requests.advisor[0].closed);
  assert.ok(!toolNames(requests.main[1]).includes('consult_advisor'));
  assert.doesNotMatch(JSON.stringify(requests.main[1].body.messages), /old-plan-review/);
  w.send({ type: 'model', id: 'other-model', config: { ...config, model: 'another-main-model' } });
  assert.equal((await w.wait('ack', (event) => event.id === 'other-model')).status, 'sent');
  actions.main.push('newly selected model');
  w.prompt('another prompt');
  await w.wait('settled');
  assert.equal(requests.main[2].body.model, 'another-main-model');
  assert.ok(!toolNames(requests.main[2]).includes('consult_advisor'));
  assert.equal(requests.advisor.length, 1);
});

test('non-user-chat workers never expose or use a supplied advisor, and idle chats have no automatic review', async (t) => {
  const { start, actions, requests, advisor } = await fixture(t);
  const delegated = start({ kind: 'task', advisor: advisor('demand') });
  assert.ok(!(await delegated.wait('ready')).tools.includes('consult_advisor'));
  actions.main.push(consult('fabricated request'), 'delegated response');
  delegated.prompt('delegated work');
  await delegated.wait('settled');
  assert.equal(requests.advisor.length, 0);
  await delegated.close();
  const idle = start({ advisor: advisor('timer', 10) });
  assert.ok(!(await idle.wait('ready')).tools.includes('consult_advisor'));
  assert.equal(requests.advisor.length, 0);
});
