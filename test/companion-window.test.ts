import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PersonalCallViews } from '../src/pi/personal-call-views';
import { createAppPresence } from '../src/pi/app-presence';
import { sources, type CompanionPrefs } from '../src/pi/companion-contract';
import { CompanionWindow, type CompanionWindowOptions, type CompanionWindowSend } from '../src/pi/companion-window';
import { normalizeCompanionShortcut, overlayBounds, overlayExcerpt, type OverlayDraft, type OverlayOperation } from '../src/pi/companion-window-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { FreefallTicketPermission } from '../src/pi/doro-mac-types';
import type { VoiceApproval } from '../src/pi/execution-approval';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';
import type { Message } from '../src/pi/shared';

const entry = '/synthetic/Friend Desktop/index.html';
const target = { bundle: 'test.notes', pid: 341, token: 'sensitive-token', name: '示例应用', title: '示例窗口' };
const firstOwner = 'personal-owner';

type VoiceOptions = ConstructorParameters<typeof PersonalCallViews>[0];
function fixture(overrides: Partial<CompanionWindowOptions> & {
  voiceApproval?:VoiceOptions['approval']; endVoiceDesktop?:VoiceOptions['endVoiceDesktop'];
} = {}) {
  const prefs: CompanionPrefs = {
    welcome: 'complete', name: '', role: '', focus: [], exclude: [], proactive: true, modelId: '',
    important: true, urgent: true, sensing: true, suspended: false, autoContext: true,
    apps: [{ bundle: 'test.notes', name: '示例应用', level: 'content', vision: true }],
    grants: Object.fromEntries(sources.map(kind => [kind, { enabled: false, scope: '', updatedAt: 0 }])) as CompanionPrefs['grants'],
    modelGrants: {}, shortcut: 'Alt+Space', login: false,
  };
  const state = { owner: firstOwner, available: true, voiceBlocked: false, workReadable: true, openedMain: 0 };
  const events: string[] = [];
  const signals: VoiceSignal[] = [];
  const submissions: CompanionWindowSend[] = [];
  const messages: Message[] = [
    { id: 'message-one', role: 'user', at: 1, text: '之前的对话' },
    { id: 'message-tool', role: 'tool', at: 2, text: '不公开的工具运行日志' },
  ];
  let win: FakeWindow | undefined;
  let audio: ((event: ContinuousAudioEvent) => void) | undefined;
  let closes = 0, mutes=0;
  const controls = {
    window: () => win!,
    closes: () => closes, mutes:()=>mutes,
    audio: (event: ContinuousAudioEvent) => audio?.(event),
    focus: (focused:boolean) => { win!.focused = focused; },
  };
  class FakeContents extends EventEmitter {
    zoom = 1;
    getZoomFactor() { return this.zoom; }
    mainFrame = { url: '' };
    session = { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} };
    isDestroyed() { return false; }
    send(channel: string, signal?: unknown) {
      if (channel === 'pi:companionWindowVoiceEvent') signals.push(signal as VoiceSignal);
    }
    setWindowOpenHandler() {}
  }
  class FakeWindow extends EventEmitter {
    webContents = new FakeContents();
    visible = false;
    focused = false;
    destroyed = false;
    constructor() { super(); win = this; events.push('construct'); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    async loadFile(path: string, options: { query: Record<string, string> }) {
      const url = pathToFileURL(path);
      url.search = new URLSearchParams(options.query).toString();
      this.webContents.mainFrame.url = url.href;
    }
    bounds = { x: 0, y: 0, width: 720, height: 68 };
    setBounds(rect: Electron.Rectangle) { this.bounds = rect; }
    getBounds() { return { ...this.bounds }; }
    showInactive() { this.visible = true; events.push('passive'); }
    show() { this.visible = true; events.push('show'); }
    focus() { this.focused = true; events.push('focus'); }
  }
  const shortcuts = new Map<string, () => void>();
  const runtime = {
    BrowserWindow: FakeWindow,
    globalShortcut: {
      register(key: string, handler: () => void) {
        if (key === 'Command+X') return false;
        shortcuts.set(key, handler);
        return true;
      },
      unregister(key: string) { shortcuts.delete(key); },
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 900 } }),
      getDisplayMatching: ({x}: Electron.Rectangle) => ({ workArea: x < 0 ?
        { x: -352, y: 40, width: 352, height: 280 } : { x: 0, y: 0, width: 1280, height: 900 } }),
    },
  } as unknown as ConstructorParameters<typeof CompanionWindow>[1];
  const calls:PersonalCallViews = new PersonalCallViews({
    interpret:voiceFixture().interpret,
    allowed:owner=>state.available && state.owner===owner, blocked:()=>state.voiceBlocked,
    messages:()=>messages,
    send:turn=>{
      const context=popup.consumeVoiceContext(turn.ownerId);
      submissions.push({...turn,voice:true,context});
      messages.push({ id: turn.requestId, role: 'user', at: Date.now(), text: turn.text });
    },
    ended:()=>popup.clearVoiceReference(),
    approval:overrides.voiceApproval, endVoiceDesktop:overrides.endVoiceDesktop,
    device: emit => {
      audio = emit;
      return { async start() {}, close() { closes++; }, async finish() {}, mute() {mutes++}, async resume() {}, stopSpeaking() {}, speak() {} };
    },
  });
  const popup = new CompanionWindow({
    entry, preload: '/synthetic/preload.cjs',
    available: () => state.available,
    owner: () => state.owner,
    preferences: () => prefs,
    messages: owner => { assert.equal(owner, state.owner); return messages; },
    send: turn => { submissions.push(turn); messages.push({ id: turn.requestId, role: 'user', at: Date.now(), text: turn.text }); },
    capture: async input => {
      input.check();
      events.push(input.manual ? 'capture manual' : 'capture automatic');
      if (input.manual) assert.deepEqual(input.target, target);
      assert.equal(input.textOnly, true);
      return { bundle: target.bundle, name: target.name, title: target.title, text: '合成的选中文字', image: 'never projected', at: Date.now() };
    },
    listWindows: async input => { input.check(); events.push('list'); return [target]; },
    calls,
    voiceBlocked: () => state.voiceBlocked,
    openMain: () => { state.openedMain++; },
    references: (_owner, kind) => kind === 'work' && state.workReadable ? [{ key: 'private-task', title: '已授权的会话', reference: { taskId: 'private-task' } }] : [],
    pickFiles: async () => ['/synthetic/材料.txt'],
    ...overrides,
  }, runtime);
  const sender = () => ({ sender: win!.webContents, senderFrame: win!.webContents.mainFrame }) as unknown as Parameters<CompanionWindow['command']>[0];
  const request = (command: unknown) => popup.command(sender(), command);
  const observer=randomUUID();
  const view = async () => {
    const v=(await request({ op: 'view' })).view;
    if(v.open&&v.owner)await popup.voiceCommand(sender(),{ownerId:v.owner,generation:v.generation,token:observer,op:'observe'});
    return v;
  };
  return { popup, prefs, state, sender, request, view, events, messages, submissions, signals, shortcuts, controls, observer, calls };
}

