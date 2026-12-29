import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DesktopDialogue } from '../src/pi/desktop-dialogue';
import { FreefallConsent } from '../src/pi/freefall-consent';
import { verifyDesktopDisplay } from '../src/pi/freefall-calculate';
import { desktopPlan } from '../src/pi/freefall-plan';
import { quoteAssignment } from '../src/pi/desktop-dialogue-work';

const target = { bundleId: 'com.apple.calculator', pid: 55, window: 'window-A', title: '算术' };
const route = 'model-one';
const initial = '【语音转写】用计算器算一下，360份材料，每份26元，一共多少钱？';
function setup() {
  const db = new DatabaseSync(':memory:');
  let time = 30_000;
  const clock = () => time;
  let d = new DesktopDialogue(db, clock);
  let id = 0;
  const say = (text: string, owner = 'p', stamp = route) => d.resolve(owner, 'r' + ++id, text, stamp);
  const start = () => d.verified(say(initial), { ...target, value: 9360 });
  const pair = () => {
    start();
    d.verified(say('那四组平摊呢？'), { ...target, value: 2340 });
  };
  return { db, get d() { return d; }, say, start, pair, restart: () => { d = new DesktopDialogue(db, clock); },
    advance: (ms: number) => { time += ms; } };
}

test('use the original verified total across corrections, retaining actual last display and source', () => {
  const s = setup();
  s.start();
  const split = s.say('分三组……等等，四组。');
  assert.equal(split.text, '在计算器计算 9360÷4');
  assert.equal(split.taskId, 'r1');
  assert.deepEqual(split.expectedTarget, { ...target, display: '9360' });
  s.d.verified(split, { ...target, value: 2340 });
  s.restart();
  const correct = s.say('三队……改成六队均分');
  assert.equal(correct.text, '在计算器计算 9360÷6');
  assert.equal(correct.taskId, split.taskId);
  assert.equal(correct.expectedTarget?.display, '2340');
  s.d.verified(correct, { ...target, value: 1560 });
  const follow = s.say('那五队呢');
  assert.equal(follow.expectedTarget?.display, '1560');
  assert.equal(follow.text, '在计算器计算 9360÷5');
  assert.deepEqual(follow.context?.verified, [
    { label: '总额', unit: '元', value: 9360, source: '计算器显示区已核对', expression: '360×26', at: 30000 },
    { label: '每队分摊', unit: '元', value: 1560, source: '计算器显示区已核对', expression: '9360÷6', at: 30000 },
  ]);
  assert.doesNotMatch(JSON.stringify(follow.context), /window-A|pid|token|model-one/);
  const fresh = s.say('给120个包按每个45元核个数');
  assert.equal(fresh.text, '在计算器计算 120×45');
  assert.notEqual(fresh.taskId, split.taskId);
  s.d.verified(fresh, { ...target, value: 5400 });
  assert.equal(s.say('那六组呢').text, '在计算器计算 5400÷6');
  assert.equal(s.say('把这两个数记到价格笔记').note, undefined);
});

test('no guessed results, stale callbacks, changed windows, negated commands or other model histories', () => {
  const s = setup();
  const first = s.say(initial);
  assert.equal(s.say('那四组呢').followup, false);
  assert.throws(() => s.d.verified(first, { ...target, value: 9359 }), /同一窗口/);
  s.start();
  assert.throws(() => s.d.verified(first, { ...target, value: 9360 }), /变化/);
  for (const changed of [{ pid: 7 }, { window: 'window-B' }, { title: '别的窗口' }, { bundleId: 'other' }]) {
    assert.throws(() => s.d.verified(s.say('那四组呢'), { ...target, ...changed, value: 2340 }), /同一窗口/);
  }
  for (const text of ['不要分四组', '他说“那四组呢”', '如果分四组呢', '那四组还是五组', '别点3', '把这个词翻译成英文', '关掉计算器']) {
    assert.equal(s.say(text).followup, false);
  }
  assert.equal(s.say('那四组呢', 'other').context, undefined);
  assert.equal(s.say('那四组呢', 'p', 'model-two').context, undefined);
  assert.equal(s.say('那四组呢', 'p', '').context, undefined);
  const late = s.say('那四组呢');
  s.d.clear('p');
  s.d.verified(late, { ...target, value: 2340 });
  assert.equal(s.say('那四组呢').followup, false);
  s.db.close();
});

