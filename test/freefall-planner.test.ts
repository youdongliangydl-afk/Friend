import { strict as assert } from 'node:assert';
import test from 'node:test';
import { macTools, personalDesktopToolNames } from '../src/pi/doro-mac-tools';
import { allowedDesktopAction, desktopIntent, namedApplication, safeDesktopControl, stopDesktopIntent,
  voiceDesktopTools } from '../src/pi/freefall';
import { calculateDesktop, desktopDisplay, verifyDesktopDisplay } from '../src/pi/freefall-calculate';
import { desktopFields, focusField, typedField, verifiedField } from '../src/pi/freefall-fields';
import { actionPreview, desktopCalculation, desktopNotePlan, desktopPlan, matchesDesktopStep } from '../src/pi/freefall-plan';

type Fields = Record<string, unknown>;
const target = { pid: 612, window: 'calculator-window' };
const text = '用算术工作台算一下，137 份，每份 26 元，一共多少钱？';
const initial = { ...target, bundleId: 'org.fixture.Math', app: '算术工作台', title: '普通模式', foregroundIdentity: true };
const planKeys = (input: string, before?: string) => desktopPlan(input, initial.app, initial.title, before)
  .steps.map(step => step.input).join('');

// Small in-memory calculator. New coordinates on every read catch cached
// clicks. The device has no access to the parser's plan or expected values.
function calculator(display = '0', source = text, before?: string) {
  const keys = Array.from('0123456789.+-×÷=');
  let active = false, index = 0, previous = 0, operation = '', fresh = true;
  const events: string[] = [];
  const view = () => ({
    ...initial, frontmost: active, inputMode: active ? 'foreground' : 'needsForeground',
    elements: [
      { role: 'AXStaticText', label: '结果', value: display },
      ...keys.map((key, n) => ({ role: 'AXButton', id: 'key-' + n, label: key === '×' ? '乘以' : key === '=' ? '等于' : key,
        canPress: true, x: n + index, y: 50 })),
    ],
  });
  const plan = desktopPlan(source, initial.app, initial.title, before);
  const run = async (name: string, args: Fields): Promise<Fields> => {
    allowedDesktopAction(source, name, args);
    if (name === 'mac_inspect') { index++; return view(); }
    assert.equal(args.pid, target.pid);
    assert.equal(args.window, target.window);
    if (args.action === 'bringToFront') {
      active = true;
      return { prepared: true, inputSent: false };
    }
    assert.ok(active);
    const key = keys[Number(args.x) - index];
    assert.equal(args.y, 50);
    const label = view().elements.find(item => 'x' in item && item.x === args.x)?.label;
    assert.ok(safeDesktopControl(label, source));
    assert.ok(matchesDesktopStep(plan, events.length, name, args, label));
    events.push(key);
    if (/[0-9.]/u.test(key)) {
      display = fresh ? key : display + key;
      fresh = false;
    } else if (key === '=') {
      const right = Number(display);
      display = String(operation === '×' ? previous * right : operation === '+' ? previous + right :
        operation === '-' ? previous - right : previous / right);
      fresh = true;
    } else {
      previous = Number(display);
      operation = key;
      fresh = true;
    }
    return { ok: true, route: 'freefall', verified: false };
  };
  return { events, view, run, calculate: () => calculateDesktop(source, target, view(), run, before) };
}

test('Final speech accepts Chinese digits and rejects quotes, cancellations and unconfirmed questions', () => {
  for (const phrase of ['在计算器点击数字 三。', '【语音转写】在计算器点三', '在计算器按下数字 3']) {
    const plan = desktopPlan(phrase, '计算器');
    assert.ok(desktopIntent(phrase));
    assert.ok(safeDesktopControl('3', phrase));
    assert.ok(matchesDesktopStep(plan, 0, 'mac_input', { action: 'click' }, '3'));
    assert.ok(!matchesDesktopStep(plan, 0, 'mac_input', { action: 'click' }, '十三'));
    assert.ok(!matchesDesktopStep(plan, 1, 'mac_input', { action: 'click' }, '3'));
  }
  for (const stop of ['别点', '先别点了', '不要继续点击', '别操作了', '等等，别点了']) {
    assert.equal(stopDesktopIntent(stop), true);
    assert.equal(desktopIntent(stop), false);
  }
  for (const phrase of ['不要在计算器点三', '在计算器点三吗？', '为什么在计算器算三乘四？', '他说用计算器算 15×3。',
    '如果用计算器算 15×3 呢', '别点了吗？', '“在计算器里点一下3”', '他让我用计算器算 3×4', '打开原表']) {
    assert.equal(stopDesktopIntent(phrase), false, phrase);
    assert.equal(desktopIntent(phrase), false, phrase);
  }
});