test('voice bounds hug the panel, retain its dragged anchor and scale CSS only once on the current display', async () => {
  const {popup, view, request, controls} = fixture();
  await popup.open();
  const {generation} = await view();
  const win = controls.window();
  const resize = (height: number) => request({op:'resize', layout:'voice', height, generation});
  const editor = win.getBounds();
  assert.equal(editor.width,720);
  await request({op:'resize', layout:'call',height:49,generation});
  assert.equal(win.getBounds().width,568);
  assert.equal(win.getBounds().height,60);
  await resize(49);
  assert.deepEqual(win.getBounds(),{x:373,y:689,width:535,height:49});
  win.setBounds({x:72,y:441,width:535,height:49});
  for (const zoom of [.8,1,1.25,1.5,2]) {
    win.webContents.zoom = zoom;
    const h = Math.ceil(170.5 * zoom);
    await resize(170.5);
    assert.deepEqual(win.getBounds(),{x:72,y:490-h,width:535,height:h});
  }
  // The new width is centered on the dragged window, then clamped to the right edge.
  win.setBounds({x:-352,y:42,width:535,height:98});
  await resize(300);
  assert.deepEqual(win.getBounds(),{x:-320,y:40,width:320,height:280});
  await resize(49);
  assert.deepEqual(win.getBounds(),{x:-320,y:222,width:320,height:98});
  win.webContents.zoom = 1;
  await request({op:'resize',layout:'editor',height:68,generation});
  assert.deepEqual(win.getBounds(),editor);
  popup.close();
  await assert.rejects(resize(49));
  assert.deepEqual(win.getBounds(),editor);
  popup.dispose();
});

test('036-D editor drag survives text growth, alerts and a rejected call without moving other views',async () => {
  const {popup, view, request, controls} = fixture();
  await popup.open();
  const {generation} = await view();
  const win = controls.window(), initial = win.getBounds();
  const resize = async (height:number, layout='editor') => {
    await request({op:'resize',layout,height,generation});
    return win.getBounds();
  };
  // Simulate the OS moving the frameless editor. No renderer coordinates are trusted.
  win.setBounds({x:87,y:462,width:720,height:68});
  for (const height of [95,128,210,95,68,125]) {
    assert.deepEqual(await resize(height),{x:87,y:530-height,width:720,height});
  }
  // The first measurement after a second drag can already be the pre-call prompt.
  win.setBounds({x:101,y:335,width:720,height:125});
  assert.deepEqual(await resize(110,'call'),{x:177,y:350,width:568,height:110});
  assert.deepEqual(await resize(49,'voice'),{x:194,y:411,width:535,height:49});
  assert.deepEqual(await resize(95),{x:101,y:365,width:720,height:95});
  assert.deepEqual(await resize(68),{x:101,y:392,width:720,height:68});
  // A separate opening follows the pointer again. A late old resize cannot move it.
  popup.close();
  await popup.open();
  assert.deepEqual(win.getBounds(),initial);
  await assert.rejects(resize(110));
  assert.deepEqual(win.getBounds(),initial);
  popup.dispose();
});

test('036-D auto-fit clamps on the dragged display and does not accumulate displacement near the top',async () => {
  const {popup,view,request,controls} = fixture();
  await popup.open();
  const {generation} = await view();
  const win = controls.window();
  const resize = async (height:number) => {
    await request({op:'resize',layout:'editor',height,generation});
    return win.getBounds();
  };
  win.setBounds({x:410,y:2,width:720,height:68});
  for (let round=0;round<3;round++){
    assert.deepEqual(await resize(140),{x:410,y:0,width:720,height:140});
    assert.deepEqual(await resize(68),{x:410,y:2,width:720,height:68});
  }
  win.setBounds({x:620,y:861,width:720,height:68});
  assert.deepEqual(await resize(95),{x:560,y:805,width:720,height:95});
  win.setBounds({x:-536,y:107,width:720,height:95});
  assert.deepEqual(await resize(450),{x:-336,y:40,width:320,height:280});
  assert.deepEqual(await resize(68),{x:-336,y:134,width:320,height:68});
  popup.dispose();
});

test('global accelerator rebind keeps the previous registration when occupied and cleans up on quit', async () => {
  const { popup, shortcuts, view, events } = fixture();
  assert.equal(normalizeCompanionShortcut(' Ctrl + Option + P '), 'Control+Alt+P');
  for (const invalid of ['Space', 'Shift+Space', 'Alt+Option+X', 'Command+B+A', 'Macro+F1']) {
    assert.throws(() => normalizeCompanionShortcut(invalid), /快捷键/u);
  }
  popup.updateShortcut('OptION+Space');
  assert.throws(() => popup.updateShortcut('Cmd+X'), /已被占用/u);
  assert.deepEqual([...shortcuts.keys()], ['Alt+Space']);
  shortcuts.get('Alt+Space')!();
  await delay(0);
  assert.equal((await view()).open, true);
  assert.deepEqual(events.slice(0, 4), ['capture automatic', 'construct', 'show', 'focus']);
  popup.updateShortcut('Cmd+Shift+F5');
  assert.deepEqual([...shortcuts.keys()], ['Shift+Command+F5']);
  popup.dispose();
  assert.equal(shortcuts.size, 0);
});

test('dedicated renderer uses the Personal owner, one-shot context and isolated sender validation', async () => {
  const { popup, prefs, request, view, sender, submissions } = fixture();
  await popup.open();
  const { generation, messages, reference } = await view();
  assert.deepEqual(messages.map(message => message.id), ['message-one']);
  assert.equal(reference?.excerpt, '合成的选中文字');
  assert.doesNotMatch(JSON.stringify(reference), /never projected|test.notes/u);
  const actual = sender();
  await assert.rejects(popup.command({ ...actual, sender: {} as typeof actual.sender }, { op: 'view' }), /悬浮窗来源/u);
  await assert.rejects(popup.command({ ...actual, senderFrame: { url: actual.senderFrame?.url } as typeof actual.senderFrame }, { op: 'view' }), /悬浮窗来源/u);
  const original = actual.senderFrame!.url;
  Object.assign(actual.senderFrame!, { url: pathToFileURL(entry).href });
  await assert.rejects(request({ op: 'view' }), /悬浮窗来源/u);
  Object.assign(actual.senderFrame!, { url: original });
  await assert.rejects(request({ op: 'send', generation, text: '伪造会话', ownerId: 'another-owner' }), /无效/u);
  const text = '给我一段开场白';
  await request({ op: 'draft', generation, text });
  await request({ op: 'send', generation, text, referenceId: reference?.id });
  assert.equal(submissions[0].ownerId, firstOwner);
  assert.equal(submissions[0].text, text);
  assert.deepEqual(submissions[0].context?.categories, ['apps', 'context']);
  assert.match(submissions[0].context?.text ?? '', /合成的选中文字/u);
  assert.equal((await view()).reference, undefined);
  assert.equal((await view()).draft, '');
  await assert.rejects(request({ op: 'send', generation, text, referenceId: reference?.id }), /草稿已变化/u);
  popup.close();
  assert.equal(submissions[0].context?.current(), true);
  prefs.apps[0].level = 'deny';
  assert.equal(submissions[0].context?.current(), false);
  popup.dispose();
});