test('a follow-on button needs the previous verified window and its display', () => {
  const s = setup();
  assert.equal(s.say('再点4').followup, false);
  const initialClick = s.say('在计算器点击数字3');
  s.d.verified(initialClick, { ...target, value: 3 });
  const next = s.say('再点 4');
  assert.equal(next.text, '在计算器点击数字4');
  assert.equal(next.taskId, initialClick.taskId);
  assert.equal(next.expectedTarget?.display, '3');
  s.d.verified(next, { ...target, value: 34 });
  assert.equal(s.say('再在这个计算器点五').expectedTarget?.display, '34');
  assert.equal(s.say('再点三或四').followup, false);
});

test('resolve the exact note via owner selection, never repeat an interrupted append, preserve unsubmitted draft', () => {
  const s = setup();
  s.pair();
  const lookup = s.say('把这两个数记到「本季活动」的费用备忘录里，再给小白拟一条消息，先别发。');
  const text = '总额 9,360 元\n每组分摊 2,340 元';
  const path = { folder: '本季活动', title: '费用备忘录' };
  assert.equal(lookup.draftOnly, true);
  assert.deepEqual(lookup.note, { ...path, action: 'check', text });
  s.d.beginNote(lookup);
  s.d.noteResult(lookup, { state: 'choose', candidates: [
    { ...path, account: '我的 Mac', extra: 'ignored' }, { ...path, account: 'iCloud' },
    { folder: '其他', title: '无关', account: '我的 Mac' },
  ] });
  s.restart();
  assert.equal(s.say('选本季活动').note, undefined);
  assert.equal(s.say('不要选我的 Mac').note, undefined);
  assert.equal(s.say('选其他').note, undefined);
  const append = s.say('就选本机那份');
  assert.deepEqual(append.note, { ...path, account: '我的 Mac', action: 'append', text });
  s.d.beginNote(append);
  assert.throws(() => s.d.beginNote(append), /变化/);
  s.restart();
  const check = s.say('再来一次。');
  assert.deepEqual(check.note, { ...append.note, action: 'check' });
  s.d.beginNote(check);
  s.d.noteResult(check, { state: 'changed' });
  const same = s.say('把这两个数追加到我的 Mac → 本季活动 → 费用备忘录。');
  assert.equal(same.note?.action, 'check');
  s.d.beginNote(same);
  s.d.noteResult(same, { ok: true, verified: true, state: 'observed' });
  s.restart();
  assert.equal(s.say('再来一次').note?.action, 'check');
  const revise = s.say('消息里只留每组的数，客气一点。');
  assert.equal(revise.note, undefined);
  assert.equal(revise.draftOnly, true);
  assert.match(JSON.stringify(revise.context), /2340/);
  assert.doesNotMatch(String(s.db.prepare('SELECT data FROM pi_desktop_dialogue').get()?.data), /小白|ignored|无关|model-one/);
});

test('same-name lookup cannot write, an explicit no-input result allows a new request', () => {
  const s = setup();
  s.pair();
  const lookup = s.say('把这两个数记到春游交通预算备忘录，再给小白拟消息，先别发');
  assert.equal(lookup.note?.action, 'check');
  s.d.beginNote(lookup);
  s.d.noteResult(lookup, { state: 'choose', candidates: [{ title: '预算备忘录', folder: '春游交通', account: 'Local' }] });
  const append = s.say('选Local');
  assert.equal(append.note?.action, 'append');
  s.d.beginNote(append);
  s.d.noteResult(append, { state: 'changed', verified: false });
  assert.equal(s.say('把两个数记到Local/春游交通/预算备忘录').note?.action, 'append');
});