test('Derive bounded multiplication, division, decimal and correction goals from the user turn only', () => {
  assert.equal(desktopIntent(text), true);
  assert.equal(planKeys(text), '137×26=');
  assert.equal(planKeys('在算术工作台计算四百零五乘以二点五'), '405×2.5=');
  assert.equal(desktopCalculation('给120个包按每个45元核个数')?.expected, 5400);
  assert.equal(desktopCalculation('三队……改成六队均分', 5400)?.expected, 900);
  assert.equal(desktopCalculation('分三组……等等，四组。', 5400)?.right, 4);
  assert.equal(desktopCalculation('那十二组呢？', 5400)?.right, 12);
  assert.equal(desktopCalculation('那八人平摊呢', 5400)?.split, true);
  assert.equal(desktopCalculation('在计算器算 1,226 × 12.8')?.expected, 15692.8);
  assert.equal(desktopCalculation('那四组呢'), undefined);
  assert.equal(desktopCalculation('用计算器算一下，每一袋35元，十六袋一共多少')?.expected, 560);
  assert.equal(desktopCalculation('用计算器算一下，二十个，每箱三元'), undefined);
  assert.equal(desktopCalculation('在日历查看 2026-12'), undefined);
  assert.equal(desktopCalculation('改活动名称，改成四组', 28), undefined);
  for (const phrase of ['不要分四组', '三组还是四组', '如果分三组', '分零组', '四组……等等', '分三组还是六组？', '分三组，别算了',
    '在计算器里算 18÷0', '在计算器里算 87+18×4', '在计算器里算 2 张，1 份，每份 90', '在计算器里算 2.1 乘以 4.7 还有12'])
    assert.equal(desktopCalculation(phrase, 5400), undefined, phrase);
  assert.ok(!safeDesktopControl('发送', text, true));
  assert.ok(!safeDesktopControl('乘以并提交', text));
  assert.throws(() => allowedDesktopAction(text, 'mac_input', { action: 'type', text: '26' }));
});

test('Only verified calculator display data can contribute a result', () => {
  const controls = [{ role: 'AXButton', label: '3', canPress: true, x: 22, y: 23 },
    { role: 'AXStaticText', label: '3', x: 22, y: 23 }];
  assert.equal(desktopDisplay({ elements: controls }), undefined);
  assert.equal(desktopDisplay({ elements: [...controls, { role: 'AXStaticText', label: '34,500' }] }), 34500);
  assert.equal(desktopDisplay({ elements: [{ id: 'display', value: '6,45' }] }), undefined);
  assert.equal(desktopDisplay({ elements: [{ role: 'AXStaticText', label: '3' }, { role: 'AXStaticText', label: '33' }] }), undefined);
  assert.throws(() => verifyDesktopDisplay({ elements: [{ id: 'display', value: '33' }] }, '3'));
  assert.throws(() => verifyDesktopDisplay({ elements: controls }, '3'));
});

test('One scoped calculation follows new control positions, reads each click, then continues or corrects from the total', async () => {
  const first = calculator();
  const receipt = await first.calculate();
  assert.equal(receipt.value, 3562);
  assert.equal(receipt.verified, true);
  assert.equal(first.events.join(''), '137×26=');
  const split = calculator('3562', '在算术工作台计算 3562÷2', '3562');
  assert.equal((await split.calculate()).value, 1781);
  assert.equal(split.events.join(''), '÷2=');
  const correction = calculator('1781', '在算术工作台计算 3562÷13', '1781');
  assert.equal((await correction.calculate()).value, 274);
  assert.equal(correction.events.join(''), '3562÷13=');
  const chain = calculator('0', '在算术工作台计算 95×18÷9');
  const output = await chain.calculate();
  assert.equal(output.value, 190);
  assert.equal(output.subtotal, 1710);
  assert.equal(chain.events.join(''), '95×18=÷9=');
});

test('Changed display, different window, ambiguous controls, no-op and interruption never replay or guess', async () => {
  const stale = calculator('900', '在算术工作台计算 3562÷13', '1781');
  await assert.rejects(stale.calculate());
  assert.equal(stale.events.length, 0);
  const forged = calculator();
  await assert.rejects(calculateDesktop(text, { ...target, expression: '1+2' }, forged.view(), forged.run));
  await assert.rejects(calculateDesktop(text, { ...target, allowSensitive: true }, forged.view(), forged.run));
  assert.equal(forged.events.length, 0);
  const view = forged.view();
  view.elements.push(view.elements[2]);
  await assert.rejects(calculateDesktop(text, target, view, forged.run));
  assert.equal(forged.events.length, 0);
  for (const fault of ['target', 'unchanged', 'takeover', 'unverified', 'missingDisplay']) {
    const f = calculator();
    await assert.rejects(calculateDesktop(text, target, f.view(), async (name, args) => {
      const reply = await f.run(name, args);
      if (f.events.length === 1 && fault === 'unverified') return { ...reply, route: 'background' };
      if (f.events.length === 1 && name === 'mac_inspect') {
        if (fault === 'takeover') throw Error('stopped');
        if (fault === 'target') return { ...reply, window: 'another-window' };
        if (fault === 'missingDisplay') return { ...reply, elements: f.view().elements.slice(1) };
        return { ...reply, elements: [{ role: 'AXStaticText', label: '0' }] };
      }
      return reply;
    }));
    assert.deepEqual(f.events, ['1']);
  }
});

