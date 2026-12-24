import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiHost } from '../src/pi/host';
import { questionMode, questionPolicy } from '../src/pi/question-policy';
import { createPiTools, type PiAskRequest } from '../src/pi/tools';
import type { Pending, Settings } from '../src/pi/shared';
import type { StoredSession } from '../src/pi/catalog';
import type { FromWorker, ToWorker } from '../src/pi/wire';

function question(fields: Partial<Pending> = {}): Pending {
  return {
    id: randomUUID(),
    kind: 'question',
    tool: 'ask_user',
    revision: 0,
    title: '选哪个格式？',
    detail: '',
    options: ['A', 'B'],
    recommendedOption: 'B',
    ...fields,
  };
}

test('question behavior uses only manual and automatic modes and requires exact recommendations', () => {
  assert.equal(questionMode(undefined), 'ask');
  assert.equal(questionMode({ questionMode: 'ask' }), 'ask');
  assert.equal(questionMode({ questionMode: 'auto' }), 'auto');
  assert.equal(questionPolicy(question({ automaticAnswerAllowed: true }), 'ask', true), undefined);
  assert.deepEqual(questionPolicy(question({ automaticAnswerAllowed: true }), 'auto', true), {
    mode: 'auto',
    waitMs: 10_000,
    recommendation: 'B',
  });
  assert.equal(questionPolicy(question(), 'auto', true), undefined);
  for (const request of [
    question({ recommendedOption: undefined }),
    question({ recommendedOption: 'C', automaticAnswerAllowed: true }),
    question({ options: ['B', 'B'], automaticAnswerAllowed: true }),
    question({
      kind: 'approval',
      tool: 'confirm_plan',
      risk: 'plan',
      automaticAnswerAllowed: true,
    }),
    question({ risk: 'execute', automaticAnswerAllowed: true }),
  ])
    assert.equal(questionPolicy(request, 'auto', true), undefined);
  assert.equal(questionPolicy(question({ automaticAnswerAllowed: true }), 'auto', false), undefined);
});

test('native ask_user forwards validated recommendation and explicit automatic flag', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'pi-question-tool-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const requests: PiAskRequest[] = [];
  const tool = createPiTools({
    workspace,
    askUser: async (req) => {
      requests.push(req);
      return 'A';
    },
  }).find((tool) => tool.name === 'ask_user')!;
  const base = { question: '选哪个格式？', options: ['A', 'B'] };
  await tool.execute(
    'valid',
    { ...base, recommendedOption: ' B ', automaticAnswerAllowed: true },
    undefined,
    undefined,
    undefined as never,
  );
  await tool.execute(
    'missing',
    { ...base, recommendedOption: 'C', automaticAnswerAllowed: true },
    undefined,
    undefined,
    undefined as never,
  );
  await tool.execute('ordinary', base, undefined, undefined, undefined as never);
  assert.equal(requests[0].recommendedOption, 'B');
  assert.equal(requests[0].automaticAnswerAllowed, true);
  assert.equal(requests[1].recommendedOption, undefined);
  assert.equal(requests[1].automaticAnswerAllowed, false);
  assert.equal(requests[2].recommendedOption, undefined);
});

test('host countdown is one-shot and clears on reply, wait, settings change, stop, cancellation and release', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-question-host-')));
  const settings: Settings = {
    profiles: [{ id: 'fixture', active: true, locked: false, model: 'fixture', baseUrl: '' }],
    defaultMode: 'steer',
    permission: 'ask',
    webProvider: 'duckduckgo',
    webConfigured: false,
    desktop: { questionMode: 'ask' },
  };
  const host = new PiHost(
    root,
    '',
    {
      get: () => settings,
      model: () => {
        throw Error('unused');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const session = host.create();
  const sent: ToWorker[] = [];
  const runner = {
    ready: true,
    pending: new Map<string, Pending>(),
    questionTimers: new Map<string, NodeJS.Timeout>(),
    revision: 0,
    messages: [],
    delta: '',
    callbacks: new Map(),
    remotes: new Map(),
    child: {
      connected: true,
      exitCode: 0,
      send: (cmd: ToWorker) => {
        sent.push(cmd);
      },
    },
  };
  const internals = host as unknown as {
    live: Map<string, typeof runner>;
    receive(s: StoredSession, r: typeof runner, event: FromWorker): void;
  };
  internals.live.set(session.id, runner);
  const emit = (event: FromWorker) => internals.receive(session, runner, event);
  const ask = (fields?: Partial<Pending>) => {
    const request = question(fields);
    emit({ type: 'request', request });
    return request;
  };
  const answers = () => sent.filter((cmd) => cmd.type === 'answer');
  const manual = ask({ automaticAnswerAllowed: true });
  assert.equal(manual.questionDeadline, undefined);
  assert.equal(manual.questionPolicy, undefined);
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 0);
  host.answer(session.id, manual.id, 'A');
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].value, 'A');
  settings.desktop = { questionMode: 'auto' };
  host.questionPreferencesChanged();
  const waited = ask({ automaticAnswerAllowed: true });
  assert.equal(waited.questionDeadline, Date.now() + 10_000);
  host.waitQuestion(session.id, waited.id);
  assert.equal(waited.questionDeadline, undefined);
  assert.equal(waited.questionPolicy, undefined);
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 1);
  host.answer(session.id, waited.id, 'A');
  assert.equal(answers().length, 2);
  const changed = ask({ automaticAnswerAllowed: true });
  assert.equal(changed.questionDeadline, Date.now() + 10_000);
  settings.desktop = { questionMode: 'ask' };
  host.questionPreferencesChanged();
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 2);
  host.answer(session.id, changed.id, 'A');
  assert.equal(answers().length, 3);
  settings.desktop = { questionMode: 'auto' };
  host.questionPreferencesChanged();
  const automatic = ask({ automaticAnswerAllowed: true });
  assert.equal(automatic.questionDeadline, Date.now() + 10_000);
  t.mock.timers.tick(9_999);
  assert.equal(answers().length, 3);
  t.mock.timers.tick(1);
  assert.equal(answers().length, 4);
  assert.match(String(answers()[3].value), /模型推荐项.*B/);
  assert.ok(answers()[3].confirmedBy === undefined);
  assert.equal(
    host.catalog.db.prepare('SELECT actor FROM decisions WHERE id=?').get(automatic.id)?.actor,
    'question-auto',
  );
  const firstQuestion = ask({ automaticAnswerAllowed: true });
  const secondQuestion = ask({ automaticAnswerAllowed: true });
  assert.equal(firstQuestion.questionDeadline, undefined);
  assert.equal(secondQuestion.questionDeadline, undefined);
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 4);
  emit({ type: 'cancel', id: firstQuestion.id });
  emit({ type: 'cancel', id: secondQuestion.id });
  const stale = ask({ automaticAnswerAllowed: true, revision: 1 });
  assert.equal(stale.questionDeadline, undefined);
  emit({ type: 'cancel', id: stale.id });
  const old = ask({ automaticAnswerAllowed: true });
  emit({ type: 'cancel', id: old.id });
  const next = ask({ automaticAnswerAllowed: true });
  host.stop(session.id);
  t.mock.timers.tick(10_000);
  assert.equal(next.questionDeadline, undefined);
  assert.equal(answers().length, 4);
  assert.equal(host.catalog.db.prepare('SELECT actor FROM decisions WHERE id=?').get(old.id), undefined);
  await host.release(session.id);
  assert.equal(runner.questionTimers.size, 0);
});
