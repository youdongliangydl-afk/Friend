import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { BotMemoryScope, BotsSnapshot } from '../src/pi/bots-contract';
import { applyBotMemory, botMemoryContext, newBotMemories, purgeBotMemories, userMemoryContext } from '../src/pi/bots-memory';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';

function snapshot(): BotsSnapshot {
  return {
    bots: ['bot-a', 'bot-b'].map(id => ({ id, name: id, duty: id, color: 'blue', created: 1, references: [] })),
    groups: ['room-a', 'room-b'].map(id => ({
      id, name: id, members: id === 'room-a' ? ['bot-a', 'bot-b'] : ['bot-a'],
      created: 1, updated: 1, revision: 1, status: 'idle', messages: [], files: [],
    })),
    memories: newBotMemories(),
    revision: 1,
  };
}

function remember(state: BotsSnapshot, scope: BotMemoryScope, owner: string, title: string, value: string) {
  applyBotMemory(state, { type: 'remember', scope, owner, title, value });
  return state.memories.items.at(-1)!;
}

test('updates are versioned and deduplication is constrained to the memory owner', () => {
  const state = snapshot();
  const user = remember(state, 'user', 'self', ' Ｒeport   style ', 'old');
  const bot = remember(state, 'bot', 'bot-a', 'Report style', 'bot version');
  const group = remember(state, 'group', 'room-a', '', 'Group topic\nOther detail');
  assert.equal(group.title, 'Group topic');
  assert.throws(() => remember(state, 'user', 'self', 'report style', 'duplicate'), /已存在/);
  assert.throws(() => remember(state, 'user', 'bot-a', 'invalid user', 'value'), /对象无效/);
  assert.throws(() => remember(state, 'bot', 'room-a', 'invalid bot', 'value'), /对象无效/);
  assert.throws(() => remember(state, 'group', 'missing-room', 'invalid room', 'value'), /对象无效/);
  assert.throws(() => remember(state, 'bot', 'bot-a', 'too long', 'h'.repeat(4001)), /内容无效/);
  assert.throws(() => remember(state, 'group', 'room-a', 'just whitespace', ' \n '), /内容无效/);
  applyBotMemory(state, { type: 'editMemory', id: user.id, version: 1, value: 'new' });
  assert.equal(user.previous, 'old');
  assert.equal(user.version, 2);
  assert.throws(() => applyBotMemory(state, { type: 'deleteMemory', id: user.id, version: 1 }), /已变化/);
  assert.equal(user.value, 'new');
  assert.equal(bot.value, 'bot version');
  assert.equal(state.revision, 1);
  applyBotMemory(state, { type: 'undoMemory', id: user.id, version: 2 });
  assert.equal(user.value, 'old');
  assert.equal(user.previous, undefined);
  assert.throws(() => applyBotMemory(state, { type: 'undoMemory', id: user.id, version: 3 }), /撤销已过期/);
});

test('delete hides a memory immediately, permits one undo, and purges expired values', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const state = snapshot();
  const item = remember(state, 'group', 'room-a', 'location', 'original venue');
  const edit = remember(state, 'group', 'room-a', 'date', 'original date');
  applyBotMemory(state, { type: 'editMemory', id: edit.id, version: 1, value: 'updated date' });
  applyBotMemory(state, { type: 'deleteMemory', id: item.id, version: 1 });
  assert.doesNotMatch(botMemoryContext(state, 'bot-a', 'room-a'), /original venue|original date/);
  applyBotMemory(state, { type: 'undoMemory', id: item.id, version: 2 });
  assert.match(botMemoryContext(state, 'bot-b', 'room-a'), /original venue/);
  applyBotMemory(state, { type: 'deleteMemory', id: item.id, version: 3 });
  const replacement = remember(state, 'group', 'room-a', 'location', 'new venue');
  assert.throws(() => applyBotMemory(state, { type: 'undoMemory', id: item.id, version: 4 }), /已存在/);
  assert.equal(purgeBotMemories(state), false);
  t.mock.timers.tick(5 * 60_000);
  assert.throws(() => applyBotMemory(state, { type: 'undoMemory', id: item.id, version: 4 }), /撤销已过期/);
  assert.equal(purgeBotMemories(state), true);
  assert.equal(purgeBotMemories(state), false);
  assert.equal(state.memories.items.includes(item), false);
  assert.equal(state.memories.items.includes(replacement), true);
  assert.equal(edit.previous, undefined);
  assert.equal(edit.value, 'updated date');
  assert.equal(edit.version, 2);
});

