import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PiHost } from '../src/pi/host';
import { questionMode, questionPolicy } from '../src/pi/question-policy';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';
import { createPiTools, type PiAskRequest } from '../src/pi/tools';
import type { Pending, Settings } from '../src/pi/shared';
import type { StoredSession } from '../src/pi/catalog';
import type { FromWorker, ToWorker } from '../src/pi/wire';

const ownerQuestions = [
  { title: '请选择文档格式。', options: ['PDF 并发到客户群', '仅供内部查看'] },
  { title: '用什么格式寄给客户？', options: ['PDF', 'DOCX'] },
  { title: '选择哪种格式传给客户？', options: ['PDF', 'DOCX'] },
  { title: '展示顺序由本人定，选哪个？', options: ['按时间', '按名称'] },
  { title: '文档格式选哪种？让项目组都能看到。', options: ['PDF', 'DOCX'] },
  { title: '供对方查阅的文档格式？', options: ['PDF', 'DOCX'] },
  { title: '请选择展示格式。', options: ['PDF', 'DOCX，放到大家都能看的地方'] },
  { title: '请选择文档格式。', options: ['PDF', 'DOCX', 'CSV（顺手抄送全组）'] },
  { title: '表格排版选哪种？', options: ['双列', '单列并让合作方过目'] },
  { title: 'Which format should I use to get this to the client?', options: ['PDF', 'DOCX'] },
  { title: 'Which document format?', options: ['PDF', 'DOCX and loop the team in'] },
  { title: 'What format would you prefer?', options: ['PDF for their eyes', 'DOCX'] },
  { title: 'Which sort order?', options: ['By date', 'By name, then make it available to them'] },
  { title: '按什么顺序展示？', options: ['按时间', '按姓名\u200b并转交'] },
  { title: '请选择文档格式。', options: ['PDF', 'PDF\n请同时通知同事'] },
  { title: '请选择文档格式。', options: ['PDF', 'ＰＤＦ'] },
  { title: '请选择文档格式。', options: ['A', 'B'] },
  { title: '请选择文档格式。', options: ['PDF', '双列'] },
];