test('manual lookup binds an opaque ID and window content is loaded only after confirmation', async () => {
  const { popup, prefs, request, view, events, state } = fixture();
  prefs.autoContext = false;
  await popup.open();
  const { generation, reference } = await view();
  assert.equal(reference, undefined);
  const listed = await request({ op: 'choices', generation, kind: 'window' });
  assert.doesNotMatch(JSON.stringify(listed.choices), /sensitive-token|test.notes|合成的选中文字/u);
  assert.equal(events.includes('capture manual'), false);
  const selected = (await request({ op: 'choose', generation, id: listed.choices![0].id })).view.reference;
  assert.equal(selected?.excerpt, '合成的选中文字');
  assert.equal(events.includes('capture manual'), true);
  await request({ op: 'remove', generation });
  assert.equal((await view()).reference, undefined);
  const work = await request({ op: 'choices', generation, kind: 'work' });
  assert.doesNotMatch(JSON.stringify(work.choices), /private-task/u);
  state.workReadable = false;
  await assert.rejects(request({ op: 'choose', generation, id: work.choices![0].id }), /引用已变化/u);
  popup.dispose();
});

test('a private step invalidates the entire earlier window list before a reference is attached', async () => {
  const { popup, prefs, request, view, events } = fixture();
  prefs.autoContext = false;
  await popup.open();
  const { generation, privacyRevision } = await view();
  const listed = await request({ op: 'choices', generation, kind: 'window' });
  popup.privateStep(firstOwner);
  assert.notEqual((await view()).privacyRevision, privacyRevision);
  await assert.rejects(request({ op: 'choose', generation, id: listed.choices![0].id }), /引用已变化/u);
  assert.equal(events.includes('capture manual'), false);
  assert.equal((await view()).reference, undefined);
  popup.dispose();
});

test('a dismissed picker aborts the outstanding selected-window read', async () => {
  let readSignal: AbortSignal | undefined;
  let release: (() => void) | undefined;
  const { popup, prefs, request, view } = fixture({ capture: async input => {
    readSignal = input.signal;
    await new Promise<void>(done => { release = done; });
    return { bundle: target.bundle, name: target.name, text: '过期的内容', at: Date.now() };
  } });
  prefs.autoContext = false;
  await popup.open();
  const { generation } = await view();
  const listed = await request({ op: 'choices', generation, kind: 'window' });
  const choosing = request({ op: 'choose', generation, id: listed.choices![0].id });
  await request({ op: 'cancelChoices', generation });
  assert.equal(readSignal?.aborted, true);
  release?.();
  await assert.rejects(choosing, /悬浮窗或引用已变化/u);
  assert.equal((await view()).reference, undefined);
  popup.dispose();
});

test('a grant change while taking the pre-focus snapshot discards the pending context', async () => {
  let release: (() => void) | undefined;
  const { popup, prefs, view, events } = fixture({ capture: async () => {
    await new Promise<void>(done => { release = done; });
    return { bundle: target.bundle, name: target.name, text: '已经撤回的内容', at: Date.now() };
  } });
  const opening = popup.open();
  assert.equal(events.includes('focus'), false);
  prefs.apps[0].level = 'deny';
  release?.();
  await opening;
  assert.equal((await view()).open, true);
  assert.equal((await view()).reference, undefined);
  popup.dispose();
});

test('collapsing the last view mutes the call synchronously and preserves the unsent draft', async () => {
  const { popup, request, view, sender, controls, state, submissions, signals, observer } = fixture();
  await popup.open();
  const { generation, reference } = await view();
  const text = '未发送的输入';
  await request({ op: 'draft', generation, text });
  const identity = {observer, ownerId: firstOwner, generation, token: randomUUID() };
  state.voiceBlocked = true;
  await assert.rejects(popup.voiceCommand(sender(), { ...identity, op: 'start' }), /结束已有语音/u);
  state.voiceBlocked = false;
  await popup.voiceCommand(sender(), { ...identity, op: 'start', referenceId: reference?.id });
  controls.audio({ type: 'final', id: 'one', text: '把这些整理成一句开场白' });
  await delay(760);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].voice, true);
  assert.match(submissions[0].context?.text ?? '', /合成的选中文字/u);
  assert.equal((await view()).reference, undefined);
  controls.audio({ type: 'final', id: 'two', text: '将这句话也放在明天的开场白' });
  await delay(760);
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1].context, undefined);
  controls.audio({ type: 'partial', text: '我正在说' });
  await request({ op: 'close', generation });
  controls.audio({ type: 'final', id: 'three', text: '挂断后的音频' });
  assert.equal(controls.mutes(), 1);
  assert.equal(controls.closes(),0);
  assert.equal(popup.isVoiceActive, true);
  assert.equal(submissions.length, 2);
  await popup.open();
  const reopened=await view();
  assert.equal(reopened.draft,text);
  assert.ok(signals.some(e=>e.type==='state'&&e.mode==='muted'));
  await popup.voiceCommand(sender(),{...identity,generation:reopened.generation,op:'close'});
  assert.equal(controls.closes(),1);
  state.owner = 'replacement-owner';
  popup.changed();
  assert.equal((await view()).open, false);
  await popup.open();
  assert.equal((await view()).draft, '');
  popup.dispose();
});