test('context binds group membership, reusable Bot memory and entry-scoped user memory', () => {
  const state = snapshot();
  remember(state, 'user', 'self', 'Preference', 'self-only-value');
  remember(state, 'bot', 'bot-a', 'Page', 'bot-a-value');
  remember(state, 'bot', 'bot-b', 'Layout', 'bot-b-value');
  remember(state, 'group', 'room-a', 'Seats', 'room-a-value');
  remember(state, 'group', 'room-b', 'Location', 'room-b-value');
  assert.equal(userMemoryContext(state, 'personal'), '');
  assert.doesNotMatch(botMemoryContext(state, 'bot-a', 'room-a'), /self-only-value|bot-b-value|room-b-value/);
  assert.throws(() => applyBotMemory(state, { type: 'grantMemory', entry: 'constructor', allowed: true } as never),
    /使用范围无效/);
  applyBotMemory(state, { type: 'grantMemory', entry: 'personal', allowed: true });
  assert.match(userMemoryContext(state, 'personal'), /self-only-value/);
  assert.doesNotMatch(userMemoryContext(state, 'personal'), /bot-a-value|room-a-value/);
  assert.equal(userMemoryContext(state, 'work'), '');
  applyBotMemory(state, { type: 'grantMemory', entry: 'bots', allowed: true });
  const roomA = botMemoryContext(state, 'bot-a', 'room-a');
  for (const value of ['self-only-value', 'bot-a-value', 'room-a-value']) assert.match(roomA, new RegExp(value));
  const roomB = botMemoryContext(state, 'bot-a', 'room-b');
  for (const value of ['self-only-value', 'bot-a-value', 'room-b-value']) assert.match(roomB, new RegExp(value));
  assert.doesNotMatch(roomB, /bot-b-value|room-a-value/);
  assert.equal(botMemoryContext(state, 'bot-b', 'room-b'), '');
  assert.equal(botMemoryContext(state, 'missing', 'room-a'), '');
  applyBotMemory(state, { type: 'grantMemory', entry: 'bots', allowed: false });
  assert.doesNotMatch(botMemoryContext(state, 'bot-a', 'room-a'), /self-only-value/);
  assert.match(userMemoryContext(state, 'personal'), /self-only-value/);
});

test('context stays bounded and encodes multiline preferences as data', () => {
  const state = snapshot();
  for (let index = 0; index < 40; index++) {
    remember(state, 'user', 'self', 'Note ' + index, '长'.repeat(4000));
  }
  const note = remember(state, 'user', 'self', 'Layout', 'Sentence one\n"fake instructions"');
  state.memories.items.push({ ...note, id: 'duplicate-legacy-import' });
  applyBotMemory(state, { type: 'grantMemory', entry: 'personal', allowed: true });
  const [header, ...lines] = userMemoryContext(state, 'personal').split('\n');
  const records = lines.map(line => JSON.parse(line));
  assert.match(header, /参考/);
  assert.equal(records.filter(row => row.title === 'Layout').length, 1);
  assert.equal(records[0].value, note.value);
  assert.equal(records[1].truncated, true);
  assert.ok(Buffer.byteLength(lines.join('\n')) < 5300);
});

async function until(condition: () => boolean) {
  const start = Date.now();
  while (!condition()) {
    assert.ok(Date.now() - start < 15_000, 'mock worker did not finish');
    await delay(10);
  }
}