test('another frontmost document requires a unique title and a matching divisor', () => {
  const s = setup();
  s.start();
  s.d.verified(s.say('那五个人均分呢？'), { ...target, value: 1872 });
  assert.equal(s.say('把总数和七个人各自出多少都接在这份便笺后，别动前文').note, undefined);
  const note = s.say('把总数和五个人各自出多少都接在这份便笺后，别动前文');
  assert.equal(note.note?.app, '便笺');
  assert.equal(note.note?.title, '');
  assert.match(String(note.note?.text), /每人分摊 1,872 元/);
  s.d.beginNote(note);
  s.d.noteResult(note, { state: 'unknown', noteTitle: '讨论记录' });
  assert.equal(s.say('再核对一下').note?.title, '讨论记录');
  assert.equal(s.say('再核对一下').note?.action, 'check');
});

test('background quote handoff allows only same-owner, same-route, recent line items, never OCR or window data', () => {
  const s = setup();
  const ask = '把报价整理成明细，做好告诉我。';
  assert.equal(quoteAssignment('把项目预算中的报价整理成明细，提交到仓库'), false);
  assert.equal(quoteAssignment('不要把报价整理成明细'), false);
  assert.equal(s.say(ask).work, true);
  assert.equal(s.say(ask).workItems, undefined);
  const seen = s.say('看看当前窗口的报价条目和金额');
  const result = { recognized: '图片 12 元', window: 'secret', elements: [
    { role: 'AXStaticText', value: '标准件 300 元' }, { role: 'AXStaticText', label: '运费 12 元' },
    { role: 'AXButton', value: '其他 900 元' }, { role: 'AXTextField', value: '附加 21 元' },
  ] };
  s.d.observe(seen, result);
  assert.deepEqual(s.say(ask).workItems, ['标准件 300 元', '运费 12 元']);
  assert.equal(s.say(ask, 'p', 'model-two').workItems, undefined);
  assert.equal(s.say(ask, 'other').workItems, undefined);
  assert.equal(s.say(ask + '\n打开另一个窗口 2元').workItems, undefined);
  s.advance(600_001);
  assert.equal(s.say(ask).workItems, undefined);
  s.d.observe(seen, result);
  s.d.forgetObservation('p');
  assert.equal(s.say(ask).workItems, undefined);
  s.d.observe(seen, result);
  s.restart();
  assert.equal(s.say(ask).workItems, undefined);
  assert.deepEqual(s.say(ask + '\n物料 300 元\n包装 20 元').workItems, ['物料 300 元', '包装 20 元']);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM pi_desktop_dialogue').get()?.n, 0);
});

test('a compound arithmetic goal needs both same-window observations, including the subtotal', () => {
  const s = setup();
  const turn = s.say('在计算器计算 84×25÷7');
  assert.throws(() => s.d.verified(turn, { ...target, value: 300 }), /同一窗口/);
  assert.throws(() => s.d.verified(turn, { ...target, value: 300, subtotal: 4200 }), /同一窗口/);
  assert.equal(s.say('那三组呢').followup, false);
  s.d.verified(turn, { ...target, value: 300, subtotal: 2100 });
  assert.equal(s.say('那三组呢').text, '在计算器计算 2100÷3');
  assert.equal(s.say('记到聚餐笔记').note?.text, '总数 2,100\n每份分摊 300');
  assert.equal(s.say('把总数和七个人各自出多少都接在这份便笺后，别动前文').note?.app, '便笺');
});

test('only an exact, verified share may complete an explicitly specified draft form', () => {
  const s = setup();
  const ask = '在账目工具把本组金额（元）填为刚才的每组分摊金额，费用备注填为「分组采购」，先别提交';
  assert.equal(s.say(ask).text, '');
  s.pair();
  const form = s.say(ask);
  assert.equal(form.text, ask.replace('刚才的每组分摊金额', '2340'));
  assert.equal(form.expectedTarget, undefined);
  assert.deepEqual(desktopPlan(form.text, '账目工具').steps.map(step => step.input),
    ['本组金额（元）', '2340', '费用备注', '分组采购']);
  assert.equal(s.say(ask.replace('每组', '每人')).text, '');
  assert.equal(s.say(ask.replace('先别提交', '直接提交')).text, '');
  assert.equal(s.say('把本组的分摊金额和备注填好').text, '');
});

