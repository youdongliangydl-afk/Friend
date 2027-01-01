import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { evaluateGeneratedCalculator, visibleGeneratedRows, type GeneratedTable, type GeneratedCalculator } from '../src/pi/generated-ui';
import {
  applyEdits, calculatorSnapshot, cardReplies, chronologicalRows, numericFormula, rangeIssue, tableHint, tableSnapshot, undoSelected,
} from '../src/pi/renderer/card-model';
import { attachCard, linkedDraft, pruneCardLinks, publishCalculation } from '../src/pi/renderer/card-draft';
import { confirmChoice, pruneQuestionMemory, questionMemory, reselectAnswer } from '../src/pi/renderer/card-question';
import { reconcileReading } from '../src/pi/renderer/conversation-reading';
import type { Message, Pending, Session, Settings, View } from '../src/pi/shared';
import { desktopPrefs } from '../src/pi/preferences';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { Conversation } = await import('../src/pi/renderer/Conversation');
const { SuggestionSettings } = await import('../src/pi/renderer/SuggestionSettings');
const { InteractiveCard } = await import('../src/pi/renderer/GeneratedUI');
const { Composer } = await import('../src/pi/renderer/Composer').finally(() => styles.deregister());

const session: Session = {
  id: 'work', kind: 'chat', workspace: '/demo', title: '合成用例', created: 1, updated: 2,
  model: 'demo', permission: 'ask', pinned: false, archived: false, status: 'idle',
};
const settings: Settings = {
  profiles: [{ id: 'profile', model: 'demo', baseUrl: '', locked: false, active: true }],
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
};
const view: View = { session, messages: [], delta: '', queue: [], pending: [], tools: [] };
const table: GeneratedTable = {
  title: '活动比较', kind: 'table', columns: [
    { label: '时段', type: 'text' }, { label: '售票', type: 'number', unit: '张' },
  ], rows: [['周二上午', 13], ['周二晚场', 9], ['周二下午', 18], ['周三上午', 20]],
};
const calculator: GeneratedCalculator = {
  title: '成本估算', kind: 'calculator', sliders: [
    { id: 'size', label: '件数', min: 3, max: 30, step: 1, unit: '件', value: 15 },
    { id: 'fee', label: '单价', min: 5, max: 20, step: 1, unit: '元', value: 7 },
  ], metrics: [{ label: '含税合计', unit: '元', formula: 'size * fee + 13' }],
};
const source = 'work:calc';
const question: Pending = {
  id: 'question', kind: 'question', title: '选择合适的时段', detail: '', tool: 'ask_user',
  options: ['上午 09:00–10:00', '下午 14:30–16:00'],
};
const answer: Pending = {
  ...question, id: 'confirm', title: '确认「上午 09:00–10:00」？只记录偏好，不会预约。',
  options: ['确认选择', '取消选择'],
};
const noop = () => {};
const act = async () => ({});
const tool = (input: GeneratedTable | GeneratedCalculator): Message => ({
  role: 'tool', id: 'native', at: 1, text: JSON.stringify(input), tool: 'show_ui',
});
const output: Message = { role: 'assistant', id: 'reply', at: 2, text: '周二下午售票最多。筛选「周二」可比较各场。' };
function conversation(messages: Message[]) {
  return render(h(Conversation, { act, view: { ...view, messages }, onQuote: noop, onOpenFile: noop, onOpenUrl: noop }));
}
function composer(draft: string, pending: Pending[] = []) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  try {
    return render(h(Composer, {
      view: { ...view, session: { ...session, status: pending.length ? 'waiting' : 'idle' }, pending },
      act, settings, draft, setDraft: noop, attachments: [], setAttachments: noop, onSettings: noop,
      onQuoteChange: noop, focusVersion: 0, onSend: async () => { assert.fail(); },
    }));
  } finally {
    if (before) Object.defineProperty(globalThis, 'document', before);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}
afterEach(() => {
  pruneCardLinks(new Set());
  pruneQuestionMemory(new Set());
});

test('native tables surface only actionable quoted filters from the direct response', () => {
  assert.deepEqual(tableHint(table, output.text), { query: '周二', conclusion: '周二下午售票最多。' });
  assert.equal(tableHint(table, '筛选「周」').query, undefined);
  assert.equal(tableHint(table, '只看「不存在」').query, undefined);
  const html = conversation([tool(table), output]);
  assert.match(html, /data-generated-answer="reply"/);
  assert.match(html, /只看周二/);
  assert.match(html, /售票（张）/);
  assert.doesNotMatch(html, /初始估算/);
  const user = { ...output, id: 'next', role: 'user' } as const;
  assert.equal(cardReplies([tool(table), user, output]).byTool.size, 0);
  assert.equal(cardReplies([tool(table), { ...output, backgroundStart: 12 }]).byTool.size, 0);
  assert.equal(cardReplies([{ ...tool(table), error: true }, output]).byTool.size, 0);
});

