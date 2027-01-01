import assert from 'node:assert/strict';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {DesktopDialogue} from '../src/pi/desktop-dialogue';
import {structuredQuoteInput} from '../src/pi/desktop-dialogue-work';
import {WorkQuote, type WorkQuoteHost, type QuoteSource, type QuoteWindow} from '../src/pi/work-quote';
import type {WorkQuoteCard} from '../src/pi/work-quote-contract';

const instruction = '把这份报价跟三千元预算对一下，给我一张明细表，先别发。';
const windowInstruction = '把当前窗口中的报价跟三千元预算对一下，给我一张明细表。';
const quoteText = '灯光 2,400 元\n运输费 480 元';
const owner = 'personal-a';
const request = 'quote-one';

async function fixture(t: import('node:test').TestContext, overrides: Partial<WorkQuoteHost> = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'friend-work-quote-'));
  const directory = join(parent, 'quotes');
  const db = new DatabaseSync(join(parent, 'catalog.sqlite'));
  const opened: string[] = [];
  const host: WorkQuoteHost = {
    db, directory, current: id => id === owner, changed: () => {},
    open: async path => { opened.push(path); }, ...overrides,
  };
  const service = new WorkQuote(host);
  t.after(async () => {
    service.close();
    db.close();
    await rm(parent, {recursive: true, force: true});
  });
  return {service, host, db, opened, directory};
}

function input(service: WorkQuote, text: string, id = request, at = 100, voiceArgs?: Record<string, unknown>) {
  return service.input({owner, request: id, at, text, voice: !!voiceArgs, voiceArgs});
}

async function card<S extends WorkQuoteCard['state']>(service: WorkQuote, state: S, id = request) {
  for (let i = 0; i < 150; i++) {
    const view = service.rows(owner).find(row => row.request === id)?.card;
    if (view?.state === state) return view as Extract<WorkQuoteCard, {state: S}>;
    await delay(4);
  }
  assert.fail('Expected ' + state + ', got ' + JSON.stringify(service.rows(owner)));
}

test('captures only explicit current quote tasks and preserves 029 generic requests', () => {
  assert.equal(structuredQuoteInput('帮我整理报价明细。'), undefined);
  assert.equal(structuredQuoteInput('如果预算3000元，把活动报价整理成明细。'), undefined);
  assert.equal(structuredQuoteInput('把活动报价跟三千元预算对一下，发给财务。'), undefined);
  assert.equal(structuredQuoteInput('把活动报价对一下，给我一张明细表。'), undefined);
  assert.equal(structuredQuoteInput('把活动报价跟三千元预算对一下，给我一张明细表。')?.kind, 'start');
  assert.deepEqual(structuredQuoteInput(windowInstruction), {
    kind: 'start', budget: '三千元', text: '', window: true, explicitWindow: true, title: undefined,
  });
  assert.deepEqual(structuredQuoteInput(instruction + '\n' + quoteText), {
    kind: 'start', budget: '三千元', text: quoteText, window: true, title: undefined,
  });
});

test('W17 and W20 use actual workbooks, isolate revisions, and reject duplicate turns', async t => {
  const {service, opened, directory} = await fixture(t);
  assert.equal(input(service, instruction + '\n' + quoteText, request, 100, {
    op:'quote', source:'dictated', budget:'三千元', rows:quoteText.split('\n'),
  }), true);
  assert.equal(input(service, instruction + '\n别的项目 999 元'), true);
  const first = await card(service, 'ready');
  assert.deepEqual([first.totalCents, first.remainingCents], [288_000, 12_000]);
  assert.equal(service.rows('someone-else').length, 0);
  assert.deepEqual(await service.watchDelivery(owner, request), {
    version: first.file.version, title: '报价明细', budgetMinor: 300_000, currency: 'CNY',
    lines: [{label: '灯光', amountMinor: 240_000}, {label: '运输费', amountMinor: 48_000}],
  });
  await service.act(owner, request, {version: first.version, op: 'open', fileVersion: first.file.version});
  const earlier = await readFile(opened[0]);

  assert.equal(input(service, '这次预算改成 3,200 元。', 'quote-revision', 200), true);
  const newVersion = await card(service, 'ready', 'quote-revision');
  assert.deepEqual([newVersion.totalCents, newVersion.budgetCents, newVersion.remainingCents], [288_000, 320_000, 32_000]);
  assert.deepEqual(newVersion.previous, {version: first.file.version, budgetCents: 300_000, remainingCents: 12_000});
  assert.equal(service.watchVersion(owner, request), undefined);
  await service.act(owner, 'quote-revision', {version: newVersion.version, op: 'open', fileVersion: first.file.version});
  assert.deepEqual(await readFile(opened[1]), earlier);
  assert.equal((await readdir(directory)).filter(file => file.endsWith('.xlsx')).length, 2);
});