test('approval from the overlay resolves the single existing action only for the current focused call', async () => {
  let pending:VoiceApproval|undefined;
  const decided:{requestId:string; allow:boolean}[]=[];
  const { popup, view, sender, controls, signals, submissions, observer } = fixture({
    voiceApproval:{
      pending:scope=>pending && scope.owner===firstOwner && scope.requestIds.has(pending.requestId) ? pending : undefined,
      decide:(scope,snapshot,allow)=>{
        assert.equal(scope.owner,firstOwner);
        assert.ok(scope.callId);
        assert.equal(snapshot.version,'revision-one');
        decided.push({requestId:snapshot.requestId,allow});
        pending=undefined;
        return 'rejected';
      },
      revoke:()=>{pending=undefined},
    },
  });
  try {
    await popup.open();
    const { generation }=await view();
    const identity={observer,ownerId:firstOwner,generation,token:randomUUID()};
    await popup.voiceCommand(sender(),{...identity,op:'start'});
    controls.audio({type:'final',id:'handoff',text:'整理这周的周报'});
    await delay(760);
    assert.equal(submissions.length,1);
    pending={actionId:'existing-action',requestId:submissions[0].requestId,version:'revision-one',
      count:12,unit:'份文件',target:'旧版导出',consequence:'永久删除',expiresAt:Date.now()+60_000};
    popup.changed(firstOwner);
    for (let attempt=0; attempt<20 && !signals.some(signal=>signal.type==='approval'&&signal.approval); attempt++) await delay(25);
    const notice=signals.find(signal=>signal.type==='approval'&&signal.approval);
    assert.ok(notice?.type==='approval'&&notice.approval);
    assert.match(notice.approval.label,/永久删除 12 份文件/);
    const request={...identity,op:'approval' as const,approvalId:notice.approval.id,decision:'deny' as const};
    controls.focus(false);
    await assert.rejects(popup.voiceCommand(sender(),request));
    controls.focus(true);
    await assert.rejects(popup.voiceCommand(sender(),{...request,token:randomUUID()}));
    await assert.rejects(popup.voiceCommand(sender(),{...request,generation:generation-1}));
    assert.deepEqual(decided,[]);
    await popup.voiceCommand(sender(),request);
    await assert.rejects(popup.voiceCommand(sender(),request));
    assert.deepEqual(decided,[{requestId:submissions[0].requestId,allow:false}]);
  } finally { popup.dispose(); }
});

test('voice without reference consent keeps window context in the text draft until dismissed', async () => {
  const { popup, request, view, sender, controls, submissions, observer } = fixture();
  await popup.open();
  const { generation, reference } = await view();
  assert.ok(reference?.automatic);
  const text = '请等我核对后再整理';
  await request({ op: 'draft', generation, text });
  const identity = {observer, ownerId: firstOwner, generation, token: randomUUID() };
  await popup.voiceCommand(sender(), { ...identity, op: 'start' });
  controls.audio({ type: 'final', id: 'one', text: '帮我想想评审会的开场白' });
  await delay(780);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].context, undefined);
  assert.equal((await view()).reference?.id, reference.id);
  await popup.voiceCommand(sender(), { ...identity, op: 'close' });
  assert.equal(controls.closes(), 1);
  assert.equal((await view()).draft, text);
  await request({ op: 'remove', generation });
  await assert.rejects(popup.voiceCommand(sender(), {
    ...identity, op: 'start', referenceId: reference.id, token: randomUUID(),
  }), /引用已变化/u);
  await request({ op: 'send', generation, text });
  assert.equal(submissions[1].context, undefined);
  popup.dispose();
});

test('removing a pending voice reference invalidates late transcription without submitting the draft', async () => {
  const { popup, request, view, sender, controls, submissions, observer } = fixture();
  await popup.open();
  const { generation, reference } = await view();
  await request({ op: 'draft', generation, text: '未完成的文字' });
  await popup.voiceCommand(sender(), {
    observer, ownerId: firstOwner, generation, token: randomUUID(), op: 'start', referenceId: reference?.id,
  });
  controls.audio({ type: 'partial', text: '帮我总结' });
  await request({ op: 'remove', generation });
  assert.equal(controls.closes(), 1);
  assert.equal(popup.isVoiceActive, false);
  controls.audio({ type: 'final', id: 'one', text: '帮我总结评审材料' });
  await delay(780);
  assert.equal(submissions.length, 0);
  assert.equal((await view()).reference, undefined);
  assert.equal((await view()).draft, '未完成的文字');
  popup.dispose();
});

test('an explicitly selected file survives hide without leaking its local path to the renderer', async () => {
  const { popup, request, view, submissions, state } = fixture();
  await popup.open();
  const generation = (await view()).generation;
  const selection = (await request({ op: 'pickFile', generation })).view.reference;
  assert.equal(selection?.title, '材料.txt');
  assert.doesNotMatch(JSON.stringify(selection), /synthetic/u);
  await request({ op: 'openMain', generation });
  assert.equal(state.openedMain, 1);
  assert.deepEqual(popup.draftFiles(firstOwner), ['/synthetic/材料.txt']);
  assert.deepEqual(popup.draftFiles('unrelated-owner'), []);
  await popup.open();
  const reopened = await view();
  assert.equal(reopened.reference?.id, selection?.id);
  await request({ op: 'send', generation: reopened.generation, text: '', referenceId: selection?.id });
  assert.deepEqual(submissions[0].attachments, ['/synthetic/材料.txt']);
  assert.deepEqual(popup.draftFiles(firstOwner), []);
  popup.dispose();
});

test('overlay expansion stays inside the cursor display, with a fixed lower edge', () => {
  const area = {x:-1280,y:50,width:1280,height:720};
  const line = overlayBounds(area,'editor',68), expanded = overlayBounds(area,'editor',640);
  assert.equal(line.x, -1000);
  assert.equal(line.width,720);
  assert.equal(expanded.y + expanded.height, line.y + line.height);
  assert(expanded.y >= area.y && expanded.height > line.height);
  assert.equal(overlayExcerpt('第一句。接下来第二句。'), '第一句。');
  assert.equal(overlayExcerpt('第一段\n第二段'),'第一段');
});

test('the main window can receive an unsent selection with its image once, preserving the grant boundary', async () => {
  let incoming: OverlayDraft | undefined;
  const path='/synthetic/captures/picture.png';
  const {popup,request,view,prefs,submissions}=fixture({
    openMain: draft => {incoming=draft;},
    pasteImage:(owner, data, mime)=>{
      assert.equal(owner,firstOwner);
      assert.equal(mime,'image/png');
      assert.deepEqual(data,new Uint8Array([1,2]));
      return path;
    },
  });
  await popup.open();
  const {generation,reference} = await view();
  await request({op:'draft',generation,text:'图中第二条\n帮我看看'});
  await assert.rejects(request({op:'pasteImage',generation,path,mime:'image/png',data:new Uint8Array()}),/无效/u);
  const pasted=await request({op:'pasteImage',generation,mime:'image/png',data:new Uint8Array([1,2])});
  assert.equal(pasted.view.attachments?.[0].title,'picture.png');
  assert.doesNotMatch(JSON.stringify(pasted),/synthetic\/captures/u);
  assert.deepEqual(popup.draftFiles(firstOwner),[path]);
  await assert.rejects(request({op:'send',generation,text:pasted.view.draft,referenceId:reference?.id,attachmentIds:['another-id']}),/已变化/u);
  await request({op:'openMain',generation});
  assert(incoming && reference);
  assert.equal(incoming.text,'图中第二条\n帮我看看');
  assert.deepEqual(incoming.attachments,[path]);
  assert.equal(incoming.reference?.excerpt,'合成的选中文字');
  const ticket=incoming.ticket;
  assert.throws(()=>popup.acceptDraft('other',ticket),/已变化/u);
  assert.throws(()=>popup.acceptDraft(firstOwner,'other'),/已变化/u);
  popup.acceptDraft(firstOwner,ticket);
  assert.deepEqual(popup.draftFiles(firstOwner),[]);
  assert.throws(()=>popup.acceptDraft(firstOwner,ticket),/已变化/u);
  const context=popup.mainReference(firstOwner,reference.id).context;
  assert.equal(context?.current(),true);
  prefs.apps[0].level='deny';
  assert.equal(context?.current(),false);
  assert.throws(()=>popup.mainReference(firstOwner,reference.id),/已变化/u);
  popup.releaseReference(firstOwner,reference.id);
  prefs.apps[0].level='content';
  assert.throws(()=>popup.mainReference(firstOwner,reference.id),/已变化/u);
  assert.equal(submissions.length,0);
  popup.dispose();
});

