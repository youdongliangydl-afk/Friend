import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import {DictationOrigins} from '../src/pi/dictation-origin';
import {CompanionWindow, type CompanionWindowOptions, type CompanionWindowSend} from '../src/pi/companion-window';
import {companionDraftLimit, type OverlayDraft} from '../src/pi/companion-window-contract';
import type {CompanionPrefs} from '../src/pi/companion-contract';

async function editor(t: TestContext, options: Partial<CompanionWindowOptions> = {}) {
  let owner = 'first';
  const entry = '/synthetic/overlay.html';
  const frame = {url: pathToFileURL(entry).href + '?companion=overlay'};
  const sender = Object.assign(new EventEmitter(), {
    mainFrame:frame, session:{setPermissionCheckHandler(){}, setPermissionRequestHandler(){}},
    isDestroyed:() => false, send() {}, setWindowOpenHandler() {},
  });
  const event = {sender, senderFrame:frame} as unknown as Parameters<CompanionWindow['command']>[0];
  class Window extends EventEmitter {
    webContents = sender;
    visible = false;
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isFocused() { return this.visible; }
    async loadFile() {}
    show() { this.visible = true; }
    hide() { this.visible = false; this.emit('hide'); }
    focus() {}
    destroy() { this.emit('closed'); }
  }
  const turns: CompanionWindowSend[] = [];
  const transfers: OverlayDraft[] = [];
  const issued: {owner:string; text:string; id:string}[] = [];
  const register = (owner:string, text:string) => {
    const id = randomUUID();
    issued.push({owner, text, id});
    return id;
  };
  const calls = {
    service:{active:false, owns:() => false}, detach() {},
    command:async (_surface:string, input:{op:string}) => input.op === 'manual' ? {draft:'通话转写'} : {},
  } as unknown as CompanionWindowOptions['calls'];
  const popup = new CompanionWindow({
    entry, preload:'', available:() => true, owner:() => owner, preferences:() => ({sensing:false} as CompanionPrefs),
    messages:() => [], capture:async () => undefined, listWindows:async () => [], references:() => [], pickFiles:async () => [],
    calls, voiceBlocked:() => false, send:turn => { turns.push(turn); }, openMain:draft => { if (draft) transfers.push(draft); },
    registerDictation:register, dictate:async action => action.action === 'start' ?
      {text:'按住听写', dictationId:register(action.ownerId,'按住听写')} : {},
    ...options,
  }, { BrowserWindow:Window, screen:{getCursorScreenPoint() {}, getDisplayNearestPoint:() =>
    ({workArea:{x:0,y:0,width:1220,height:810}})} } as unknown as ConstructorParameters<typeof CompanionWindow>[1]);
  t.after(() => popup.dispose());
  await popup.open();
  const view = async () => (await popup.command(event,{op:'view'})).view;
  let generation = (await view()).generation;
  const request = (op:string, fields:Record<string,unknown> = {}) => popup.command(event,{op,generation,...fields});
  const text = (op:string, text:string, dictationIds?:string[]) =>
    request(op, {text,...(dictationIds && {dictationIds})});
  return {
    popup, turns, transfers, issued, request, view,
    edit:(s:string, ids?:string[]) => text('draft',s,ids),
    send:(s:string, ids?:string[]) => text('send',s,ids),
    async reopen() { popup.close(); await popup.open(); generation = (await view()).generation; },
    switchOwner(value:string) { owner = value; popup.changed(); },
    dictate:() => popup.dictate(event,{ownerId:owner, token:randomUUID(), generation, action:'start'}),
    manual:() => popup.voiceCommand(event,{ownerId:owner, token:randomUUID(), generation, op:'manual'}),
  };
}

test('037 overlay keeps dictated provenance through edits, reopening and a successful manual submission', async t => {
  const f = await editor(t);
  await f.edit('键入');
  await f.dictate();
  const first = f.issued[0].id;
  await f.edit('键入\n【语音转写】按住听写', [first]);
  const manual = await f.manual();
  assert.equal(manual.draft,'通话转写');
  assert.equal(manual.dictationId,f.issued[1].id);
  const ids = f.issued.map(item => item.id);
  const text = '键入和转写都已编辑';
  await f.edit(text,ids);
  assert.deepEqual((await f.edit(text)).view.dictationIds,ids);
  await f.reopen();
  assert.deepEqual((await f.view()).dictationIds,ids);
  assert.equal((await f.view()).draft,text);
  for (const bad of [undefined, [], [first], [randomUUID()], ids.toReversed(), [first,first]])
    await assert.rejects(f.send(text,bad));
  assert.equal(f.turns.length,0);
  const result = await f.send(text,ids);
  assert.equal(f.turns.length,1);
  assert.equal(f.turns[0].voice,false);
  assert.deepEqual(f.turns[0].dictationIds,ids);
  assert.equal(result.view.draft,'');
  assert.equal(result.view.dictationIds,undefined);
  await assert.rejects(f.edit(text,ids));
  await f.edit(text);
  await f.send(text);
  assert.equal(f.turns[1].dictationIds,undefined);
});