test('W18 reads only the selected authorized duplicate and rejects late revoked data', async t => {
  const choices: QuoteSource[] = [
    {id: 'yard', title: '活动报价', detail: '场地组', version: 'aa'},
    {id: 'devices', title: '活动报价', detail: '设备组', version: 'bb'},
  ];
  const reads: string[] = [];
  let valid = true;
  let finish!: (value: {state: 'read'; text: string}) => void;
  const {service, directory} = await fixture(t, {
    sources: (_owner, title, sourceRequest) => {
      assert.equal(title, '活动报价');
      assert.equal(sourceRequest, request);
      return choices;
    },
    sourceCurrent: () => valid,
    read: async (_owner, source) => {
      reads.push(source.id);
      return new Promise(resolve => { finish = resolve; });
    },
  });
  input(service, '把活动报价跟三千元预算对一下，给我一张明细表。');
  const selected = await card(service, 'choose');
  assert.equal(selected.sources.length, 2);
  assert.deepEqual(reads, []);
  const pending = service.act(owner, request, {op: 'select', version: selected.version, id: selected.sources[1].id});
  await assert.rejects(service.act(owner, request, {op: 'select', version: selected.version, id: selected.sources[0].id}));
  valid = false;
  finish({state: 'read', text: quoteText});
  await pending;
  await card(service, 'unavailable');
  assert.deepEqual(reads, ['devices']);
  await assert.rejects(readdir(directory), {code: 'ENOENT'});
});

test('W17–W18 an explicit current-window quote cannot select a different local source', async t => {
  let observation: QuoteWindow | undefined = {
    state: 'read', version: 'live-ticket', target: 'live-window', request: 'approved-look',
    text: quoteText + '\n合计 2880 元', verifiedRows: quoteText.split('\n'),
  };
  let discoveries = 0;
  let reads = 0;
  const {service} = await fixture(t, {
    quoteWindow: () => observation,
    checkWindow: () => {},
    sources: () => {
      discoveries++;
      return [{id: 'other-quote', title: '活动报价', version: 'folder-file'}];
    },
    sourceCurrent: () => true,
    read: async () => {
      reads++;
      return {state: 'read', text: '别的项目 700 元'};
    },
  });
  input(service, windowInstruction);
  assert.equal((await card(service, 'ready')).totalCents, 288_000);
  assert.equal(discoveries, 0);
  assert.equal(reads, 0);

  observation = undefined;
  input(service, windowInstruction, 'needs-original-window');
  const missing = await card(service, 'paused', 'needs-original-window');
  assert.equal(missing.pending, '当前报价窗口');
  assert.equal(missing.resume, true);
  assert.equal(discoveries, 0);

  input(service, '把活动报价跟三千元预算对一下，给我一张明细表。', 'explicit-file');
  assert.equal((await card(service, 'choose', 'explicit-file')).sources[0].title, '活动报价');
  assert.equal(discoveries, 1);
  assert.equal(reads, 0);
});

test('W17 holds a request that names a window and supplies different amounts until the user verifies its source', async t => {
  let window: QuoteWindow = {state: 'read', target: 'approved-window', version: 'before',
    request: 'earlier-look', text: quoteText, verifiedRows: quoteText.split('\n')};
  let verification = '';
  const {service, directory} = await fixture(t, {
    quoteWindow: () => window,
    checkWindow: (_, check) => { verification = check; },
    sources: () => { assert.fail('Conflicting explicitly named sources must not browse the local folder'); },
  });
  input(service, windowInstruction + '\n灯光 1200 元\n运输费 400 元');
  const held = await card(service, 'paused');
  assert.equal(held.pending, '报价来源');
  assert.equal(held.checked, undefined);
  await assert.rejects(readdir(directory), {code: 'ENOENT'});
  service.refreshWindow(owner, 'earlier-look');
  assert.equal(service.rows(owner)[0].card.state, 'paused');
  await service.act(owner, request, {op: 'continue', version: held.version});
  assert.ok(verification);
  window = {...window, request: verification, version: 'new-approval'};
  service.refreshWindow(owner, verification);
  assert.equal((await card(service, 'ready')).totalCents, 288_000);
});