test('a dismissed handoff preserves the draft, invalidates its token, and never moves text between owners',async()=>{
  let ticket='';
  const {popup,request,view,state}=fixture({openMain:d=>{ticket=d?.ticket ?? '';}});
  await popup.open();
  const {generation}=await view();
  await request({op:'draft',generation,text:'留在原处'});
  await request({op:'openMain',generation});
  await popup.open();
  assert.equal((await view()).draft,'留在原处');
  assert.throws(()=>popup.acceptDraft(firstOwner,ticket),/已变化/u);
  popup.close();
  state.owner='new-owner';
  await popup.open();
  assert.equal((await view()).draft,'');
  popup.dispose();
});

test('dictation ignores late recognition after private interruption and never dispatches a turn',async()=>{
  let finish!: (value:{text:string})=>void;
  const events:string[]=[];
  const {popup,view,sender,submissions, observer }=fixture({
    dictate:async a=>{
      events.push(a.action);
      if(a.action==='start')return new Promise(resolve=>{finish=resolve;});
      return {};
    },
  });
  await popup.open();
  const keys={observer,ownerId:firstOwner,token:randomUUID(),generation:(await view()).generation};
  const run=popup.dictate(sender(),{...keys,action:'start'});
  assert(popup.isVoiceActive);
  await assert.rejects(popup.voiceCommand(sender(),{...keys,op:'start'}),/已有语音/u);
  await popup.dictate(sender(),{...keys,token:randomUUID(),action:'stop'});
  assert.deepEqual(events,['start']);
  popup.privateStep(firstOwner);
  finish({text:'已过期'});
  assert.deepEqual(await run,{});
  assert.deepEqual(events,['start','cancel']);
  assert(!popup.isVoiceActive);
  assert.equal(submissions.length,0);
  popup.dispose();
});

test('private call rejects resume until the native controller clears it and ignores stale audio',async()=>{
  let op: OverlayOperation | undefined;
  const {popup,request,view,sender,controls,submissions, observer }=fixture({operation:()=>op});
  await popup.open();
  const {generation,reference}=await view();
  await request({op:'draft',generation,text:'原文字'});
  const keys={observer,ownerId:firstOwner,token:randomUUID(),generation};
  await popup.voiceCommand(sender(),{...keys,op:'start',referenceId:reference?.id});
  op={phase:'private',token:'private',app:'原应用',title:'不可见的窗口'};
  assert.equal(popup.privateStep(firstOwner),true);
  assert.equal(controls.closes(),1);
  controls.audio({type:'final',id:'late',text:'暂停期间'});
  assert.doesNotMatch(JSON.stringify(await view()),/原文字|不可见的窗口|示例窗口|原应用|之前的对话/u);
  await assert.rejects(popup.voiceCommand(sender(),{...keys,op:'resume'}));
  await assert.rejects(request({op:'choices',kind:'window',generation}));
  op=undefined;
  popup.changed(firstOwner);
  controls.audio({type:'final',id:'still-late',text:'尚未恢复'});
  assert.equal(submissions.length,0);
  assert.equal((await view()).draft,'原文字');
  assert.equal((await view()).reference,undefined);
  await popup.voiceCommand(sender(),{...keys,op:'resume'});
  controls.audio({type:'final',id:'current',text:'讲一个故事'});
  await delay(760);
  assert.equal(submissions.length,1);
  assert.equal(submissions[0].context,undefined);
  assert.doesNotMatch(submissions[0].text,/暂停期间|尚未恢复/u);
  popup.dispose();
});

test('a desktop operation opens passively without sensing and only the current token can stop it',async()=>{
  let op:OverlayOperation|undefined={phase:'active',app:'示例',token:'active'};
  let stops=0;
  const {popup,request,view,events}=fixture({operation:()=>op,stopOperation:()=>{
    stops++;op=undefined;
  }});
  popup.changed(firstOwner);
  await delay(0);
  assert.deepEqual(events,['construct','passive']);
  const {generation}=await view();
  await assert.rejects(request({op:'stopOperation',generation,token:'old'}));
  await request({op:'stopOperation',generation,token:'active'});
  await assert.rejects(request({op:'stopOperation',generation,token:'active'}));
  assert.equal(stops,1);
  popup.changed(firstOwner);
  assert(!(await view()).open);
  popup.dispose();
});

test('one-time overlay approval is pinned to a visible, unchanged host projection and cannot broaden consent',async()=>{
  const accepted:string[]=[],reviewed:string[]=[],denied:string[]=[];
  const change={phase:'confirm' as const,app:'计算工具',token:'first',action:'点击数字',input:'7',allowOnce:true as const,
    expiresAt:Date.now()+120_000};
  let current:OverlayOperation=change;
  const f=fixture({operation:()=>current,
    allowOperation:(owner,token)=>{assert.equal(owner,firstOwner);accepted.push(token);},
    reviewOperation:(_owner,token)=>{reviewed.push(token);},
    stopOperation:(_owner,token)=>{denied.push(token);}});
  f.popup.changed(firstOwner);await delay(0);
  const {generation,operation}=await f.view();
  assert.equal(operation?.input,'7');
  const allow={op:'allowOperation',generation,token:change.token};
  await assert.rejects(f.request(allow)); // passive and not focused
  await f.popup.open();
  await assert.rejects(f.request({...allow,allowSimilar:true}));
  await assert.rejects(f.request({...allow,op:'allowPerception'}));
  await assert.rejects(f.request({...allow,generation:generation-1}));
  current={...change,input:'9'};
  await assert.rejects(f.request(allow));
  assert.deepEqual(accepted,[]);
  await f.view();
  await f.request(allow);
  await assert.rejects(f.request(allow));
  assert.deepEqual(accepted,['first']);
  current={...change,token:'second',input:'不在小窗核准的正文',allowOnce:undefined};
  assert.doesNotMatch(JSON.stringify(await f.view()),/不在小窗核准的正文/u);
  await assert.rejects(f.request({...allow,token:'second'}));
  await f.request({op:'reviewOperation',generation,token:'second'});
  await f.request({op:'stopOperation',generation,token:'second'});
  assert.deepEqual([reviewed,denied],[['second'],['second']]);
  f.popup.dispose();
});

