import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSuggestions, suggestionInput } from '../src/pi/suggestions';
import { SuggestionService } from '../src/pi/suggestion-service';
import type { PiHost } from '../src/pi/host';
import type { View } from '../src/pi/shared';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';

const context = () =>
  ({
    session: { id: 'chat', kind: 'chat', status: 'idle', lastReplyId: 'answer', draft: 'DRAFT' },
    delta: '',
    queue: [],
    pending: [],
    messages: [
      { role: 'user', id: 'old', text: 'OLD' },
      {
        role: 'user',
        id: 'q',
        text: '今天讨论的内容是什么？',
        materials: [{ name: 'ORIGINAL.pdf', text: 'REPORT' }],
        replyTo: { id: 'x', text: 'QUOTE' },
      },
      { role: 'tool', id: 't', text: 'RECEIPT', after: 'SNAPSHOT' },
      { role: 'assistant', id: 'answer', text: '已经整理成表格。希望看哪些部分？' },
    ],
  }) as unknown as View;

test('suggestion model input is restricted to two visible text fields and feature flags', () => {
  const view = context();
  const input = suggestionInput(view, 'answer', desktopPrefs())!;
  assert.deepEqual(input, {
    question: '今天讨论的内容是什么？',
    reply: '已经整理成表格。希望看哪些部分？',
    sentence: true,
    card: true,
  });
  view.messages[1].text = '好'.repeat(10000);
  assert.ok(suggestionInput(view, 'answer', desktopPrefs())!.question.length < 1500);
  assert.throws(() => desktopPatch({ nextStepCard: 'on' }));
  assert.throws(() => desktopPatch({ questionPlan: 'always' }));
  assert.deepEqual(desktopPatch({ questionMode: 'skip' }), { questionMode: 'ask' });
  assert.deepEqual(desktopPatch({ questionGoal: 'auto' }), {});
  assert.deepEqual(desktopPatch({ questionMode: 'auto', questionGoal: 'ask' }), { questionMode: 'ask' });
  assert.deepEqual(desktopPatch({ questionMode: 'auto', questionPlan: 'auto' }), { questionMode: 'auto' });
  assert.equal(desktopPrefs({ desktop: { questionMode: 'skip' } as never }).questionMode, 'ask');
  assert.equal(
    desktopPrefs({ desktop: { questionMode: 'auto', questionGoal: 'ask' } as never }).questionMode,
    'ask',
  );
});
test('never suggest for stale, busy, paused, missing or delegated sessions', () => {
  const view = context(),
    prefs = desktopPrefs();
  assert.ok(
    suggestionInput(
      { ...view, session: { ...view.session, kind: 'assistant', managed: true } },
      'answer',
      prefs,
    )?.card,
  );
  assert.equal(suggestionInput(view, 'other', prefs), undefined);
  assert.equal(suggestionInput(view, 'answer', { nextStepCard: false, nextSentence: false }), undefined);
  for (const patch of [
    { archived: true },
    { status: 'running' },
    { status: 'waiting' },
    { managed: true },
    { kind: 'task' },
    { isChild: true },
    { taskId: 'task' },
  ] as const) {
    assert.equal(
      suggestionInput({ ...view, session: { ...view.session, ...patch } }, 'answer', prefs),
      undefined,
    );
  }
  view.messages.at(-1)!.error = true;
  assert.equal(suggestionInput(view, 'answer', prefs), undefined);
});
test('untrusted suggested responses cannot invoke a command or invent options after validation', () => {
  const input = suggestionInput(context(), 'answer', desktopPrefs())!;
  const card = { question: '希望查看哪个范围？', options: ['只看摘要', '查看完整表格'] };
  const sentence = '请列出三项重点。';
  assert.deepEqual(parseSuggestions(JSON.stringify({ card, sentence }), input), { card });
  const step = { question: '整理主持手卡', options: ['请根据这份流程表整理手卡。'] };
  assert.deepEqual(parseSuggestions(JSON.stringify({ card: step }), input), { card: step });
  assert.deepEqual(parseSuggestions(JSON.stringify({ card: null, sentence }), input), { sentence });
  assert.deepEqual(parseSuggestions(JSON.stringify({ card: null, sentence: null }), input), {});
  assert.deepEqual(parseSuggestions(JSON.stringify({ card, sentence }), { ...input, sentence: false }), {
    card,
  });
  assert.deepEqual(parseSuggestions(JSON.stringify({ card, sentence }), { ...input, card: false }), {
    sentence,
  });
  for (const bad of [
    '[3]',
    '123',
    'null',
    '随便回答',
    '{"sentence":"/handoff"}',
    '{"sentence":"@local"}',
    '{"sentence":"https://example.org"}',
    '{"card":{"question":"选择","options":["一","一"]}}',
    '{"card":{"question":"选择","options":["一",false]}}',
  ]) {
    assert.deepEqual(parseSuggestions(bad, input), {});
  }
});

test('suggestions respect Personal model grants and do not dispatch after a preference change', async () => {
  for (const kind of ['assistant', 'chat'] as const) {
    const view = context();
    view.session.kind = kind;
    view.session.model = 'example';
    const desktop = desktopPrefs();
    let allow = kind !== 'assistant';
    let dispatched = 0;
    const host = {
      config: {
        get: () => ({ desktop, profiles: [{ id: 'p', active: true, model: 'example' }] }),
        model: () => { dispatched++; throw Error('dispatch'); },
      },
      view: () => view,
      extension: {},
      catalog: { get: () => view.session },
      companionAllows: () => allow,
      companionModelAllowed: () => allow,
    };
    const service = new SuggestionService(host as unknown as PiHost);
    const get = () => service.get(view.session.id, 'answer');
    if (!allow) {
      service.settled(view.session);
      allow = true;
      assert.equal(await get(), undefined, 'historical chat cannot gain permission retroactively');
    }
    service.settled(view.session);
    allow = false;
    assert.equal(await get(), undefined);
    allow = true;
    service.settled(view.session);
    desktop.nextStepCard = false;
    assert.equal(await get(), undefined);
    desktop.nextSentence = false;
    service.settled(view.session);
    assert.equal(await get(), undefined);
    desktop.nextSentence = true;
    assert.equal(await get(), undefined);
    service.settled(view.session);
    view.hidePersonalActivity = true;
    assert.equal(await get(), undefined);
    assert.equal(dispatched, 0);
    view.hidePersonalActivity = false;
    service.settled(view.session);
    await assert.rejects(get(), /dispatch/);
    assert.equal(dispatched, 1);
  }
});