test('W19 never loses a checked line when supplementing a missing charge', async t => {
  const {service} = await fixture(t);
  input(service, instruction + '\n灯光 2,400 元，运输费另计');
  const needed = await card(service, 'needed');
  assert.match(needed.issue.rows?.[0].label ?? '', /运输费/u);
  await service.act(owner, request, {op: 'supply', version: needed.version, text: '灯光 2400 元'});
  const omitted = await card(service, 'needed');
  assert.match(omitted.issue.rows?.[0].label ?? '', /运输费/u);
  await service.act(owner, request, {op: 'supply', version: omitted.version, text: '错误项目 550 元'});
  const corrected = await card(service, 'needed');
  await service.act(owner, request, {op: 'supply', version: corrected.version, text: '运输费：480 元'});
  assert.deepEqual((await card(service, 'ready')).items, [
    {name: '灯光', amountCents: 240_000}, {name: '运输费', amountCents: 48_000},
  ]);
});

test('W19 keeps mixed-currency and duplicate lines blocked until a checked replacement', async t => {
  const {service, directory} = await fixture(t);
  input(service, instruction + '\n灯光 2,400 元\n灯光 2,400 元\n运输费 480 USD');
  const needed = await card(service, 'needed');
  assert.deepEqual(needed.issue.rows?.map(item => item.label), ['灯光', '运输费']);
  await service.act(owner, request, {op: 'supply', version: needed.version, text: '运输费 480 元\n待核金额'});
  const invalid = await card(service, 'needed');
  await service.act(owner, request, {op: 'supply', version: invalid.version, text: '待核金额 100 元\n运输费 480 元'});
  await card(service, 'needed');
  await assert.rejects(readdir(directory), {code: 'ENOENT'});
  const current = await card(service, 'needed');
  await service.act(owner, request, {op: 'supply', version: current.version, text: quoteText});
  await card(service, 'ready');
});

test('W19 requires the owner to resolve a declared total conflict', async t => {
  const {service} = await fixture(t);
  input(service, instruction + '\n' + quoteText + '\n合计 2400 元');
  const needed = await card(service, 'needed');
  await service.act(owner, request, {op: 'supply', version: needed.version, text: quoteText});
  const held = await card(service, 'needed');
  await service.act(owner, request, {op: 'supply', version: held.version, text: quoteText + '\n合计 2880 元'});
  assert.equal((await card(service, 'ready')).totalCents, 288_000);
});

test('029 quote observation binds a complete Work view to the live model, turn and target', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let clock = 100;
  const dialogue = new DesktopDialogue(db, () => clock);
  const observation = (elements: {role: string; label: string; value?: string}[]) => {
    const turn = dialogue.resolve(owner, 'actual-read', '只读取当前窗口中的报价条目。', 'live-route');
    dialogue.observe(turn, {pid: 56, window: 'real-window-token', elements});
  };
  const rows = [
    {role: 'AXStaticText', label: '灯光', value: '2400 元'},
    {role: 'AXStaticText', label: '运输费', value: '480 元'},
    {role: 'AXStaticText', label: '合计', value: '2880 元'},
  ];
  observation([...rows, {role: 'AXButton', label: '下一页'}]);
  assert.equal(dialogue.quoteWindow(owner, 'live-route')?.state, 'paused');
  observation([...rows, {role: 'AXStaticText', label: '安装费 待定'}]);
  assert.equal(dialogue.quoteWindow(owner, 'live-route')?.state, 'paused');
  observation(rows);
  const receipt = dialogue.quoteWindow(owner, 'live-route');
  assert.equal(receipt?.state, 'read');
  assert.match(receipt?.target ?? '', /^[0-9a-f]+$/u);
  assert.equal(receipt?.request, 'actual-read');
  assert.equal(dialogue.quoteWindow(owner, 'different-model'), undefined);
  clock += 600_000;
  assert.equal(dialogue.quoteWindow(owner, 'live-route'), undefined);
});