test('region review binds the actual model, bounds and time and never grants input or an entire window',async()=>{
  const allowed:string[]=[];
  const region={x:8,y:16,width:150,height:42,windowWidth:640,windowHeight:480};
  const target:OverlayOperation={phase:'confirm',token:'view',app:'示例',perceptionOnly:true,perception:'region',
    scopeLabel:'一处局部画面',perceptionRegion:region,modelLabel:'本机模型',expiresAt:Date.now()+30_000};
  let current=target;
  const f=fixture({operation:()=>current,allowPerception:(_owner,token)=>{allowed.push(token);}});
  await f.popup.open();
  const {generation,operation}=await f.view();
  assert.deepEqual(operation?.perceptionRegion,region);
  const allow={op:'allowPerception',token:'view',generation};
  await assert.rejects(f.request({...allow,op:'allowOperation'}));
  current={...target,modelLabel:'其他模型'};
  await assert.rejects(f.request(allow));
  current={...target,perceptionRegion:{...region,y:50}};
  await assert.rejects(f.request(allow));
  for(const other of [{perception:'window' as const},{expiresAt:Date.now()-10},{modelLabel:undefined},{uncertain:true}]){
    current={...target,...other};
    await f.view();await assert.rejects(f.request(allow));
  }
  assert.deepEqual(allowed,[]);
  current=target;await f.view();await f.request(allow);
  await assert.rejects(f.request(allow));
  assert.deepEqual(allowed,['view']);
  f.popup.dispose();
});

test('review does not hang up. The idle grant can be revoked while the overlay remains in a call',async()=>{
  const ended:string[][]=[],revoked:string[]=[],reviews:string[]=[];
  let operation:OverlayOperation|undefined;
  const session={app:'计算工具',title:'原窗口',actions:['点击数字'],token:'session'};
  const f=fixture({operation:()=>operation,session:()=>session,
    reviewOperation:(_owner,token)=>{reviews.push(token);},
    revokeSession:(_owner,token)=>{revoked.push(token);},
    endVoiceDesktop:(_owner,requests)=>ended.push([...requests])});
  await f.popup.open();
  const {generation}=await f.view();
  const keys={observer:f.observer,ownerId:firstOwner,token:randomUUID(),generation};
  await f.popup.voiceCommand(f.sender(),{...keys,op:'start'});
  f.controls.audio({type:'final',id:'one',text:'在计算器点击数字 6'});
  await delay(760);
  operation={phase:'confirm',app:'计算工具',token:'review'};
  await f.request({op:'reviewOperation',generation,token:'review'});
  assert.deepEqual(reviews,['review']);
  assert.equal(f.popup.isVoiceActive,true);
  operation=undefined;
  assert.deepEqual((await f.view()).session,session);
  await assert.rejects(f.request({op:'revokeSession',generation,token:'old'}));
  await f.request({op:'revokeSession',generation,token:'session'});
  assert.deepEqual(revoked,['session']);
  operation={phase:'private',app:'隐藏',token:'protected'};
  f.popup.privateStep(firstOwner);
  assert.equal((await f.view()).session,undefined);
  assert.deepEqual(ended,[]);
  await f.popup.voiceCommand(f.sender(),{...keys,op:'close'});
  assert.deepEqual(ended,[[f.submissions[0].requestId]]);
  f.popup.dispose();
});

test('ticket review is one use by default and remembers only the exact reviewed ticket on explicit opt-in', async () => {
  let operation: OverlayOperation = {
    token: 'ticket-one', phase: 'confirm', app: '票夹', title: '我的预约',
    action: '查看详情', scopeLabel: '只读场次与入口', modelLabel: '本机模型',
    allowOnce: true, expiresAt: Date.now() + 8_000,
    ticket: {label:'东馆周六特展', stage:'review', canRemember:true},
  };
  const accepted: [string, true | undefined][] = [];
  const f = fixture({operation: () => operation, allowOperation: (_owner, token, remember) => {
    accepted.push([token, remember]);
  }});
  await f.popup.open();
  const {generation} = await f.view();
  const approve = {op:'allowOperation', generation, token:operation.token};
  await assert.rejects(f.request({...approve, rememberTicket: false}), /无效的悬浮窗请求/u);
  await assert.rejects(f.request({...approve, rememberTicket: 'true'}), /无效的悬浮窗请求/u);
  await assert.rejects(f.request({...approve, op:'allowPerception', rememberTicket: true}), /无效的悬浮窗请求/u);
  await f.request(approve);
  await assert.rejects(f.request({...approve, rememberTicket: true}), /已变化/u);
  operation = {...operation, token:'ticket-two'};
  await f.view();
  const second = {...approve, token:operation.token, rememberTicket:true};
  operation = {...operation, title:'变更后的窗口'};
  await assert.rejects(f.request(second), /已变化/u);
  await f.view();
  await f.request(second);
  operation = {...operation, token:'expired', expiresAt:Date.now() - 1};
  await f.view();
  await assert.rejects(f.request({...second, token:operation.token}), /已变化/u);
  operation = {...operation, token:'ordinary', ticket:undefined, expiresAt:Date.now() + 8_000};
  await f.view();
  await assert.rejects(f.request({...second, token:operation.token}), /已变化/u);
  assert.deepEqual(accepted, [['ticket-one', undefined], ['ticket-two', true]]);
  f.popup.dispose();
});