test('037 receipt order, shape and provenance survive a cancelled transfer, then move once with the draft', async t => {
  const f = await editor(t);
  await f.dictate();
  const id = f.issued[0].id;
  await f.edit('转写改稿',[id]);
  for (const bad of [[randomUUID()], [id,randomUUID()], ['x'], [id,id], Array.from({length:33},() => randomUUID())])
    await assert.rejects(f.edit('替换',bad));
  await f.request('openMain');
  assert.deepEqual(f.transfers[0].dictationIds,[id]);
  assert.equal(f.transfers[0].text,'转写改稿');
  await f.reopen();
  assert.throws(() => f.popup.acceptDraft('first',f.transfers[0].ticket));
  assert.deepEqual((await f.view()).dictationIds,[id]);
  await f.request('openMain');
  const ticket = f.transfers[1].ticket;
  assert.throws(() => f.popup.acceptDraft('second',ticket));
  f.popup.acceptDraft('first',ticket);
  assert.throws(() => f.popup.acceptDraft('first',ticket));
  await f.reopen();
  assert.equal((await f.view()).dictationIds,undefined);
  await assert.rejects(f.edit('重放',[id]));
});

test('037 clearing or changing owner invalidates issued receipts, including hidden drafts', async t => {
  const f = await editor(t);
  await f.dictate();
  const id = f.issued[0].id;
  await f.edit('无前缀');
  await assert.rejects(f.send('无前缀'));
  await f.edit('  \n');
  await assert.rejects(f.edit('旧稿',[id]));
  await f.dictate();
  const next = f.issued[1].id;
  await f.edit('新的',[next]);
  f.popup.close();
  f.switchOwner('second');
  f.switchOwner('first');
  await f.reopen();
  assert.equal((await f.view()).draft,'');
  await assert.rejects(f.edit('新的',[next]));
  assert.equal(f.turns.length,0);
});

test('037 failed submissions retain provenance, and a same-text replacement invalidates the outstanding send', async t => {
  let valid: (() => boolean) | undefined;
  let finish!: () => void;
  const f = await editor(t,{send:(_turn,current) => {
    if (!valid) { valid = current; throw Error('拒绝过期回执'); }
    valid = current;
    return new Promise<void>(resolve => { finish = resolve; });
  }});
  await f.dictate();
  const id = f.issued[0].id;
  await f.edit('相同文字',[id]);
  await assert.rejects(f.send('相同文字',[id]),/过期/);
  assert.deepEqual((await f.view()).dictationIds,[id]);
  const sending = f.send('相同文字',[id]);
  assert.equal(valid?.(),true);
  await f.edit('');
  await f.edit('相同文字');
  assert.equal(valid?.(),false);
  finish();
  assert.equal((await sending).view.draft,'相同文字');
  assert.equal((await f.view()).dictationIds,undefined);
});

test('037 failed registration or an oversized insertion cannot reclassify an ordinary keyboard draft', async t => {
  const bad = await editor(t, {registerDictation:() => undefined, dictate:async () => ({text:'未签发'})});
  await assert.rejects(bad.manual());
  await assert.rejects(bad.dictate());
  assert.equal(bad.issued.length,0);
  const f = await editor(t);
  await f.edit('甲'.repeat(companionDraftLimit));
  await assert.rejects(f.dictate(),/草稿过长/);
  await f.edit('原来的键盘文字');
  await f.send('原来的键盘文字');
  assert.equal(f.turns[0].dictationIds,undefined);
});

test('037 manual transcription that finishes after a different overlay opens gets no receipt', async t => {
  let finish!: (value:{draft:string}) => void;
  const calls = {service:{active:false}, detach() {},
    command:() => new Promise(resolve => {finish=resolve;})} as unknown as CompanionWindowOptions['calls'];
  const f = await editor(t,{calls});
  const late = f.manual();
  await f.reopen();
  finish({draft:'迟到转写'});
  await assert.rejects(late);
  assert.equal(f.issued.length,0);
  assert.equal((await f.view()).draft,'');
});

test('037 hosted overlay receipts expire, stay workspace-bound and are consumed once after acceptance', async t => {
  let now = 100, workspace = randomUUID();
  const ledger = new DictationOrigins(owner => owner + '/' + workspace, () => now);
  const accepted: string[] = [];
  const f = await editor(t,{
    dictate:async action => ({text:'口述', dictationId:ledger.issue(action.ownerId,'口述')}),
    send:async (turn, current) => ledger.submit(turn.ownerId, turn.dictationIds ?? [], current!, async valid => {
      assert.ok(valid());
      accepted.push(turn.text);
    }),
  });
  const first = await f.dictate();
  assert.ok(first.dictationId);
  const ids = [first.dictationId];
  await f.edit('删掉前缀后修订',ids);
  const original = workspace;
  workspace = randomUUID();
  await assert.rejects(f.send('删掉前缀后修订',ids));
  workspace = original;
  now += 3600_000;
  await assert.rejects(f.send('删掉前缀后修订',ids));
  assert.deepEqual((await f.view()).dictationIds,ids);
  assert.equal(accepted.length,0);
  await f.edit('');
  const {dictationId} = await f.dictate();
  assert.ok(dictationId);
  await f.edit('新稿',[dictationId]);
  await f.send('新稿',[dictationId]);
  await assert.rejects(ledger.submit('first',[dictationId],() => true,async () => {accepted.push('重发');}));
  assert.deepEqual(accepted,['新稿']);
});