test('W22 uses the single authorized page counter and preserves its checkpoint through takeover', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const dialogue = new DesktopDialogue(db, () => 100);
  const stamp = 'live-route';
  const quoteRow = {role: 'AXStaticText', label: '灯光', value: '2400 元'};
  const totalRow = {role: 'AXStaticText', label: '合计', value: '2400 元'};
  const first = {role: 'AXStaticText', label: '第 1 页 / 共 2 页'};
  const second = {role: 'AXStaticText', label: '第 2 页 / 共 2 页'};
  const next = {role: 'AXButton', label: '下一页'};
  const previous = {role: 'AXButton', label: '上一页'};
  type Element = {role: string; label: string; value?: string};
  const observe = (id: string, elements: Element[], window = 'original-window') => {
    const turn = dialogue.resolve(owner, id, '只读取当前窗口中的报价条目。', stamp);
    return dialogue.stageObservation(turn, {pid: 56, window, elements});
  };
  const wid = 'first-read';
  const unapproved = observe(wid, [quoteRow, totalRow, first, next]);
  assert.equal(dialogue.quoteWindow(owner, stamp), undefined);
  assert.ok(unapproved);
  unapproved();
  const original = dialogue.quoteWindow(owner, stamp);
  assert.equal(original?.state, 'paused');
  assert.deepEqual(original.page, {current: 1, total: 2});
  assert.equal(original.pending, '第 2 页');

  let verification = '';
  const {service, directory} = await fixture(t, {
    quoteWindow: () => dialogue.quoteWindow(owner, stamp),
    checkWindow: (_, check) => { verification = check; },
    sources: () => { assert.fail('Explicit window source must not ask the local folder'); },
  });
  input(service, windowInstruction);
  const initial = await card(service, 'paused');
  assert.equal(initial.checked, '第 1 页 · 灯光 2400 元');
  assert.equal(initial.pending, '第 2 页');

  // Native ownership is relinquished and the live AX grant is discarded.
  dialogue.forgetObservation(owner);
  service.pauseWindow(owner);
  const takeover = await card(service, 'paused');
  assert.equal(takeover.checked, initial.checked);
  assert.equal(takeover.pending, initial.pending);
  await service.act(owner, request, {op: 'continue', version: takeover.version});
  observe(verification, [quoteRow, totalRow, second, previous], 'other-window')?.();
  service.refreshWindow(owner, verification);
  const otherTarget = await card(service, 'paused');
  assert.equal(otherTarget.checked, initial.checked);
  assert.equal(otherTarget.pending, '核对原报价窗口');
  await service.act(owner, request, {op: 'continue', version: otherTarget.version});
  observe(verification, [quoteRow, totalRow])?.();
  service.refreshWindow(owner, verification);
  const stillPartial = await card(service, 'paused');
  assert.equal(stillPartial.pending, '第 2 页');
  await assert.rejects(readdir(directory), {code: 'ENOENT'});

  await service.act(owner, request, {op: 'continue', version: stillPartial.version});
  const full = [
    quoteRow, {role: 'AXStaticText', label: '运输费', value: '480 元'},
    {role: 'AXStaticText', label: '合计', value: '2880 元'},
    {role: 'AXStaticText', label: '第 1 页 / 共 1 页'},
  ];
  observe(verification, full)?.();
  service.refreshWindow(owner, verification);
  const complete = await card(service, 'ready');
  assert.equal(complete.totalCents, 288_000);
});

test('W22 does not guess a page number or deliver a window missing its full total', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const dialogue = new DesktopDialogue(db, () => 100);
  const row = {role: 'AXStaticText', label: '灯光', value: '2400 元'};
  const total = {role: 'AXStaticText', label: '合计', value: '2400 元'};
  const next = {role: 'AXButton', label: '下一页'};
  const first = {role: 'AXStaticText', label: '第 1 页 / 共 2 页'};
  const second = {role: 'AXStaticText', label: '第 2 页 / 共 2 页'};
  type Element = {role: string; label: string; value?: string};
  const observe = (elements: Element[]) => {
    const turn = dialogue.resolve(owner, 'actual-read', '只读取当前窗口中的报价条目。', 'grant');
    dialogue.observe(turn, {pid: 56, window: 'real-window-token', elements});
    return dialogue.quoteWindow(owner, 'grant');
  };
  const counterOnly = observe([row, total, first]);
  assert.equal(counterOnly?.state, 'paused');
  assert.equal(counterOnly.pending, '第 2 页');
  for (const elements of [
    [row, total, next],
    [row, total, next, first, second],
    [row, total, next, {role: 'AXStaticText', label: '1 / 2'}],
    [row],
  ]) {
    const receipt = observe(elements);
    assert.equal(receipt?.state, 'paused');
    assert.equal(receipt.page, undefined);
    assert.equal(receipt.pending, '完整报价待核对');
  }
});