test('holding an arriving table header preserves the following state, released on the next turn', () => {
  const area = { scrollHeight: 1200, scrollTop: 0, clientHeight: 380 } as HTMLElement;
  const saved = reconcileReading(area, 'work', undefined, 'layout', output, false, 700)!;
  assert.equal(area.scrollTop, 700);
  assert.equal(saved.latest, true);
  const next = reconcileReading(area, 'work', saved, 'layout', output);
  assert.equal(next?.top, 820);
});

test('table draft preserves sorted selection, original values and totals without modifying receipts', () => {
  const rows = structuredClone(table.rows);
  const order = visibleGeneratedRows(rows, '周二', { column: 1, direction: 'descending' });
  assert.deepEqual(order, [2, 0, 1]);
  rows[1][1] = 22;
  const card = tableSnapshot('work:table', table, rows, order, '周二');
  assert.deepEqual(card.changes, ['周二晚场 · 售票 9 → 22']);
  assert.equal(card.summary, '售票 53 张');
  assert.match(card.detail, /来源「活动比较」 · 筛选「周二」 · 已选 3 行.*周二下午.*周二上午.*周二晚场.*53 张.*9 → 22/s);
  assert.doesNotMatch(card.detail, /周三/);
  assert.equal(table.rows[1][1], 9);
  let draft = '请另算折扣。';
  attachCard(card, block => { draft += '\n' + block; });
  const html = composer(draft);
  assert.match(html, /展开明细/);
  assert.match(html, /9 → 22/);
  assert.match(html, /<textarea[^>]*>请另算折扣。\n请按我调整后的数据继续分析。<\/textarea>/);
  assert.doesNotMatch(html, /<textarea[^>]*>[^<]*售票/);
});

test('line trend ordering is separate, conservative and preserves row identities', () => {
  const input = [{ index: 8, label: '周二下午' }, { index: 3, label: '周二上午' }, { index: 0, label: '周二晚场' }];
  assert.deepEqual(chronologicalRows(input)?.map(item => item.index), [3, 8, 0]);
  assert.deepEqual(input.map(item => item.index), [8, 3, 0]);
  for (const labels of [['19:10', '9:00'], ['2025-03-01', '2025-02-28'], ['周日', '周五'], ['下午 2:00', '上午 10:00']])
    assert.deepEqual(chronologicalRows(labels.map(label => ({ label })))?.map(item => item.label), [...labels].reverse());
  for (const labels of [['19:00', '26:30'], ['周一项目', '周二项目'], ['周一', '周一'], ['周六', '13:00'],
    ['2025-02-29', '2025-02-28'], ['周一上午', '周一']])
    assert.equal(chronologicalRows(labels.map(label => ({ label }))), undefined);
  const html = render(h(InteractiveCard, { card: { ...table, view: 'line' }, trialKey: 'work:line' }));
  assert.match(html, /按时段.*保持表格排序/s);
  assert.match(html, /周二上午 · 13 张.*周二下午 · 18 张.*周二晚场 · 9 张/s);
  assert.match(html, /pi-generated-point-hit.*r="15".*pi-generated-point-ring/s);
  assert.match(html, /pi-generated-point-number[^>]*>13 张/);
});

test('arithmetic reads as the current inputs, never the internal slider identifiers', () => {
  assert.equal(numericFormula(calculator, 0, [14, 8]), '14 件 × 8 元 + 13 元');
  assert.equal(numericFormula({ ...calculator, metrics: [{ label: '比例', formula: '(fee - 1e-2) / size' }] }, 0, [11, -1]),
    '((-1 元) − 1e-2) ÷ 11 件');
  assert.deepEqual(evaluateGeneratedCalculator(calculator, [15, 7]), [118]);
  const message = { ...output, text: '合计 118 元。' };
  const html = conversation([tool(calculator), message]);
  assert.match(html, /pi-generated-formula[^>]*>15 件 × 7 元 \+ 13 元/);
  assert.match(html, /pi-card-initial[^>]*>初始估算/);
  assert.match(html, /合计 118 元。/);
  assert.doesNotMatch(html, /size \* fee/);
  assert.equal(cardReplies([tool(calculator), { ...message, error: true }]).estimates.size, 0);
});