test('A note preview and consent refer to one precise path and exact multiline content', () => {
  const note = { action: 'append' as const, bundleId: 'com.apple.Notes', account: '离线', folder: '冬季', title: '记录', text: '第一项\n第二项' };
  const plan = desktopNotePlan(note);
  const preview = actionPreview(plan);
  assert.match(preview.action, /离线 → 冬季 → 记录/u);
  assert.equal(preview.input, note.text);
  assert.ok(matchesDesktopStep(plan, 0, 'mac_note', note));
  assert.ok(!matchesDesktopStep(plan, 0, 'mac_note', { ...note, account: '另一处' }));
  assert.ok(!matchesDesktopStep(plan, 0, 'mac_note', { ...note, text: '第二项' }));
  assert.ok(!matchesDesktopStep(plan, 1, 'mac_note', note));
  const lookup = desktopNotePlan({ ...note, account: undefined });
  assert.equal(lookup.steps[0].kind, 'read');
  assert.ok(!matchesDesktopStep(lookup, 0, 'mac_note', note));
  assert.equal(desktopNotePlan({ ...note, bundleId: 'org.example.Editor', account: undefined, folder: undefined }).steps[0].kind, 'append');
  assert.ok(namedApplication('在便笺中追加文字', 'com.apple.Stickies', 'Stickies'));
  assert.ok(!namedApplication('在便笺里输入「文本编辑」', 'com.apple.TextEdit', 'TextEdit'));
});

test('Explicit multi-field scope binds names, empty controls, focus, positions and readback values', () => {
  const source = '在合成工作台把数量填为「815」，款式填为「梅花 · 蓝」，先别提交。';
  const plan = desktopPlan(source, '合成工作台');
  assert.ok(desktopIntent(source));
  assert.deepEqual(plan.steps.map(step => step.input), ['数量', '815', '款式', '梅花 · 蓝']);
  assert.ok(!desktopFields('在合成工作台把数字填为「1」，密码填为「2」'));
  const field = { role: 'AXTextField', label: '数量', id: 'num', value: '', x: 90, y: 22, canPress: true, editable: true, focused: true };
  const memo = { ...field, label: '款式', id: 'memo', y: 80, focused: false };
  const snapshot = { elements: [field, memo] };
  const click = { action: 'click', x: 90, y: 22 }, type = { action: 'type', text: '815' };
  allowedDesktopAction(source, 'mac_input', click);
  allowedDesktopAction(source, 'mac_input', type);
  assert.throws(() => allowedDesktopAction(source, 'mac_input', { ...type, text: '81' }));
  assert.throws(() => allowedDesktopAction(source, 'mac_input', { action: 'key', key: 'return' }));
  focusField(plan, snapshot, click);
  const pending = typedField(plan, snapshot, type)!;
  assert.equal(pending.id, 'num');
  assert.throws(() => typedField(plan, { elements: [memo, { ...field, focused: false }] }, type));
  assert.throws(() => focusField(plan, { elements: [memo, field, field] }, click));
  assert.throws(() => focusField(plan, { elements: [memo, { ...field, value: '原值' }] }, click));
  assert.throws(() => verifiedField(pending, snapshot));
  assert.throws(() => verifiedField(pending, { elements: [{ ...field, value: '815', x: 91 }] }));
  verifiedField(pending, { elements: [{ ...field, id: 'new', value: '815' }] });
});

test('Task-only tools and sensitive pages cannot stand in for user approval', () => {
  assert.deepEqual([...personalDesktopToolNames].sort(), ['mac_calculate', 'mac_note']);
  for (const name of ['mac_calculate', 'mac_note', 'mac_screenshot']) {
    assert.ok(voiceDesktopTools.has(name));
    const tool = macTools.find(item => item.name === name)!;
    assert.equal(tool.schema.additionalProperties, false);
    assert.ok(!JSON.stringify(tool.schema).includes('allowSensitive'));
  }
  const input = '在测试应用的密码页面点击数字三';
  assert.throws(() => allowedDesktopAction(input, 'mac_input', { action: 'click' }));
  allowedDesktopAction(input, 'mac_input', { action: 'click' }, true);
  assert.ok(safeDesktopControl('3', input, true));
  for (const key of ['提交', '外发', '支付', '登录', '密码', '授权', '发送'])
    assert.ok(!safeDesktopControl(key, '点击' + key, true));
  assert.throws(() => allowedDesktopAction(input, 'mac_input', { action: 'click', allowSensitive: true }, true));
});
