import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkContentTab } from '../src/pi/renderer/WorkTools';
import { dropIndex, moveTab, orderedTabs, readTabOrder, saveTabOrder, startTabDrag }
  from '../src/pi/renderer/work-tab-order';

const kinds = ['browser','terminal','files','files','repository','side'] as const;
const items = kinds.map<WorkContentTab>((kind, i) => ({
  kind, id: '/private/path?token=' + i, title: '同名', selected:i === 3,
  onSelect:assert.fail, onClose:assert.fail,
}));
test('manual order moves files, Git and conversation tabs, preserving live instances and selection', () => {
  assert.equal(orderedTabs(items,[]), items);
  const [web,term,a,b,git,side] = items;
  const first = moveTab(items, [], 5, 4);
  const live = orderedTabs(items,first);
  assert.deepEqual(live,[web,term,a,b,side,git]);
  assert.equal(live[3], b);
  const second = moveTab(live,first,3,0);
  const refreshedGit = {...git,title:'Git'};
  const now = [web,term,a,b,refreshedGit,side];
  assert.deepEqual(orderedTabs(now,second), [b,web,term,a,side,refreshedGit]);
  const visible = orderedTabs([web,b,side],second);
  assert.deepEqual(visible,[b,web,side]);
  const third = moveTab(visible,second,1,2);
  assert.deepEqual(orderedTabs([web,b,side],third),[b,side,web]);
  assert.deepEqual(orderedTabs(now,third),[b,side,term,a,web,refreshedGit]);
  assert.equal(moveTab(live,first,0,-1),first);
  assert.equal(moveTab(live,first,5,6),first);
});

test('only opaque fingerprints persist and sessions never share order', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const store = new Map<string,string>();
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    getItem:(key:string)=>store.get(key), setItem:(key:string,value:string)=>store.set(key,value),
  }});
  try {
    const order = moveTab(items,[],1,5);
    saveTabOrder(undefined,order);
    assert.equal(store.size,0);
    saveTabOrder('session-a',order);
    assert.deepEqual(readTabOrder('session-a'),order);
    assert.deepEqual(readTabOrder('session-b'),[]);
    assert.doesNotMatch(JSON.stringify([...store]),/session-a|private|token|同名/);
    for (const invalid of ['corrupt','[false]','["plain"]', JSON.stringify([...order,order[0]])]) {
      store.set([...store.keys()][0],invalid);
      assert.deepEqual(readTabOrder('session-a'),[]);
    }
  } finally {
    if (old) Object.defineProperty(globalThis,'localStorage',old);
    else Reflect.deleteProperty(globalThis,'localStorage');
  }
});

test('both halves of neighbouring tabs move across them, including cropped and unequal widths', () => {
  const boxes = [{left:-30,right:60},{left:64,right:190},{left:194,right:300}];
  for (const x of [65,127,189]) {
    assert.equal(dropIndex(boxes,0,x),1);
    assert.equal(dropIndex(boxes,2,x),1);
  }
  assert.equal(dropIndex(boxes,1,62),1);
  assert.equal(dropIndex(boxes,0,192),1);
  assert.equal(dropIndex(boxes,2,62),1);
});

test('real gesture listeners handle down-up, click, insertion line, Escape and pointer cancellation', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis,'window');
  const win = new EventTarget();
  Object.defineProperty(globalThis,'window',{configurable:true,value:win});
  try {
    const tabs = [0,1,2].map(i => {
      const attrs = new Map<string,string>();
      return {
        attrs, setAttribute:(k:string,v:string)=>attrs.set(k,v), removeAttribute:(k:string)=>attrs.delete(k),
        getBoundingClientRect:()=>({left:100*i,right:100*i+96}),
      };
    });
    const strip = Object.assign(new EventTarget(),{
      clientWidth:300,scrollWidth:300,scrollLeft:0,querySelectorAll:()=>tabs,
      getBoundingClientRect:()=>({left:0,right:300,top:0,bottom:40}),
    });
    let captured = false, blocked = false;
    const button = Object.assign(new EventTarget(),{
      parentElement:tabs[1], setPointerCapture:()=>{captured=true;},
      hasPointerCapture:()=>captured,releasePointerCapture:()=>{captured=false;},
    });
    const pointer = (name:string,x:number) => Object.assign(new Event(name),{
      pointerId:1,clientX:x,clientY:20,button:0,isPrimary:true,
    });
    const moves: number[][] = [];
    const down = () => {
      blocked = false;
      startTabDrag(strip as unknown as HTMLElement,button as unknown as HTMLElement,
        pointer('pointerdown',150) as PointerEvent,()=>{blocked=true;},(from,to)=>moves.push([from,to]));
    };
    down();
    win.dispatchEvent(pointer('pointerup',151));
    assert.equal(blocked,false);
    assert.equal(captured,false);
    down();
    win.dispatchEvent(pointer('pointerup',205));
    assert.equal(blocked,true);
    assert.deepEqual(moves,[[1,2]]);
    for (const event of [Object.assign(new Event('keydown'),{key:'Escape'}), new Event('pointercancel'),new Event('blur')]) {
      down();
      win.dispatchEvent(pointer('pointermove',70));
      assert.equal(tabs[0].attrs.get('data-insert'),'before');
      win.dispatchEvent(event);
      assert.equal(tabs[0].attrs.size,0);
      assert.equal(tabs[1].attrs.size,0);
      assert.equal(captured,false);
      win.dispatchEvent(pointer('pointerup',70));
      assert.deepEqual(moves,[[1,2]]);
    }
  } finally {
    if (old) Object.defineProperty(globalThis,'window',old);
    else Reflect.deleteProperty(globalThis,'window');
  }
});