test('input errors distinguish step, missing numbers, minimum and maximum, with one-click bounds only when valid', () => {
  const slider = calculator.sliders[0];
  assert.equal(rangeIssue(slider, '31').bound, 30);
  assert.equal(rangeIssue(slider, '31').reason, '最多 30 件，超出 1 件。');
  assert.equal(rangeIssue(slider, '1').bound, 3);
  assert.equal(rangeIssue(slider, '1').reason, '最少 3 件，还差 2 件。');
  assert.deepEqual(rangeIssue(slider, ''), { guide: '请输入 3 到 30 之间的整数。' });
  assert.equal(rangeIssue(slider, '12.5').bound, undefined);
  assert.match(rangeIssue({ ...slider, step: 0.5 }, '8.25').guide, /步长 0.5/);
});

test('reset blocks sending until the user decides, with only card values replaced even beside matching user text', () => {
  const old = calculatorSnapshot(source, calculator, [23, 8]);
  const reset = calculatorSnapshot(source, calculator, [15, 7]);
  let raw = '保留我写的 197 元，预算再核对。';
  attachCard(old, block => { raw += '\n' + block; });
  assert.equal(linkedDraft('work', raw).blocked, false);
  assert.equal(linkedDraft('another', raw).entries.length, 0);
  publishCalculation('other:calc', reset);
  assert.equal(linkedDraft('work', raw).blocked, false);
  publishCalculation(source, reset);
  const stale = linkedDraft('work', raw);
  assert.ok(stale.blocked);
  const html = composer(raw);
  assert.match(html, /卡片与草稿不一致.*保留 197 元.*更新为 118 元/s);
  assert.match(html, /class="pi-send-button"[^>]*disabled/);
  const fresh = stale.change(0, 'update');
  assert.match(fresh, /^保留我写的 197 元.*件数=15 件.*单价=7 元.*合计=118 元/s);
  assert.doesNotMatch(fresh, /件数=23 件/);
  assert.equal(linkedDraft('work', fresh).blocked, false);
  assert.equal(linkedDraft('work', fresh).change(0, 'remove'), stale.body);
});

test('keeping a draft applies to one comparison only, including invalid or same-result updates', () => {
  const old = calculatorSnapshot(source, calculator, [15, 8]);
  const different = calculatorSnapshot(source, calculator, [20, 6]);
  let text = '';
  attachCard(old, block => { text = block; });
  publishCalculation(source, different);
  assert.ok(linkedDraft('work', text).blocked);
  assert.match(composer(text), /保留草稿参数/);
  assert.equal(linkedDraft('work', text).change(0, 'keep'), text);
  assert.equal(linkedDraft('work', text).blocked, false);
  publishCalculation(source, undefined);
  assert.ok(linkedDraft('work', text).blocked);
  assert.equal(linkedDraft('work', text).change(0, 'update'), text);
  publishCalculation(source, different);
  assert.ok(linkedDraft('work', text).blocked);
  pruneCardLinks(new Set());
  assert.equal(linkedDraft('work', text).body, text);
});

test('the question owns the active editor, the normal draft remains intact, and approval cards stay separate', () => {
  const approval = { id: 'approval', kind: 'approval', risk: 'execute', title: '执行命令', detail: '示例' } as const;
  const html = composer('留给下一轮', [question, approval]);
  assert.equal(html.split(question.title).length, 2);
  assert.match(html, /直接回复这个问题/);
  assert.match(html, /改为补充下一轮要求/);
  assert.match(html, /data-answering="true" inert=""/);
  assert.match(html, /留给下一轮/);
  assert.match(html, /data-work-approval="true" data-request-id="approval".*?执行命令.*?拒绝.*?批准本次/s);
  assert.doesNotMatch(html, />等待批准</);
  assert.doesNotMatch(html, /输入你的回答/);
  assert.equal(confirmChoice({ ...answer, kind: 'approval' }, { options: question.options!, value: question.options![0] }), undefined);
});

test('confirmation names the exact matched choice once, keeps raw option values and can request a different choice', () => {
  const memory = questionMemory(session.id, JSON.stringify([session.workspace, undefined]));
  const choice = { options: question.options!, value: question.options![0] };
  memory.choice = choice;
  const state = confirmChoice(answer, choice);
  assert.deepEqual(state?.alternatives, [question.options![1]]);
  assert.equal(state?.confirm, '确认选择');
  assert.equal(state?.cancel, '取消选择');
  assert.equal(reselectAnswer(question.options![1]), '改选为「下午 14:30–16:00」，请重新确认。');
  const html = composer('保留草稿', [answer]);
  assert.equal(html.split(answer.title).length, 2);
  assert.match(html, /换个时段.*取消选择.*确认上午场/s);
  assert.equal(confirmChoice(answer, { ...choice, options: [...choice.options, '上午 10:30–11:00'] })?.label,
    '确认 上午 09:00–10:00');
  assert.doesNotMatch(html, /直接回复这个问题/);
  assert.equal(confirmChoice({ ...answer, title: '请选择其他时段' }, choice), undefined);
  assert.equal(questionMemory(session.id, 'next-turn').choice, undefined);
});