test('W21–W22 use live route and takeover events, without replaying window actions', async t => {
  let window: QuoteWindow | undefined = {state: 'route', account: '其他模型账户', scope: '本次报价条目'};
  let reviewed = 0;
  let confirmed = 0;
  let verification = '';
  const {service, directory} = await fixture(t, {
    quoteWindow: () => window,
    reviewRoute: () => { reviewed++; }, checkWindow: (_, check) => { confirmed++; verification = check; },
  });
  input(service, instruction);
  const route = await card(service, 'route');
  await service.act(owner, request, {op: 'confirmRoute', version: route.version});
  await assert.rejects(service.act(owner, request, {op: 'confirmRoute', version: route.version}));
  assert.equal(reviewed, 1);
  await assert.rejects(readdir(directory), {code: 'ENOENT'});
  window = {state: 'paused', target: 'original', verifiedRows: [quoteText.split('\n')[0]], pending: '第2页'};
  service.pauseWindow(owner);
  const pause = await card(service, 'paused');
  assert.equal(pause.checked, '灯光 2,400 元');
  await service.act(owner, request, {op: 'continue', version: pause.version});
  assert.equal(confirmed, 1);
  window = {state: 'read', request: 'different-turn', target: 'original', version: 'new-view', text: quoteText};
  service.refreshWindow(owner, 'different-turn');
  assert.equal((await card(service, 'paused')).resume, undefined);
  window = {...window, request: verification, target: 'other-window'};
  service.refreshWindow(owner, verification);
  const wrongWindow = await card(service, 'paused');
  assert.equal(wrongWindow.pending, '核对原报价窗口');
  assert.equal(wrongWindow.checked, '灯光 2,400 元');
  await service.act(owner, request, {op: 'continue', version: wrongWindow.version});
  window = {...window, request: verification, target: 'original', version: 'verified-view', verifiedRows: quoteText.split('\n')};
  service.refreshWindow(owner, verification);
  assert.equal((await card(service, 'ready')).remainingCents, 12_000);
  assert.equal(reviewed, 1);
  assert.equal(confirmed, 2);
});

test('W22 restores the check action after expiry without repeating it or taking a late result', async t => {
  const attempts: string[] = [];
  let window: QuoteWindow = {state: 'paused', target: 'same-window', verifiedRows: ['灯光 2,400 元']};
  const {service} = await fixture(t, {
    quoteWindow: () => window,
    checkWindow: (_, verification) => { attempts.push(verification); },
  });
  input(service, instruction);
  const paused = await card(service, 'paused');
  t.mock.timers.enable({apis: ['setTimeout']});
  await service.act(owner, request, {op: 'continue', version: paused.version});
  assert.deepEqual(attempts.length, 1);
  await assert.rejects(service.act(owner, request, {op: 'continue', version: paused.version}));
  t.mock.timers.tick(120_001);
  const timedOut = service.rows(owner)[0].card;
  assert.equal(timedOut.state, 'paused');
  assert.equal(timedOut.pending, '窗口未核对');
  assert.equal(timedOut.resume, true);

  window = {state: 'read', request: attempts[0], target: 'same-window', version: 'late-view',
    text: quoteText, verifiedRows: quoteText.split('\n')};
  service.refreshWindow(owner, attempts[0]);
  assert.equal(service.rows(owner)[0].card.state, 'paused');
  assert.equal(attempts.length, 1);
  await service.act(owner, request, {op: 'continue', version: timedOut.version});
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  t.mock.timers.reset();
  service.close();
});