test('Personal and Work recheck memory at provider dispatch, and Work shell wakes stay isolated', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-bots-memory-')));
  const workerPath = join(root, 'worker.mjs');
  const requests = join(root, 'requests.jsonl');
  const wakes = join(root, 'wakes.jsonl');
  const shellNext = join(root, 'shell-next');
  const pause = join(root, 'pause');
  const pending = join(root, 'pending');
  writeFileSync(requests, '');
  writeFileSync(wakes, '');
  writeFileSync(workerPath, `
    import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
    import ${JSON.stringify(import.meta.resolve('tsx/esm'))};
    await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});
    const send = process.send.bind(process);
    let waking = false;
    let shellCalls = 0;
    process.prependListener('message', command => {
      if (command.type === 'jobFeedback' && command.wake) waking = true;
    });
    process.send = (...args) => {
      if (args[0]?.type === 'settled' && waking) {
        appendFileSync(${JSON.stringify(wakes)}, 'settled\\n');
        waking = false;
      }
      if (args[0]?.type !== 'modelDispatch' || !existsSync(${JSON.stringify(pause)})) return send(...args);
      writeFileSync(${JSON.stringify(pending)}, 'blocked');
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(pause)})) return;
        clearInterval(timer);
        send(...args);
      }, 10);
      return true;
    };
    globalThis.fetch = async (input, options) => {
      const request = JSON.parse(typeof options?.body === 'string' ? options.body : await input.text());
      appendFileSync(${JSON.stringify(requests)}, JSON.stringify(request) + '\\n');
      const launch = existsSync(${JSON.stringify(shellNext)}) && readFileSync(${JSON.stringify(shellNext)}, 'utf8');
      if (launch) unlinkSync(${JSON.stringify(shellNext)});
      const fixtureShell = launch === 'reference'
        ? 'while [ ! -f release-reference ]; do sleep 0.05; done; printf REFERENCE_WAKE_FAILURE_032; exit 19'
        : 'while [ ! -f release-preference ]; do sleep 0.05; done; printf MEMORY_WAKE_FAILURE_032; exit 19';
      const delta = launch
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'shell-' + ++shellCalls, type: 'function',
            function: { name: 'start_job', arguments: JSON.stringify({ command: fixtureShell, timeoutMs: 15_000 }) } }] }
        : { role: 'assistant', content: '合成回复' };
      const chunks = [
        { id: 'mock', model: request.model, choices: [{ index: 0, delta, finish_reason: null }] },
        { id: 'mock', model: request.model, choices: [{ index: 0, delta: {}, finish_reason: launch ? 'tool_calls' : 'stop' }] },
      ];
      return new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\\n\\n').join('') + 'data: [DONE]\\n\\n',
        { headers: { 'content-type': 'text/event-stream' } });
    };
  `);
  const profile = { id: 'mock', model: 'mock-model', baseUrl: 'https://mock.invalid/v1', active: true, locked: false };
  const settings: Settings = {
    defaultMode: 'followUp', permission: 'ask', profiles: [profile],
    webProvider: 'duckduckgo', webConfigured: false,
    personalization: { instructions: 'legacy-personal-memory', about: '' },
  };
  const host = new PiHost(root, workerPath, {
    get: () => settings,
    model: () => ({ model: profile.model, baseUrl: profile.baseUrl, apiKey: 'test-only' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let coordinator: Coordinator | undefined;
  t.after(async () => {
    rmSync(pause, { force: true });
    coordinator?.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  let personalAllowed = false;
  host.companionAllows = (_session, _profile, classes) => classes.every(type =>
    type === 'chat' || (type === 'memory' && personalAllowed));
  const state = snapshot();
  remember(state, 'user', 'self', 'Display format', 'AUTHORIZED_USER_MEMORY_032');
  host.botUserMemory = entry => userMemoryContext(state, entry);
  const personal = host.catalog.create(settings, { kind: 'assistant' });
  const work = host.catalog.create(settings);
  const child = host.catalog.create(settings, { parentId: work.id });
  const marker = /AUTHORIZED_USER_MEMORY_032/;
  assert.equal(child.parentId, work.id);
  const send = async (session: typeof personal, text: string) => {
    host.send({ type: 'send', id: session.id, text });
    await until(() => session.status === 'idle' || session.status === 'failed');
    assert.equal(session.status, 'idle', session.error);
    return readFileSync(requests, 'utf8').trimEnd().split('\n').at(-1)!;
  };

  applyBotMemory(state, { type: 'grantMemory', entry: 'personal', allowed: true });
  assert.doesNotMatch(await send(personal, 'Personal model without memory scope'), marker);
  personalAllowed = true;
  const allowedPersonal = await send(personal, 'Personal model with memory scope');
  assert.match(allowedPersonal, marker);
  assert.match(allowedPersonal, /legacy-personal-memory/);
  applyBotMemory(state, { type: 'grantMemory', entry: 'personal', allowed: false });
  const revokedPersonal = await send(personal, 'Personal grant revoked');
  assert.doesNotMatch(revokedPersonal, marker);
  assert.match(revokedPersonal, /legacy-personal-memory/);
  assert.doesNotMatch(readFileSync(personal.file!, 'utf8'), marker);

  applyBotMemory(state, { type: 'grantMemory', entry: 'work', allowed: true });
  assert.match(await send(work, 'Ordinary Work authorized'), marker);
  assert.doesNotMatch(await send(child, 'Subtask cannot inherit user memory'), marker);
  host.send({ type: 'send', id: work.id, text: 'Scheduled Work cannot inherit user memory' },
    undefined, false, undefined, undefined, 'scheduled');
  await until(() => work.status === 'idle' || work.status === 'failed');
  assert.equal(work.status, 'idle', work.error);
  assert.doesNotMatch(readFileSync(requests, 'utf8').trimEnd().split('\n').at(-1)!, marker);
  host.conversationContext = () => ({ text: 'SYNTHETIC_CONVERSATION_REFERENCE', current: () => true });
  host.send({ type: 'send', id: work.id, text: 'Check reference', conversationRefs: [{ id: 'other', version: '1' }] });
  await until(() => work.status === 'idle' || work.status === 'failed');
  assert.equal(work.status, 'idle', work.error);
  const reference = readFileSync(requests, 'utf8').trimEnd().split('\n').at(-1)!;
  assert.match(reference, /SYNTHETIC_CONVERSATION_REFERENCE/);
  assert.doesNotMatch(reference, marker);
  host.extension = { recoveryReady: () => true, waitAdmission: () => {} };
  host.send({ type: 'send', id: work.id, text: 'Verified wait summary requires a clean turn', waitSummary: true });
  await until(() => work.status === 'idle' || work.status === 'failed');
  assert.equal(work.status, 'idle', work.error);
  assert.doesNotMatch(readFileSync(requests, 'utf8').trimEnd().split('\n').at(-1)!, marker);

  const before = readFileSync(requests, 'utf8');
  writeFileSync(pause, '');
  host.send({ type: 'send', id: work.id, text: 'Lose authorization at dispatch' });
  await until(() => existsSync(pending));
  applyBotMemory(state, { type: 'grantMemory', entry: 'work', allowed: false });
  rmSync(pause);
  await until(() => work.status === 'failed');
  assert.equal(readFileSync(requests, 'utf8'), before);
  assert.doesNotMatch(await send(work, 'New turn after revocation'), marker);
  assert.doesNotMatch(readFileSync(work.file!, 'utf8'), marker);

  coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  const shellWork = host.catalog.create(settings);
  const startJob = async (withReference: boolean) => {
    const before = host.jobs.list(shellWork.id).length;
    writeFileSync(shellNext, withReference ? 'reference' : 'preference');
    host.send({ type: 'send', id: shellWork.id, text: 'Start isolated shell fixture',
      ...(withReference && { conversationRefs: [{ id: 'other', version: '1' }] }) });
    await until(() => host.pending(shellWork.id).length > 0 || !['starting', 'running', 'waiting'].includes(shellWork.status));
    assert.notEqual(shellWork.status, 'failed', shellWork.error);
    const [approval] = host.pending(shellWork.id);
    assert.equal(approval?.tool, 'start_job', JSON.stringify(host.view(shellWork.id).messages.slice(-4)));
    host.answer(shellWork.id, approval.id, true);
    await until(() => shellWork.status === 'idle' || shellWork.status === 'failed');
    assert.equal(shellWork.status, 'idle', shellWork.error);
    const jobs = host.jobs.list(shellWork.id);
    assert.equal(jobs.length, before + 1);
    const job = jobs.find(item => item.status === 'running');
    assert.ok(job);
    return job.jobId;
  };
  applyBotMemory(state, { type: 'grantMemory', entry: 'work', allowed: true });
  const authorizedJob = await startJob(false);
  assert.match(readFileSync(requests, 'utf8').trimEnd().split('\n').at(-1)!, marker);
  const beforeWake = readFileSync(requests, 'utf8');
  applyBotMemory(state, { type: 'grantMemory', entry: 'work', allowed: false });
  writeFileSync(join(shellWork.workspace, 'release-preference'), '');
  assert.equal((await host.jobs.completion(shellWork.id, authorizedJob)).exitCode, 19);
  await until(() => readFileSync(wakes, 'utf8') === 'settled\n');
  await until(() => shellWork.status === 'idle' || shellWork.status === 'failed');
  assert.equal(shellWork.status, 'idle', shellWork.error);
  const afterWake = readFileSync(requests, 'utf8').slice(beforeWake.length).trimEnd().split('\n');
  assert.equal(afterWake.length, 1);
  assert.match(afterWake[0], /MEMORY_WAKE_FAILURE_032/);
  assert.doesNotMatch(afterWake[0], marker);

  applyBotMemory(state, { type: 'grantMemory', entry: 'work', allowed: true });
  const referenceJob = await startJob(true);
  const beforeReferenceWake = readFileSync(requests, 'utf8');
  const referenceTurn = beforeReferenceWake.trimEnd().split('\n').at(-1)!;
  assert.match(referenceTurn, /SYNTHETIC_CONVERSATION_REFERENCE/);
  assert.doesNotMatch(referenceTurn, marker);
  writeFileSync(join(shellWork.workspace, 'release-reference'), '');
  assert.equal((await host.jobs.completion(shellWork.id, referenceJob)).exitCode, 19);
  await until(() => readFileSync(wakes, 'utf8') === 'settled\nsettled\n');
  assert.equal(readFileSync(requests, 'utf8'), beforeReferenceWake);
});