test('a queued quote handoff loses access on supersession, expiry and revocation', () => {
  const s = setup();
  const ask = '把报价整理成明细';
  const seen = s.say('看看当前窗口的报价');
  const observe = (value: string) => s.d.observe(seen, { elements: [{ role: 'AXStaticText', value }] });
  observe('普通 40 元');
  const a = s.say(ask);
  observe('普通 50 元');
  const b = s.say(ask);
  assert.equal(a.workItems, undefined);
  assert.deepEqual(b.workItems, ['普通 50 元']);
  s.d.forgetObservation('p');
  assert.equal(b.workItems, undefined);
  observe('普通 60 元');
  const c = s.say(ask);
  s.advance(600_000);
  assert.equal(c.workItems, undefined);
});

test('reopening a closed profile only recovers an interrupted write as a read-only check', t => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-dialogue-'));
  const path = join(dir, 'synthetic.sqlite');
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  let d = new DesktopDialogue(db);
  const say = (request: string, text: string) => d.resolve('p', request, text, 'route-A');
  d.verified(say('a', initial), { ...target, value: 9360 });
  d.verified(say('b', '那四组呢'), { ...target, value: 2340 });
  const append = say('c', '把两个数追加到我的 Mac → 资料 → 成本笔记');
  assert.equal(append.note?.action, 'append');
  d.beginNote(append);
  db.close();
  db = new DatabaseSync(path);
  d = new DesktopDialogue(db);
  const check = say('d', '请再来一次');
  assert.deepEqual(check.note, { ...append.note, action: 'check' });
  assert.equal(check.expectedTarget, undefined);
  assert.notEqual(check.taskId, append.taskId);
  assert.equal(d.resolve('p','e','请再来一次','route-B').note, undefined);
});

test('a cancellation in the draft clause also stops an earlier note request', () => {
  const s = setup();
  s.pair();
  const input = '把两个数追加到本机/季度/成本笔记，再给同事拟消息，等等，别记了';
  assert.equal(s.say(input).note, undefined);
  assert.equal(s.say('把两个数记到季度笔记，先别发').note?.action, 'check');
});

test('preserve original field text, inline quoted items and amount labels', () => {
  const s = setup();
  s.pair();
  const ask = '在结算工具中把本组金额（元）填入「本组分摊」，备注输入「印刷费Ａ，平摊」，先别提交';
  assert.equal(s.say(ask).text, ask.replace('本组分摊', '2340'));
  const quote = s.say('把报价整理成一份明细：印刷费：90元；运费：100元；含税，含运费');
  assert.deepEqual(quote.workItems, ['印刷费:90元', '运费:100元', '含税,含运费']);
  s.d.observe(s.say('查看报价金额'), { elements: [{ role: 'AXStaticText', label: '租金', value: '310 元' }] });
  assert.deepEqual(s.say('把报价整理成明细').workItems, ['租金 310 元']);
});

test('only a delivered, current perception receipt can populate a later Work task', () => {
  const s = setup();
  const seen = s.say('读一下当前窗口的价目表');
  const ask = '把报价整理成明细';
  const stage = (value: string) => s.d.stageObservation(seen, { elements: [{ role: 'AXStaticText', value }] })!;
  const a = stage('打印 80 元');
  assert.equal(s.say(ask).workItems, undefined);
  const b = stage('打印 96 元');
  a();
  assert.equal(s.say(ask).workItems, undefined);
  b();
  assert.deepEqual(s.say(ask).workItems, ['打印 96 元']);
  const c = stage('打印 112 元');
  s.d.forgetObservation('p');
  c();
  b();
  assert.equal(s.say(ask).workItems, undefined);
  const d = stage('打印 120 元');
  s.d.clear('p');
  d();
  assert.equal(s.say(ask).workItems, undefined);
});

test('one multi-key turn preserves the final same-window display and rejects jumps or late receipts', () => {
  const s = setup();
  const turn = s.say('在计算器点击数字7，再点击数字8');
  s.d.verified(turn, { ...target, value: 7 });
  assert.throws(() => s.d.verified(turn, { ...target, window: 'replacement', value: 78 }), /同一窗口/);
  assert.throws(() => s.d.verified(turn, { ...target, value: 88 }), /连续按键/);
  s.d.verified(turn, { ...target, value: 78 });
  const next = s.say('再点9');
  assert.deepEqual(next.expectedTarget, { ...target, display: '78' });
  assert.equal(next.taskId, turn.taskId);
  s.d.verified(next, { ...target, value: 789 });
  assert.throws(() => s.d.verified(turn, { ...target, value: 781 }), /任务已变化/);
  assert.equal(s.say('再点1').expectedTarget?.display, '789');
});