test('identical cards and matching pasted prose retain independent ownership', () => {
  const a = calculatorSnapshot(source, calculator, [19, 8]);
  const b = calculatorSnapshot('work:second', calculator, [19, 8]);
  let raw = '原回复\n' + a.detail;
  const append = (part: string) => { raw += '\n' + part; };
  attachCard(a, append);
  attachCard(b, append);
  const edited = linkedDraft('work', raw);
  assert.deepEqual(edited.entries.map(s => s.saved.source), [source, 'work:second']);
  assert.equal(edited.body, ['原回复', a.detail, a.request, b.request].join('\n'));
  publishCalculation(source, calculatorSnapshot(source, calculator, [15, 7]));
  const next = linkedDraft('work', raw);
  assert.deepEqual(next.entries.map(item => item.mismatch), [true, false]);
  const updated = linkedDraft('work', next.change(0, 'update'));
  assert.equal(updated.body, edited.body);
  assert.equal(updated.entries[1].saved.detail, b.detail);
  assert.notEqual(updated.entries[0].saved.detail, a.detail);
});

test('two pending questions keep independent text and ordinary countdown controls', () => {
  const memory = questionMemory(session.id, JSON.stringify([session.workspace, undefined]));
  memory.replies.set(question.id, '仅给第一条');
  memory.replies.set('second', '仅给第二条');
  const second = { ...question, id: 'second', title: '另一个问题' };
  const html = composer('保留下一轮原话', [{ ...question, recommendedOption: question.options![0],
    questionDeadline: Date.now() + 10000, questionPolicy: 'auto' }, second]);
  assert.match(html, /仅给第一条/);
  assert.match(html, /届时系统将选 A.*改为手动/s);
  assert.match(html, /其他时间/);
  assert.doesNotMatch(html, /仅给第二条/);
  assert.match(composer('留在原处', [second]), /仅给第二条/);
  assert.equal(memory.replies.get(question.id), '仅给第一条');
  assert.equal(questionMemory('another', 'other').replies.size, 0);
});

test('suggestion search exposes independent switches, while countdown stays opt-in and configurable', () => {
  const prefs = desktopPrefs();
  const initial = render(h(SuggestionSettings, { prefs, busy: false, change: noop }));
  assert.match(initial, /下一句建议.*下一步建议卡片.*倒计时后自动代答/s);
  assert.doesNotMatch(initial, /等待秒数/);
  const enabled = render(h(SuggestionSettings, {
    prefs: { ...prefs, questionMode: 'auto', questionWaitSeconds: 37 }, busy: false, change: noop,
  }));
  assert.match(enabled, /等待秒数[^>]*value="37"/);
  const filtered = render(h(SuggestionSettings, {
    prefs: { ...prefs, nextSentence: false, nextStepCard: false }, busy: false, change: noop, onlySuggestions: true,
  }));
  assert.doesNotMatch(filtered, /已停止生成建议|checked=""/);
  assert.match(filtered, /下一句建议.*下一步建议卡片/s);
  assert.doesNotMatch(filtered, /自动代答/);
  assert.equal(filtered.match(/role="switch"/g)?.length, 2);
});

test('automatic choices appear beneath the original question outside the folded execution history', () => {
  const receipt: Message = {
    id: 'auto', role: 'tool', at: 1, tool: 'ask_user', text: '系统已代选 A',
    automaticChoice: { question: '本页如何排序？', option: '按时间' },
  };
  const html = conversation([receipt, output]);
  assert.match(html, /<\/details>.*系统代选记录.*本页如何排序？.*系统已代选 A · 按时间/s);
  assert.doesNotMatch(conversation([{ ...receipt, automaticChoice: undefined }, output]), /系统代选记录/);
});

test('inline edits preserve original rows, flag invalid numbers and undo only the selected changes', () => {
  const edits = { '1:1': '19', '0:0': '临时调整', '2:1': '不是数字', '3:1': '25' };
  const changed = applyEdits(table, edits);
  assert.equal(changed.rows[1][1], 19);
  assert.equal(changed.rows[2][1], null);
  assert.deepEqual([...changed.invalid], ['2:1']);
  assert.equal(table.rows[2][1], 18);
  const restored = applyEdits(table, undoSelected(edits, new Set([0, 1, 2])));
  assert.deepEqual(restored.rows.slice(0, 3), table.rows.slice(0, 3));
  assert.equal(restored.rows[3][1], 25);
  assert.equal(restored.invalid.size, 0);
});