test('W23 recovery is read-only, preserves a single file, and leaves missing writes unknown', async t => {
  const {service, host, db, directory} = await fixture(t);
  input(service, instruction + '\n' + quoteText);
  const initial = await card(service, 'ready');
  const oldFile = join(directory, '报价明细-' + initial.file.version + '.xlsx');
  const bytes = await readFile(oldFile);
  const stored = db.prepare('SELECT data FROM pi_work_quote WHERE owner=? AND request=?').get(owner, request);
  const data = JSON.parse(String(stored?.data));
  // Reproduce the exact on-disk state after the file is persisted and
  // before the service has published the ready receipt.
  const writeState = {...data, phase: 'writing', card: {state: 'working', version: data.card.version}, sha256: undefined};
  db.prepare("UPDATE pi_work_quote SET phase='writing',data=? WHERE owner=? AND request=?").run(JSON.stringify(writeState), owner, request);
  const reopened = new WorkQuote(host);
  t.after(() => reopened.close());
  reopened.tick(owner);
  const restored = await card(reopened, 'ready');
  assert.equal(restored.recovered, true);
  assert.equal(restored.file.version, initial.file.version);
  assert.deepEqual(await readFile(oldFile), bytes);
  assert.equal((await readdir(directory)).length, 1);
  db.prepare('INSERT INTO pi_work_quote VALUES (?,?,?,?,?,?,?)').run(owner, 'unknown', 'unknown', 200,
    'writing', data.card.version, JSON.stringify({...writeState, request: 'unknown', root: 'unknown', at: 200, fileId: 'missing'}));
  reopened.tick(owner);
  const unknown = await card(reopened, 'unknown', 'unknown');
  await reopened.act(owner, 'unknown', {version: unknown.version, op: 'check'});
  assert.equal((await card(reopened, 'unknown', 'unknown')).name, '报价明细.xlsx');
  assert.equal((await readdir(directory)).length, 1);
});

test('W24 gates open and watch on exact current workbook content', async t => {
  const {service, host, directory, opened} = await fixture(t);
  input(service, instruction + '\n' + quoteText);
  const original = await card(service, 'ready');
  const output = join(directory, '报价明细-' + original.file.version + '.xlsx');
  await writeFile(output, '金额 0');
  await assert.rejects(service.act(owner, request, {op: 'open', version: original.version, fileVersion: original.file.version}));
  assert.equal(opened.length, 0);
  assert.equal(await service.watchDelivery(owner, request), undefined);
  assert.equal(service.watchVersion(owner, request), undefined);
  service.clear(owner);
  assert.deepEqual(new WorkQuote(host).rows(owner), []);
});

test('037 voice quote rejects mixed sources, implicit permission, and missing model arguments before reads', async t => {
  const {service} = await fixture(t, {
    sources: () => assert.fail('unexpected file lookup'),
    quoteWindow: () => assert.fail('unexpected window lookup'),
  });
  const fields = {op:'quote', budget:'199元'};
  for (const voiceArgs of [undefined, {...fields, source:'files', title:'../报价'},
       {...fields, source:'window', rows:['甲 10元']}, {...fields, source:'window', grant:true},
       {...fields, source:'dictated', rows:[]}, {...fields, source:'dictated', rows:['甲 10元', '']},
       {...fields, source:'dictated', rows:['甲 10元'], title:'乙'}, {op:'confirmRoute'}]) {
    assert.equal(service.input({owner, text:windowInstruction, at:100, request, voice:true, voiceArgs}), false);
  }
  assert.equal(service.rows(owner).length, 0);
});

test('037 model-selected voice source stays bound, and a revised budget creates a new verified workbook', async t => {
  let reads = 0;
  const {service, directory} = await fixture(t, {
    sources: () => assert.fail('window request must not search files'),
    quoteWindow: () => { reads++; return undefined; },
  });
  const fields = {op:'quote', budget:'720元'};
  assert.equal(input(service, '按眼前这份来。', 'screen', 5, {...fields, source:'window'}), true);
  await card(service, 'paused', 'screen');
  assert.equal(reads, 1);
  const transcript = '车费二百一，餐费三百，可用的是七百二十块。帮我做成表看看能省多少。';
  assert.equal(input(service, transcript, request, 10, {
    ...fields, source:'dictated', rows:['车费 210元', '餐费 300元'],
  }), true);
  const first = await card(service, 'ready');
  assert.equal(first.remainingCents, 21000);
  assert.equal(service.rows(owner).find(row => row.request === request)?.text, transcript);
  const revise = {op:'reviseBudget', budget:'600元'};
  assert.equal(input(service, '上限再收紧到六百，重算一遍。', 'next', 12, revise), true);
  const next = await card(service, 'ready', 'next');
  assert.equal(next.previous?.version, first.file.version);
  assert.equal(next.remainingCents, 9000);
  assert.equal(input(service, '改为六百元。', 'late', 600013, revise), false);
  assert.equal((await readdir(directory)).filter(file => file.endsWith('.xlsx')).length, 2);
  assert.equal(reads, 1);
});