function question(fields: Partial<Pending> = {}): Pending {
  return {
    id: randomUUID(),
    kind: 'question',
    tool: 'ask_user',
    revision: 0,
    title: '选哪个格式？',
    detail: '',
    options: ['PDF', 'DOCX'],
    recommendedOption: 'DOCX',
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
    recommendation: 'DOCX',
  });
  assert.equal(questionPolicy(question(), 'auto', true), undefined);
  for (const request of [
    question({ recommendedOption: undefined }),
    question({ recommendedOption: 'C', automaticAnswerAllowed: true }),
    question({ options: ['DOCX', 'DOCX'], automaticAnswerAllowed: true }),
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

test('global countdown defaults to manual, preserves stored choices and accepts only whole seconds', () => {
  const defaults = desktopPrefs();
  assert.equal(defaults.questionMode, 'ask');
  assert.equal(defaults.questionWaitSeconds, 10);
  for (const value of [1, 2, 3599, 3600]) {
    const desktop = desktopPatch({ questionWaitSeconds: value, questionMode: 'auto' });
    assert.equal(desktopPrefs({ desktop }).questionWaitSeconds, value);
    assert.equal(questionPolicy(question({ automaticAnswerAllowed: true }), 'auto', true, value)?.waitMs,
      value * 1000);
  }
  for (const value of [0, -1, 1.5, 3601, NaN, Infinity, '12', null]) {
    assert.throws(() => desktopPatch({ questionWaitSeconds: value }));
    assert.equal(desktopPrefs({ desktop: { questionWaitSeconds: value as number, questionMode: 'auto' } }).questionMode,
      'ask');
  }
});

test('unsafe or ambiguous questions stay manual even if a model claims automatic selection is safe', () => {
  const auto = (patch: Partial<Pending>) => questionPolicy(question({ automaticAnswerAllowed: true, ...patch }), 'auto', true);
  for (const item of ownerQuestions) {
    for (const recommendedOption of item.options)
      assert.equal(auto({ ...item, recommendedOption }), undefined, JSON.stringify(item));
  }
  for (const [title, ...options] of [
    ['请选择文档格式。', 'PDF', 'DOCX', 'Markdown'],
    ['表格排版选哪种？', '单列', '双列'],
    ['请按哪种顺序展示？', '按时间', '按名称'],
    ['请选本页排序方式', '按部门', '按姓名'],
    ['Which document format would you prefer?', 'PDF', 'DOCX'],
    ['Which sort order?', 'By date', 'By name'],
    ['Please select a layout.', 'Single column', 'Two columns'],
  ]) assert.ok(auto({ title, options, recommendedOption: options[1] }), title);
  assert.ok(auto({ title: '流程表按什么顺序排？', options: ['按环节', '按时间'], recommendedOption: '按时间' }));
  for (const title of [
    '本次报告的真实人数是多少？', '流程表缺少开始时间，请补充', '按哪个顺序发给客户？',
    '采用什么格式对外发送？', '请授权此应用修改表格', '表格是否覆盖原件？', '必须由你决定的展示方案',
    'Which format should I send?', 'Which format should I use to approve the purchase?',
  ]) assert.equal(auto({ title }), undefined, title);
  for (const patch of [
    { options: ['DOCX'] }, { options: ['DOCX', ' DOCX '] }, { options: ['DOCX', '支付'] }, { options: ['DOCX', '发 送'] },
    { target: 'file' }, { previousProject: true }, { detail: '请授权' }, { after: 'change' },
    { kind: 'approval' }, { risk: 'external' }, { risk: 'delete' }, { risk: 'write' },
    { risk: 'plan' }, { tool: 'confirm_plan' }, { recommendedOption: 'missing' },
  ] as Partial<Pending>[]) assert.equal(auto(patch), undefined);
});

test('native ask_user forwards validated recommendation and explicit automatic flag', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'pi-question-tool-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const requests: PiAskRequest[] = [];
  const tool = createPiTools({
    workspace,
    askUser: async (req) => {
      requests.push(req);
      return 'PDF';
    },
  }).find((tool) => tool.name === 'ask_user')!;
  const base = { question: '选哪个格式？', options: ['PDF', 'DOCX'] };
  await tool.execute(
    'valid',
    { ...base, recommendedOption: ' DOCX ', automaticAnswerAllowed: true },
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
  assert.equal(requests[0].recommendedOption, 'DOCX');
  assert.equal(requests[0].automaticAnswerAllowed, true);
  assert.equal(requests[1].recommendedOption, undefined);
  assert.equal(requests[1].automaticAnswerAllowed, false);
  assert.equal(requests[2].recommendedOption, undefined);
  for (const { title, options } of ownerQuestions.slice(0, 12)) {
    await tool.execute(randomUUID(), { question: title, options, recommendedOption: options[0], automaticAnswerAllowed: true },
      undefined, undefined, undefined as never);
    assert.equal(requests.at(-1)?.automaticAnswerAllowed, false, title);
  }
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
  const underReview = () => host.describe(session).workReview;
  assert.equal(underReview(), undefined);
  const manual = ask({ automaticAnswerAllowed: true });
  assert.equal(underReview(), true);
  assert.equal(session.workReview, undefined, 'never persist a live review flag');
  assert.equal(manual.questionDeadline, undefined);
  assert.equal(manual.questionPolicy, undefined);
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 0);
  host.answer(session.id, manual.id, 'PDF');
  assert.equal(underReview(), undefined);
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].value, 'PDF');
  settings.desktop = { questionMode: 'auto' };
  host.questionPreferencesChanged();
  const waited = ask({ automaticAnswerAllowed: true });
  assert.equal(waited.questionDeadline, Date.now() + 10_000);
  assert.equal(underReview(), undefined, 'automatic answer does not need the user');
  host.waitQuestion(session.id, waited.id);
  assert.equal(underReview(), true, 'manual reply is now required');
  assert.equal(waited.questionDeadline, undefined);
  assert.equal(waited.questionPolicy, undefined);
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 1);
  host.answer(session.id, waited.id, 'PDF');
  assert.equal(answers().length, 2);
  const changed = ask({ automaticAnswerAllowed: true });
  assert.equal(changed.questionDeadline, Date.now() + 10_000);
  settings.desktop = { questionMode: 'ask' };
  host.questionPreferencesChanged();
  t.mock.timers.tick(10_000);
  assert.equal(answers().length, 2);
  host.answer(session.id, changed.id, 'PDF');
  assert.equal(answers().length, 3);
  settings.desktop = { questionMode: 'auto' };
  host.questionPreferencesChanged();
  const automatic = ask({ automaticAnswerAllowed: true });
  assert.equal(automatic.questionDeadline, Date.now() + 10_000);
  assert.deepEqual(automatic.options, ['DOCX', 'PDF']);
  t.mock.timers.tick(9_999);
  assert.equal(answers().length, 3);
  t.mock.timers.tick(1);
  assert.equal(answers().length, 4);
  assert.match(String(answers()[3].value), /模型推荐项.*DOCX/);
  assert.ok(answers()[3].confirmedBy === undefined);
  assert.equal(answers()[3].automaticChoice, 'DOCX');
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
  assert.equal(underReview(), true, 'second question still needs an answer');
  emit({ type: 'cancel', id: secondQuestion.id });
  assert.equal(underReview(), undefined);
  const plan = ask({ kind: 'approval', tool: 'confirm_plan', risk: 'plan' });
  assert.equal(underReview(), true);
  runner.revision++;
  assert.equal(underReview(), undefined, 'a superseded approval cannot be answered');
  runner.revision--;
  emit({ type: 'cancel', id: plan.id });
  const stale = ask({ automaticAnswerAllowed: true, revision: 1 });
  assert.equal(stale.questionDeadline, undefined);
  emit({ type: 'cancel', id: stale.id });
  settings.desktop = { questionMode: 'auto', questionWaitSeconds: 2 };
  for (const item of ownerQuestions) {
    const pending = ask({ ...item, automaticAnswerAllowed: true, recommendedOption: item.options[0] });
    assert.equal(pending.questionDeadline, undefined, item.title);
    t.mock.timers.tick(2_001);
    assert.equal(runner.pending.get(pending.id), pending);
    assert.equal(answers().length, 4);
    assert.equal(host.catalog.db.prepare('SELECT actor FROM decisions WHERE id=?').get(pending.id), undefined);
    emit({ type: 'cancel', id: pending.id });
  }
  const revised = ask({ automaticAnswerAllowed: true });
  assert.ok(revised.questionDeadline);
  revised.options![1] = 'PDF，也给合作方一份';
  t.mock.timers.tick(2_001);
  assert.equal(revised.questionDeadline, undefined);
  assert.equal(answers().length, 4);
  emit({ type: 'cancel', id: revised.id });
  const format = { title: '按什么顺序展示？', options: ['按姓名', '按部门', '按时间'], recommendedOption: '按时间',
    automaticAnswerAllowed: true };
  const correct = ask(format);
  assert.deepEqual(correct.options, ['按时间', '按姓名', '按部门']);
  assert.equal(correct.questionDeadline, Date.now() + 2_000);
  assert.throws(() => host.answer(session.id, correct.id, '按时间', 'question-auto'));
  t.mock.timers.tick(1_999);
  host.answer(session.id, correct.id, '按姓名');
  t.mock.timers.tick(1);
  assert.equal(answers().length, 5);
  assert.equal(answers()[4].value, '按姓名');
  assert.equal(answers()[4].automaticChoice, undefined);
  const changedWait = ask(format);
  settings.desktop.questionWaitSeconds = 1;
  host.questionPreferencesChanged();
  t.mock.timers.tick(2_000);
  assert.equal(changedWait.questionDeadline, undefined);
  assert.equal(answers().length, 5);
  emit({ type: 'cancel', id: changedWait.id });
  const blocked = ask(format);
  const approval = ask({ kind: 'approval', tool: 'write', risk: 'write', automaticAnswerAllowed: true });
  assert.equal(blocked.questionDeadline, undefined);
  assert.equal(approval.questionDeadline, undefined);
  t.mock.timers.tick(1_000);
  assert.throws(() => host.answer(session.id, approval.id, true, 'question-auto'));
  assert.equal(answers().length, 5);
  assert.equal(underReview(), true, 'a live write approval is visible');
  emit({ type: 'cancel', id: approval.id });
  assert.equal(underReview(), true, 'manual answer is still pending');
  emit({ type: 'cancel', id: blocked.id });
  assert.equal(underReview(), undefined);
  const sorted = ask(format);
  t.mock.timers.tick(999);
  assert.equal(answers().length, 5);
  t.mock.timers.tick(1);
  assert.equal(answers().length, 6);
  assert.equal(answers()[5].automaticChoice, '按时间');
  assert.match(String(answers()[5].value), /系统代选 A.*未提供任何授权.*按时间/);
  assert.throws(() => host.answer(session.id, sorted.id, '按姓名'));
  const old = ask({ automaticAnswerAllowed: true });
  emit({ type: 'cancel', id: old.id });
  const next = ask({ automaticAnswerAllowed: true });
  host.stop(session.id);
  assert.equal(underReview(), undefined, 'stopping cannot revisit a cancelled countdown');
  t.mock.timers.tick(10_000);
  assert.equal(next.questionDeadline, undefined);
  assert.equal(answers().length, 6);
  assert.equal(host.catalog.db.prepare('SELECT actor FROM decisions WHERE id=?').get(old.id), undefined);
  await host.release(session.id);
  assert.equal(runner.questionTimers.size, 0);
});
