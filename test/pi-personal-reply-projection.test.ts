import assert from 'node:assert/strict';
import test from 'node:test';
import { personalConversation, personalQuestionQueue, type PersonalFeedback } from '../src/pi/personal-delivery';
import type { Message, QueueItem } from '../src/pi/shared';

const original: Message = {
  id: 'original-entry', at: 1, role: 'user', text: '整理订单\n仅保存本地草稿。',
  personalTurn: { requestId: 'original-request', kind: 'user' },
};
const resumed: Message = {
  id: 'resumed-entry', at: 2, role: 'user', text: original.text,
  personalTurn: { requestId: 'resumed-request', kind: 'user' },
};
const answer: Message = { id: 'answer', at: 3, role: 'assistant', text: '本地草稿已完成。', finalAnswer: true };
const binding = new Map([['resumed-request', original.id]]);
const feedback = (patch: Partial<PersonalFeedback> = {}): PersonalFeedback => ({
  quietRequests: new Set(), reports: [], resumedRequests: binding, ...patch,
});

test('hides the bound panel continuation while keeping the original and the direct answer', () => {
  const shown = personalConversation([original, resumed, answer], feedback());
  assert.deepEqual(shown.messages.map(({ id, text }) => [id, text]), [
    [original.id, original.text], [answer.id, answer.text],
  ]);
  assert.equal(shown.messages[0]?.personalTurn, undefined);
  assert.equal(shown.messages[1]?.finalAnswer, true);
  assert.equal(shown.quiet, false);
  assert.equal(shown.background, false);
});

test('keeps the continuation visible without a binding to an identical visible original', () => {
  const cases: { label: string; history: Message[]; continuation?: Message; context?: PersonalFeedback }[] = [
    { label: 'no persisted binding', history: [original], context: feedback({ resumedRequests: undefined }) },
    { label: 'binding uses a request ID instead of an entry ID', history: [original], context: feedback({
      resumedRequests: new Map([['resumed-request', 'original-request']]),
    }) },
    { label: 'continuation uses another request', history: [original], continuation: {
      ...resumed, personalTurn: { requestId: 'another-request', kind: 'user' },
    } },
    { label: 'continuation lacks Personal metadata', history: [original], continuation: { ...resumed, personalTurn: undefined } },
    { label: 'missing original', history: [] },
    { label: 'original from a prior workspace', history: [{ ...original, priorWorkspace: true }] },
    { label: 'original without Personal metadata', history: [{ ...original, personalTurn: undefined }] },
    { label: 'original is coordination', history: [{ ...original, personalTurn: { requestId: 'coordination', kind: 'coordination' } }] },
    { label: 'similar original text', history: [{ ...original, text: original.text.replace('。', '') }] },
    { label: 'added prefix', history: [original], continuation: { ...resumed, text: '续接：' + original.text } },
    { label: 'added panel supplement', history: [original], continuation: { ...resumed, text: original.text + '\n\n面板补充：用订单项目。' } },
    { label: 'added whitespace', history: [original], continuation: { ...resumed, text: original.text + '\n' } },
  ];
  for (const { label, history, continuation = resumed, context = feedback() } of cases) {
    const shown = personalConversation([...history, continuation, answer], context);
    assert.equal(shown.messages.find(({ id }) => id === continuation.id)?.text, continuation.text, label);
  }
});

test('a hidden continuation still updates quiet and coordination state and retains the delivery report', () => {
  const wake: Message = {
    id: 'wake', at: 4, role: 'user', text: '协调事件', personalTurn: { requestId: 'wake-request', kind: 'coordination' },
  };
  const process: Message = { id: 'process', at: 5, role: 'assistant', text: '协调过程' };
  const report = { id: 'delivery', delegationId: 'resumed-request', at: 6, items: [] };
  const receipts = feedback({ quietRequests: new Set(['resumed-request']), reports: [report] });
  const quiet = personalConversation([original, resumed, answer], receipts);
  assert.deepEqual(quiet.messages.map(({ id }) => id), [original.id, report.id]);
  assert.equal(quiet.quiet, true);
  assert.equal(quiet.background, false);

  const coordinated = personalConversation([original, resumed, answer, wake, process], receipts);
  assert.deepEqual(coordinated.messages.map(({ id }) => id), [original.id, report.id]);
  assert.equal(coordinated.quiet, true);
  assert.equal(coordinated.background, true);
});

test('only the persisted resume binding can hide a pending queue item or show a neutral uncertain notice', () => {
  const pending: QueueItem = {
    id: 'resumed-request', status: 'queued', mode: 'followUp', text: original.text,
    attachments: ['/source/private.txt'], replyTo: { id: 'quoted', role: 'assistant', text: '引用内容' },
  };
  const ordinary: QueueItem = { ...pending, id: 'ordinary-request' };
  assert.deepEqual(personalQuestionQueue([ordinary, pending], feedback()), [ordinary]);

  const uncertain: QueueItem = { ...pending, status: 'uncertain' };
  const [shown] = personalQuestionQueue([uncertain, ordinary], feedback());
  assert.ok(shown);
  assert.equal(shown.id, uncertain.id);
  assert.equal(shown.status, 'uncertain');
  assert.equal(shown.resumedQuestion, true);
  assert.match(shown.text, /待核对.*任务面板/u);
  assert.doesNotMatch(shown.text, /整理订单|仅保存本地草稿/u);
  assert.deepEqual(shown.attachments, []);
  assert.equal(shown.replyTo, undefined);
  assert.equal(uncertain.text, original.text);

  assert.deepEqual(personalQuestionQueue([uncertain]), [uncertain]);
  assert.deepEqual(personalQuestionQueue([{ ...ordinary, resumedQuestion: true }], feedback()), [ordinary]);
});