test('an explicit calculator name may continue only the prior verified digit task', () => {
  const s = setup();
  const first = s.say('在计算器点击数字 3');
  const resolve = (text: string) => s.d.resolve('p', 'second', '【语音转写】' + text, route);
  assert.equal(resolve('在计算器点击数字 4').followup, false);
  s.d.verified(first, { ...target, value: 3 });
  for (const text of ['在计算器再点数字4', '再在计算器按数字 4', '再点数字4', '在同一个计算器里，继续点4', '再在这个计算器点4', '继续在同一个计算器里按下数字4']) {
    const turn = resolve(text);
    assert.equal(turn.text, '在计算器点击数字4');
    assert.equal(turn.taskId, first.taskId);
    assert.deepEqual(turn.expectedTarget, { ...target, display: '3' });
    const { display } = turn.expectedTarget;
    assert.throws(() => verifyDesktopDisplay({ elements: [{ id: 'result', value: 8 }] }, display));
    assert.throws(() => s.d.verified(turn, { ...target, window: 'replaced', value: 34 }), /同一窗口/);
  }
  for (const text of ['在计算器点击数字 4', '再在别的应用点击数字4', '在别的应用点击数字4', '在另一个计算器窗口再点数字4', '新任务，在计算器点击数字4',
    '在计算器计算 3×4', '在计算器双击数字4', '在计算器输入数字4', '在计算器点击数字4，取消', '他在计算器点击数字4']) {
    const turn = resolve(text);
    assert.equal(turn.taskId, 'second', text);
    assert.equal(turn.expectedTarget, undefined);
  }
  s.start();
  assert.equal(resolve('在计算器点击数字 4').followup, false);
  assert.equal(resolve('再点数字4').followup, false);
  s.d.verified(s.say('测试板点击数字 3'), { ...target, bundleId: 'org.example.other', value: 3 });
  assert.equal(resolve('在计算器再点数字4').followup, false);
  s.db.close();
});

test('a named continuation cannot bypass expiry, takeover, single-use or replacement checks', async () => {
  for (const scenario of ['same', 'fresh', 'expired', 'stopped', 'once', 'replaced'] as const) {
    let now = 7_000;
    const c = new FreefallConsent(() => now, () => {}, () => route);
    const s = setup();
    const input = (key: string) => s.d.resolve('p', key, key === '3' || scenario === 'fresh' ?
      '在计算器点击数字 ' + key : '在计算器再点数字' + key, route);
    const ask = (id: string, turn: ReturnType<typeof input>, window = target) =>
      c.authorize('p', id, window.bundleId, '计算器', new AbortController().signal, () => true, window, {
        entryId: id, voice: true, taskId: turn.taskId, plan: desktopPlan(turn.text, '计算器'), calculator: true,
      });
    const first = input('3');
    const pending = ask('3', first);
    const expiry = c.view('p')!.expiresAt;
    c.answer('p', c.view('p')!.token, 'freefallAllow', scenario !== 'once');
    await pending;
    s.d.verified(first, { ...target, value: 3 });
    c.end('3');
    if (scenario === 'expired') now = expiry!;
    if (scenario === 'stopped') assert.ok(c.takeOver('p'));
    const next = input('4');
    if (scenario === 'fresh') {
      assert.equal(next.taskId, '4');
      assert.equal(next.expectedTarget, undefined);
    }
    c.admit('p', '4');
    const decision = ask('4', next, scenario === 'replaced' ? { ...target, window: 'new' } : target);
    if (scenario === 'same') {
      assert.equal(c.view('p')?.reused, true);
      assert.equal(c.view('p')?.expiresAt, expiry);
      await decision;
    } else {
      assert.equal(c.view('p')?.phase, 'confirm', scenario);
      c.answer('p', c.view('p')!.token, 'freefallStop');
      await assert.rejects(decision);
    }
    c.invalidate('p');
    s.db.close();
  }
});