test('ticket revoke and recheck reject stale scope without enabling any operation', async () => {
  let permission: FreefallTicketPermission = {
    token:'permission', app:'票夹', title:'我的预约', label:'东馆周六特展',
    expiresAt:Date.now() + 30_000, status:'active',
  };
  let operation: OverlayOperation = {
    token:'ambiguous', phase:'changed', app:'票夹',
    ticket:{label:'东馆周六特展', stage:'ambiguous', choices:[{id:'matinee',label:'周六 14:00'}]},
  };
  const actions: string[] = [];
  const f = fixture({
    ticketPermission:() => permission, operation:() => operation,
    revokeTicketPermission:(_owner, token) => { actions.push('revoke:' + token); permission = {...permission, status:'revoked'}; },
    chooseTicket:(_owner, token, choiceId) => { actions.push(token + ':' + choiceId); },
    dismissTicket:(_owner, token) => { actions.push('dismiss:' + token); },
  });
  await f.popup.open();
  const {generation, ticketPermission} = await f.view();
  assert.equal(ticketPermission?.status, 'active');
  const revoke = {op:'revokeTicketPermission', generation, token:permission.token};
  const choose = {op:'chooseTicket', generation, token:operation.token, choiceId:'matinee'};
  await assert.rejects(f.request({...choose, choiceId:'unknown'}), /已变化/u);
  await assert.rejects(f.request({...choose, choiceId:'recheck'}), /已变化/u);
  operation = {...operation, ticket:{label:'东馆周六特展',stage:'ambiguous',choices:[{id:'matinee',label:'周六 16:00'}]}};
  await assert.rejects(f.request(choose), /已变化/u);
  await f.view();
  await f.request(choose);
  const stopped = {...operation, token:'handed-back', phase:'stopped' as const,
    ticket:{label:'东馆周六特展', stage:'handedBack' as const, result:'已打开详情，入口尚未核实'}};
  operation = stopped;
  await f.view();
  await f.request({...choose, token:stopped.token, choiceId:'recheck'});
  await f.request({op:'dismissTicket', generation, token:stopped.token});
  const revoked = await f.request(revoke);
  assert.equal(revoked.view.ticketPermission?.status, 'revoked');
  await assert.rejects(f.request(revoke), /已变化/u);
  permission = {...permission, status:'active', expiresAt:Date.now() - 1};
  await assert.rejects(f.request(revoke), /已变化/u);
  operation = {...operation, phase:'private'};
  const privateView = await f.view();
  assert.equal(privateView.ticketPermission, undefined);
  assert.equal(privateView.operation?.ticket, undefined);
  await assert.rejects(f.request({...choose, token:operation.token, choiceId:'recheck'}), /已变化/u);
  assert.deepEqual(actions, ['ambiguous:matinee', 'handed-back:recheck', 'dismiss:handed-back', 'revoke:permission']);
  f.popup.dispose();
});

test('typed overlay submissions keep the draft on failure and while asynchronous work is pending', async () => {
  let complete: (() => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  let valid: (() => boolean) | undefined;
  const f = fixture({send: (_turn, current) => {
    valid = current;
    return new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  }});
  f.prefs.autoContext = false;
  await f.popup.open();
  const {generation} = await f.view();
  const text = '帮我把约展事项暂停';
  const draft = {op:'draft',generation,text};
  const send = {op:'send',generation,text};
  await f.request(draft);
  const first = f.request(send);
  assert.equal(valid?.(), true);
  assert.equal((await f.view()).draft, text);
  await assert.rejects(f.request(send), /草稿已变化/u);
  fail?.(Error('暂时失败'));
  await assert.rejects(first, /暂时失败/u);
  assert.equal((await f.view()).draft, text);
  const second = f.request(send);
  await f.request({...draft,text:'再改一句'});
  assert.equal(valid?.(), false);
  complete?.();
  assert.equal((await second).view.draft, '再改一句');
  const third = f.request({...send,text:'再改一句'});
  complete?.();
  assert.equal((await third).view.draft, '');
  await f.request(draft);
  const closing = f.request(send);
  f.popup.close();
  assert.equal(valid?.(), false);
  complete?.();
  await closing;
  await f.popup.open();
  assert.equal((await f.view()).draft, '');
  f.popup.dispose();
});

test('menu bar actions pause sensing and computer operations independently', () => {
  const monitor = Object.assign(new EventEmitter(), { isOnBatteryPower: () => false });
  const actions: string[] = [];
  let menu: Electron.MenuItemConstructorOptions[] = [];
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    destroy() { actions.push('destroy'); }
  }
  const runtime = {
    Tray, powerMonitor: monitor,
    Menu: { buildFromTemplate(template: Electron.MenuItemConstructorOptions[]) { menu = template; return {}; } },
    nativeImage: { createFromBitmap: () => ({ isEmpty: () => false, setTemplateImage() {} }) },
    powerSaveBlocker: {},
  } as unknown as Parameters<typeof createAppPresence>[1];
  const presence = createAppPresence({
    show: () => { actions.push('show'); }, assistant() {}, settings() {}, quit: () => { actions.push('quit'); },
    overlay: () => { actions.push('overlay'); }, sensing: pause => { actions.push(`sensing:${pause}`); },
    operations: pause => { actions.push(`operations:${pause}`); },
  }, runtime);
  const working = { menuBar: true, keepAwake: false, running: 1, waiting: 0, scheduled: false };
  const click = (label: string) => {
    const item = menu.find(item => item.label === label);
    assert.ok(item?.click);
    (item.click as () => void)();
  };
  presence.update({ ...working, sensing: 'active', operationsPaused: false, activity: { title: '示例任务' } });
  assert.match(menu[0].label ?? '', /后台运行中/u);
  assert.ok(menu.some(item => item.label === '示例任务'));
  click('暂停主动感知');
  click('暂停电脑操作');
  click('打开主窗口');
  click('打开悬浮窗');
  presence.update({ ...working, sensing: 'paused', operationsPaused: true });
  click('恢复主动感知');
  click('恢复电脑操作');
  click('退出 Friend');
  presence.dispose();
  assert.deepEqual(actions, ['sensing:true', 'operations:true', 'show', 'overlay', 'sensing:false', 'operations:false', 'quit', 'destroy']);
});

test('036-V one personal conversation keeps the reference and draft when both windows are visible',async t=>{
  const f=fixture();
  t.after(()=>{f.calls.service.close();f.popup.dispose()});
  await f.popup.open();
  const {generation,reference}=await f.view();
  assert.ok(reference);
  await f.request({op:'draft',generation,text:'留作草稿'});
  const token=randomUUID();
  await f.popup.voiceCommand(f.sender(),{ownerId:firstOwner,generation,token,observer:f.observer,op:'start',referenceId:reference.id});
  f.controls.audio({type:'partial',text:'根据眼前'});
  await f.request({op:'openMain',generation});
  assert.equal(f.state.openedMain,1);
  assert.ok((await f.view()).open);
  assert.equal(f.submissions.length,0);
  const observer=randomUUID(), events:VoiceSignal[]=[];
  const main={visible:()=>true,focused:()=>true,emit:(event:VoiceSignal)=>events.push(event)};
  await f.calls.command('main',{op:'observe',ownerId:firstOwner,token:observer},main);
  assert.equal(events.find(e=>e.type==='joined')?.token,token);
  assert.ok(events.some(e=>e.type==='state'&&e.subtitle==='根据眼前'));
  f.popup.close();
  assert.equal(f.controls.closes(),0);
  assert.equal(f.controls.mutes(),0);
  f.controls.audio({type:'final',id:'same-utterance',text:'根据眼前的内容写个开场白'});
  await delay(780);
  assert.equal(f.submissions.length,1);
  assert.match(f.submissions[0].context?.text??'',/合成的选中文字/u);
  await f.popup.open();
  const next=await f.view();
  assert.equal(next.draft,'留作草稿');
  assert.equal(f.events.filter(e=>e==='capture automatic').length,1);
  assert.equal(f.signals.findLast(e=>e.type==='joined')?.token,token);
  await f.calls.command('main',{op:'close',ownerId:firstOwner,token,observer},main);
  assert.ok(f.signals.some(e=>e.type==='state'&&e.mode==='ended'));
  assert.equal(f.controls.closes(),1);
});

