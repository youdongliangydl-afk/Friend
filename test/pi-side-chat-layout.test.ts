import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Session, Settings, View } from '../src/pi/shared';
import { sideHistory } from '../src/pi/renderer/side-history';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { SideChatHistory, alignSideFooter } = await import('../src/pi/renderer/SideChatHistory');
const { Conversation } = await import('../src/pi/renderer/Conversation');
const { Composer } = await import('../src/pi/renderer/Composer');
styles.deregister();

const owner: Session = {
  id: 'main', kind: 'chat', title: '页面布局', workspace: '/project', permission: 'ask',
  pinned: false, created: 1, updated: 2, archived: false, status: 'idle', model: 'basic',
};
const parent: View = {
  session:owner, pending:[], queue:[], tools:[], delta:'',
  messages:[{ id:'source', role:'user', text:'原始需求', at:1 },
    {id:'inherited', role:'assistant', text:'原始答复', at:2}],
};
const branch: Session = {...owner, id:'separate', title:'侧聊', parentId:owner.id, sideHistoryEnd:'inherited'};
const view = (recent: Message[] = []): View => ({...parent, session:branch, messages:[...parent.messages,...recent]});
const noop = () => {};
const act = async () => ({});
const transcript = (model: View, active = true) => h(SideChatHistory, {
  active, view:model, sessions:[owner,branch], parent,
  children: shown => h(Conversation, {view:shown, onOpenUrl:noop, onOpenFile:noop, onQuote:noop, act}),
});
const prefs: Settings = {
  profiles: [{id:'local', model:'basic', baseUrl:'', locked:false, active:true}],
  defaultMode:'steer', permission:'ask', webProvider:'', webConfigured:false,
};
function column(model: View) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{hidden:true}});
  try {
    return render(h('div', {className:'pi-chat-area pi-side-chat'}, transcript(model),
      h(Composer, {side:true, view:model, act, settings:prefs, draft:'', attachments:[],
        setDraft:noop, setAttachments:noop, onSettings:noop, onQuoteChange:noop, focusVersion:0,
        onSend:async()=>{}})));
  } finally {
    if (saved) Object.defineProperty(globalThis,'document',saved);
    else Reflect.deleteProperty(globalThis,'document');
  }
}

test('an empty side conversation keeps a focusable real transcript between its source and its own input', () => {
  const html = column(view());
  assert.match(html,/来自「页面布局」.*新问题.*pi-scroll-shell.*data-side-thread="true".*pi-chat-scroll.*aria-label="侧聊消息".*tabindex="0".*pi-compose-wrap.*侧栏输入消息 · 侧聊.*pi-composer-footer/s);
  assert.doesNotMatch(html,/原始答复|原始需求|开始新的会话|今天想完成什么/);
  assert.equal(html.match(/class="pi-chat-scroll"/g)?.length,1);
  assert.equal(html.match(/<textarea/g)?.length,1);
});

test('long side conversations render all branch turns inside one scroll region, keeping the composer and footer outside', () => {
  const messages: Message[] = Array.from({length:80}, (_,i) => ({
    id:'s'+i, at:10+i, role:i%2 ? 'assistant':'user', text:'侧聊内容第'+i+'条',
  }));
  const model = view(messages);
  const html = column(model);
  assert.equal(html.match(/data-message-id="s\d+"/g)?.length,80);
  assert.match(html,/pi-chat-scroll.*侧聊内容第0条.*侧聊内容第79条.*pi-stream-announcement.*pi-compose-wrap.*pi-composer-footer/s);
  assert.doesNotMatch(html,/原始答复|原始需求|新问题/);
  assert.deepEqual(sideHistory(model,[owner],parent)?.recent,messages);
  assert.deepEqual(model.messages,[...parent.messages,...messages]);
  assert.match(render(transcript(model,false)), /原始需求.*原始答复.*侧聊内容第79条/s);
});

test('the branch can stream independently, and a stale source never drops the actual transcript', () => {
  const model = view([{id:'q',at:10,role:'user',text:'侧聊提问'}]);
  const live = render(transcript({...model, session:{...branch,status:'running'}, delta:'生成中的侧聊答复'}));
  assert.match(live,/侧聊提问.*生成中的侧聊答复/s);
  assert.doesNotMatch(live,/原始答复|新问题/);
  const stale = render(transcript({...model,session:{...branch,sideHistoryEnd:'gone'}}));
  assert.match(stale,/侧聊消息.*原始需求.*原始答复.*侧聊提问/s);
  assert.doesNotMatch(stale,/pi-side-origin/);
});

test('main and child transcripts do not adopt the side panel layout or empty state', () => {
  const main = render(transcript({...parent,messages:[]}, false));
  assert.match(main,/aria-label="会话消息".*开始新的会话/s);
  assert.doesNotMatch(main,/data-side-thread|pi-side-prompt|pi-side-source/);
  const child = render(transcript({...view(),session:{...branch,isChild:true}},false));
  assert.match(child,/原始答复/);
  assert.doesNotMatch(child,/data-side-thread|pi-side-source/);
});

test('side footer follows the measured main status row, releases it in a single pane, and cleans up', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  let height = 31.5, disconnected = false;
  const values = new Map<string,string>();
  const footer = { getBoundingClientRect: () => ({height}) };
  const owner = {
    closest(selector:string) {
      assert.equal(selector, '.pi-main-layout');
      return {querySelector:(query:string) => {
        assert.match(query,/^:scope > \.pi-ordinary-chat > \.pi-compose-wrap > \.pi-composer-footer$/);
        return footer;
      }};
    },
    style:{
      setProperty:(name:string,value:string) => values.set(name,value),
      removeProperty:(name:string) => values.delete(name),
    },
  } as unknown as HTMLElement;
  let measure: () => void = noop;
  class Observer {
    constructor(notify: () => void) { measure = notify; }
    observe(node: unknown, options: ResizeObserverOptions) {
      assert.equal(node,footer);
      assert.equal(options.box,'border-box');
    }
    disconnect() { disconnected = true; }
  }
  Object.defineProperty(globalThis,'ResizeObserver',{configurable:true,value:Observer});
  try {
    const release = alignSideFooter(owner);
    assert.equal(values.get('--side-footer-height'),'31.5px');
    for (const measured of [23,51,0,32]) {
      height = measured;
      measure();
      assert.equal(values.get('--side-footer-height'),measured ? measured+'px' : undefined);
    }
    release?.();
    assert.ok(disconnected);
    assert.equal(values.size,0);
  } finally {
    if (saved) Object.defineProperty(globalThis,'ResizeObserver',saved);
    else Reflect.deleteProperty(globalThis,'ResizeObserver');
  }
});