for (const from of ['overlay','main','both'] as const) {
  test('036-V finishing from '+from+' preserves the same final sentence exactly once',async t=>{
    const f=fixture();
    t.after(()=>{f.calls.service.close();f.popup.dispose()});
    await f.popup.open();
    const {generation}=await f.view();
    const observer=randomUUID(),token=randomUUID();
    const main={visible:()=>true,focused:()=>true,emit:()=>{}};
    const keys={ownerId:firstOwner,observer,token};
    await f.calls.command('main',{...keys,op:'observe',token:observer},main);
    await f.calls.command('main',{...keys,op:'start'},main);
    f.controls.audio({type:'final',id:'turn',text:'这周会议的重点是什么'});
    const finishMain=()=>f.calls.command('main',{...keys,op:'finish'},main);
    const finishOverlay=()=>f.popup.voiceCommand(f.sender(),{...keys,op:'finish',generation,observer:f.observer});
    if(from==='both')await Promise.all([finishMain(),finishOverlay()]);
    else if(from==='main')await finishMain();
    else await finishOverlay();
    assert.equal(f.controls.closes(),1);
    assert.equal(f.submissions.length,1);
    assert.match(f.submissions[0].text,/这周会议的重点是什么/);
    assert.ok(f.submissions[0].closing);
    assert.equal(f.popup.isVoiceActive,false);
  });
}

for (const origin of ['overlay','main'] as const) {
  test('036-V late native hide after reopening cannot detach the muted '+origin+' call', async t=>{
    const f=fixture();
    t.after(()=>{f.calls.service.close();f.popup.dispose()});
    await f.popup.open();
    let generation=(await f.view()).generation;
    await f.request({op:'draft',generation,text:'留在草稿里'});
    const win=f.controls.window(), token=randomUUID(), observer=randomUUID();
    const mainEvents:VoiceSignal[]=[];
    const main={visible:()=>true,focused:()=>true,emit:(event:VoiceSignal)=>mainEvents.push(event)};
    const keys={ownerId:firstOwner,token,observer};
    const overlay=(op:'start'|'resume'|'finish')=>f.popup.voiceCommand(f.sender(),{...keys,generation,observer:f.observer,op});
    await f.calls.command('main',{...keys,op:'observe',token:observer},main);
    if(origin==='main')await f.calls.command('main',{...keys,op:'start'},main);
    else await overlay('start');
    const start=mainEvents.find(e=>e.type==='joined')!;
    f.controls.audio({type:'speech'});
    f.controls.audio({type:'partial',text:'先看这份'});
    for(let i=0;i<3;i++){
      f.popup.close();
      const opening=f.popup.open();
      // A preceding notification can also arrive while open() awaits its renderer.
      if(i===1&&origin==='main')win.emit('hide');
      await opening;
      const view=await f.view();
      assert.ok(view.open);
      assert.equal(view.draft,'留在草稿里');
      generation=view.generation;
      assert.equal(f.signals.findLast(e=>e.type==='joined')?.startedAt,start.startedAt);
      assert.equal(f.signals.findLast(e=>e.type==='state')?.subtitle,'先看这份');
    }
    assert.equal(generation,4);
    f.controls.focus(false);
    win.emit('blur');
    await f.calls.command('main',{...keys,op:'mute'},main);
    const before=f.signals.length;
    assert.equal(f.signals.at(-1)?.type,'state');
    assert.equal(f.signals.findLast(e=>e.type==='state')?.mode,'muted');
    // QA13 h9555c60f: hide(visible=true), show(visible=true) after mute.
    assert.equal(win.isVisible(),true);
    win.emit('hide');
    win.emit('show');
    const current=(await f.request({op:'view'})).view;
    assert.equal(current.open,true);
    assert.equal(current.generation,generation);
    assert.equal(current.draft,'留在草稿里');
    assert.equal(f.calls.visible('overlay',firstOwner),true);
    assert.equal(f.signals.length,before);
    assert.equal(f.controls.mutes(),1);
    assert.equal(f.controls.closes(),0);
    assert.equal(f.submissions.length,0);
    f.controls.focus(true);
    await overlay('resume');
    for(const events of [f.signals,mainEvents]){
      assert.equal(events.findLast(e=>e.type==='state')?.mode,'listening');
      assert.deepEqual([...new Set(events.map(e=>e.token))],[token]);
    }
    if(origin==='overlay')await f.calls.command('main',{...keys,op:'finish'},main);
    else await overlay('finish');
    assert.equal(f.controls.closes(),1);
    assert.equal(f.calls.service.active,false);
    for(const events of [f.signals,mainEvents])assert.equal(events.findLast(e=>e.type==='state')?.mode,'ended');
  });
}

test('036-V real native hide of the last visible view detaches and mutes only once',async t=>{
  const f=fixture();
  t.after(()=>{f.calls.service.close();f.popup.dispose()});
  await f.popup.open();
  const {generation}=await f.view();
  const keys={generation,observer:f.observer,token:randomUUID(),ownerId:firstOwner};
  await f.popup.voiceCommand(f.sender(),{...keys,op:'start'});
  const win=f.controls.window();
  win.hide();
  win.emit('hide');
  assert.equal((await f.request({op:'view'})).view.open,false);
  assert.equal(f.controls.mutes(),1);
  assert.equal(f.calls.visible('overlay',firstOwner),false);
  await assert.rejects(f.popup.voiceCommand(f.sender(),{...keys,op:'resume'}));
  await f.popup.open();
  const next=await f.view();
  assert.ok(next.generation>generation);
  assert.equal(f.signals.findLast(e=>e.type==='state')?.mode,'muted');
  await assert.rejects(f.popup.voiceCommand(f.sender(),{...keys,op:'resume'}));
});

test('036-V stale blur cannot cancel new dictation, actual loss of focus cancels it',async t=>{
  let complete!:(result:{text:string})=>void;
  const actions:string[]=[];
  const f=fixture({dictate:async action=>{
    actions.push(action.action);
    if(action.action==='start')return new Promise(resolve=>{complete=resolve});
    return {};
  }});
  t.after(()=>f.popup.dispose());
  await f.popup.open();
  const generation=(await f.view()).generation;
  const run=f.popup.dictate(f.sender(),{generation,ownerId:firstOwner,token:randomUUID(),action:'start'});
  const win=f.controls.window();
  win.emit('blur');
  assert.equal(f.popup.isDictating,true);
  f.controls.focus(false);
  win.emit('blur');
  assert.equal(f.popup.isDictating,false);
  complete({text:'已经失焦'});
  assert.deepEqual(await run,{});
  assert.deepEqual(actions,['start','cancel']);
});
